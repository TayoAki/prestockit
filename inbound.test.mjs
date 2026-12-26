import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { inbound, migrateInbound } from "./inbound.js";

const shop = "one.myshopify.com",
  other = "two.myshopify.com";
const variant = "90071992547409993111",
  due = "2099-01-03",
  reference = "PO-12345";
const list = { mode: "list", variant };
const create = {
  mode: "create",
  revision: 0,
  variant,
  due,
  reference,
  expected: 10,
};
function setup() {
  const d = database(":memory:");
  function install(store) {
    d.run("INSERT INTO stores(shop) VALUES (?)", store);
    d.run("INSERT INTO catalog_health VALUES (?,1,1,'ready')", store);
    for (const v of [variant, "2"])
      d.run(
        "INSERT INTO items(shop,id,title,stock,url) VALUES (?,?,?,0,?)",
        store,
        v,
        "Boot <i>size</i> " + v,
        "https://example.test/product",
      );
  }
  install(shop);
  install(other);
  function send(body, store = shop, actor = "11") {
    return inbound(d, store, actor, "fixture-only", {
      action: "inbound",
      ...body,
    });
  }
  const start = (args = {}) => ({
    ...create,
    requestId: randomUUID(),
    proof: send({ ...list, variant: args.variant || variant }).createProof,
    ...args,
  });
  const update = (mode, row, params = {}) => ({
    mode,
    line: row.line,
    revision: row.revision,
    proof: row.proof,
    variant: row.variant,
    requestId: randomUUID(),
    ...params,
  });
  return { d, send, start, update, install };
}
test("Incoming inventory schema upgrades from just stores, repeats, and leaves existing data alone", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE stores(shop TEXT PRIMARY KEY);INSERT INTO stores VALUES('one')",
  );
  migrateInbound(db);
  migrateInbound(db);
  assert.equal(db.prepare("select shop from stores").get().shop, "one");
  assert.deepEqual(db.prepare("pragma foreign_key_check").all(), []);
  db.close();
});
test("Incoming inventory accepts expected units, corrects dated references, logs partial receipts, and cancels remaining units without changing Shopify stock", () => {
  const { d, send, start, update } = setup();
  const before = d.all("SELECT * FROM items");
  const body = start(),
    rec = send(body);
  assert.deepEqual(send(body), rec);
  const get = () => send(list).rows[0];
  assert.equal(send(list).outstanding, 10);
  send(
    update("edit", get(), {
      reference: "PO-42",
      due: "2099-01-04",
      expected: 12,
    }),
  );
  assert.equal(get().reference, "PO-42");
  assert.equal(get().due, "2099-01-04");
  const receipt = update("receive", get(), { quantity: 4 });
  const saved = send(receipt);
  assert.deepEqual(send(receipt), saved);
  assert.equal(get().received, 4);
  assert.equal(get().outstanding, 8);
  assert.throws(
    () => send(update("receive", get(), { quantity: 9 })),
    /inbound_quantity/,
  );
  assert.throws(
    () => send(update("edit", get(), { reference, due, expected: 4 })),
    /inbound_quantity/,
  );
  const cancel = update("cancel", get(), { confirmed: true });
  send(cancel);
  assert.equal(send(list).outstanding, 0);
  assert.equal(send(list).rows.length, 0);
  const [closed] = send({ ...list, closed: true }).rows;
  assert.equal(closed.state, "cancelled");
  assert.equal(closed.received, 4);
  assert.equal(closed.outstanding, 0);
  assert.equal(closed.revision, 4);
  assert.throws(
    () => send({ ...cancel, requestId: randomUUID() }),
    /inbound_conflict/,
  );
  assert.equal(d.one("SELECT count(*) n FROM inbound_events").n, 4);
  assert.deepEqual(d.all("SELECT * FROM items"), before);
  assert.equal(d.one("SELECT count(*) n FROM inventory_events").n, 0);
});
test("Incoming inventory checks installation, tenant, owner, reference uniqueness, request replay, overlapping tabs, and terminal receipts", () => {
  const { d, send, start, update, install } = setup();
  const body = start();
  assert.throws(() => send(body, other), /inbound_conflict/);
  assert.throws(() => send(body, shop, "12"), /inbound_conflict/);
  assert.throws(() => send(body, shop, ""), /staff_access/);
  send(body);
  assert.equal(send(list, other).rows.length, 0);
  assert.throws(() => send(start()), /inbound_reference/);
  assert.throws(() => send({ ...body, expected: 99 }), /inbound_conflict/);
  send(start({ variant: "2" }));
  assert.equal(send({ mode: "list" }).outstanding, 20);
  const row = send(list).rows[0];
  const once = update("receive", row, { quantity: 3 });
  assert.throws(() => send({ ...once, variant: "2" }), /inbound_conflict/);
  assert.throws(() => send(once, other), /inbound_conflict/);
  send(once);
  assert.throws(
    () => send({ ...once, requestId: randomUUID() }),
    /inbound_conflict/,
  );
  assert.throws(
    () => send(update("cancel", row, { confirmed: true })),
    /inbound_conflict/,
  );
  send(update("receive", send(list).rows[0], { quantity: 7 }));
  const done = send({ ...list, closed: true }).rows[0];
  assert.equal(done.state, "received");
  assert.equal(done.received, 10);
  assert.equal(done.outstanding, 0);
  d.run("DELETE FROM stores WHERE shop=?", shop);
  for (const table of ["inbound_lines", "inbound_events"])
    assert.equal(d.one("SELECT count(*) n FROM " + table).n, 0);
  install(shop);
  assert.throws(() => send(body), /inbound_conflict/);
});
test("Incoming inventory rejects notes, contacts, metadata, malformed quantities or a past creation date", () => {
  const { send, start } = setup();
  for (const patch of [
    { reference: "Contact" },
    { reference: "PO-1234567" },
    { reference: "PO-1\n" },
    { reference: "a@example.test" },
    { reference: "=PO-1" },
    { reference: "PO-0000" },
    { reference: "+12025550011" },
    { expected: 1.5 },
    { expected: 0 },
    { expected: 1000000 },
    { expected: "8" },
    { due: "2099-02-29" },
    { due: "2000-01-01" },
    { shop: other },
    { supplier: "Name" },
    { email: "test" },
    { notes: "x" },
    { available: 99 },
    { role: "owner" },
    { variant: "01" },
  ])
    assert.throws(() => send({ ...start(), ...patch }));
  assert.equal(send(list).rows.length, 0);
});
test("Incoming inventory can be cancelled after a catalog removal, never silently received or lost", () => {
  const { d, send, start, update } = setup();
  send(start());
  const prior = send(list).rows[0];
  d.run("DELETE FROM items WHERE shop=? AND id=?", shop, variant);
  assert.throws(
    () => send(update("receive", prior, { quantity: 1 })),
    /inbound_catalog|inbound_conflict/,
  );
  const current = send(list);
  assert.equal(current.createProof, null);
  assert.equal(current.rows[0].editable, false);
  assert.equal(current.outstanding, 10);
  send(update("cancel", current.rows[0], { confirmed: true }));
  assert.equal(send(list).outstanding, 0);
});
test("Incoming inventory paginates by date, keeps totals for all pages, and distinguishes overdue units", () => {
  const { d, send, start } = setup();
  for (let i = 1; i <= 29; i++) send(start({ reference: "PO-" + i }));
  d.run("UPDATE inbound_lines SET due='2000-01-01' WHERE reference='PO-29'");
  const first = send(list),
    second = send({ ...list, page: 1 });
  assert.equal(first.outstanding, 290);
  assert.equal(second.total, 29);
  assert.equal(second.outstanding, 290);
  assert.equal(first.overdue, 10);
  assert.equal(first.rows[0].reference, "PO-29");
  assert.equal(first.rows.length, 25);
  assert.equal(second.rows.length, 4);
  assert.equal(
    new Set([...first.rows, ...second.rows].map((x) => x.line)).size,
    29,
  );
});
function render(t, flags = {}) {
  const s = setup();
  const doc = new JSDOM(
    "<main></main>" +
      readFileSync(new URL("./inbound-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  ).window;
  t.after(() => doc.close());
  const q = (x) => doc.document.querySelector(x);
  const button = (label) =>
    [...doc.document.querySelectorAll("button")].find(
      (x) => x.textContent === label,
    );
  const calls = [];
  const h = { doc, q, button, calls, ...s };
  h.input = (label, value) => {
    const input = [...doc.document.querySelectorAll("label")]
      .find((x) => x.firstChild?.textContent === label)
      ?.querySelector("select,input");
    assert.ok(input, label);
    input.value = value;
    input.dispatchEvent(
      new doc.Event(input.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
    return input;
  };
  doc.renderInbound(
    q("main"),
    {
      canEdit: true,
      inboundPlanning: true,
      items: s.d.all("SELECT id,title FROM items WHERE shop=?", shop),
      ...flags,
    },
    async (body) => {
      const msg = JSON.parse(JSON.stringify(body));
      calls.push(msg);
      return h.intercept ? h.intercept(msg) : s.send(msg);
    },
  );
  return h;
}
test("Incoming inventory UI scopes its dashboard, previews one variant, records a partial shipment, edits dates and confirms cancellation", async (t) => {
  assert.equal(render(t, { canEdit: false }).q("details"), null);
  assert.equal(render(t, { inboundPlanning: false }).q("details"), null);
  const h = render(t);
  const { q, input, button } = h;
  assert.equal(h.calls.length, 0);
  q("details").open = true;
  input("Variant", variant);
  await button("Show records").onclick();
  assert.equal(q("i"), null);
  button("Plan arrival").click();
  input("Reference", reference);
  input("Expected units", 10);
  input("Expected arrival (UTC)", due);
  await button("Save arrival").onclick();
  assert.match(q("main").textContent, /10 units outstanding/);
  button("Record receipt").click();
  input("Units received now", 4);
  await button("Confirm receipt").onclick();
  assert.match(q("main").textContent, /6 units outstanding/);
  button("Edit arrival").click();
  input("Expected units", 14);
  await button("Save changes").onclick();
  assert.match(q("main").textContent, /10 units outstanding/);
  button("Cancel remaining").click();
  button("Back to records").click();
  assert.equal(h.send(list).outstanding, 10);
  button("Cancel remaining").click();
  await button("Confirm cancellation").onclick();
  assert.equal(h.send(list).outstanding, 0);
  input("Records", "closed");
  await button("Show records").onclick();
  assert.match(q("main").textContent, /Cancelled/);
  assert.match(q("main").textContent, /4 received/);
  assert.equal(button("Record receipt"), undefined);
  assert.ok(h.calls.every((x) => x.action === "inbound"));
  assert.equal(q("i"), null);
});
test("Incoming inventory blocks duplicate clicks and unconfirmed edits after a lost receipt reply", async (t) => {
  const h = render(t);
  h.send(h.start());
  h.q("details").open = true;
  await h.button("Show records").onclick();
  h.button("Record receipt").click();
  h.input("Units received now", 5);
  let resolve;
  h.intercept = (cmd) => {
    h.send(cmd);
    return new Promise((done) => (resolve = done));
  };
  const save = h.button("Confirm receipt");
  const pending = save.onclick();
  await save.onclick();
  assert.equal(h.calls.length, 2);
  resolve({ line: "unconfirmed" });
  await pending;
  assert.match(h.q("main").textContent, /Could not confirm/);
  assert.equal(h.send(list).outstanding, 5);
  assert.equal(h.button("Confirm receipt"), undefined);
  h.intercept = null;
  await h.button("Show records").onclick();
  assert.match(h.q("main").textContent, /5 units outstanding/);
});
test("Incoming inventory preserves correctable fields, blocks stale submissions and limits feedback to known dashboard messages", async (t) => {
  const h = render(t);
  h.q("details").open = true;
  h.input("Variant", variant);
  await h.button("Show records").onclick();
  h.button("Plan arrival").click();
  h.input("Reference", reference);
  const expected = h.input("Expected units", 10);
  h.input("Expected arrival (UTC)", due);
  const save = h.button("Save arrival");
  for (const message of [
    "That reference is already used for this variant.",
    "Check received and outstanding quantities.",
    "Choose today or a later date in UTC.",
  ]) {
    h.intercept = () => {
      throw Error(message);
    };
    await save.onclick();
    assert.equal(h.q("[role=status]").textContent, message);
    assert.equal(h.button("Save arrival"), save);
    assert.equal(expected.value, "10");
  }
  for (const message of [
    "Incoming inventory changed. Reload before trying again.",
    "Sync products before recording incoming stock.",
    "Incoming inventory: token@example.test",
  ]) {
    h.intercept = null;
    h.button("Back to records")?.click();
    await h.button("Show records").onclick();
    h.button("Plan arrival").click();
    h.input("Reference", reference);
    h.input("Expected units", 10);
    h.input("Expected arrival (UTC)", due);
    h.intercept = () => {
      throw Error(message);
    };
    await h.button("Save arrival").onclick();
    assert.equal(h.button("Save arrival"), undefined);
    if (message.includes("@"))
      assert.doesNotMatch(h.q("main").textContent, /token@/);
    else assert.equal(h.q("[role=status]").textContent, message);
  }
});
