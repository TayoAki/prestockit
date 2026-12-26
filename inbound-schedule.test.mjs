import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { inbound } from "./inbound.js";

const shop = "one.myshopify.com",
  other = "two.myshopify.com",
  variant = "90071992547409993111";
const checked = Date.parse("2028-02-27T23:59:45.000Z");
const day = (offset) =>
  new Date(checked + 86400000 * offset).toISOString().slice(0, 10);
function setup(t) {
  t.mock.method(Date, "now", () => checked);
  const d = database(":memory:");
  for (const s of [shop, other]) {
    d.run("insert into stores(shop) values (?)", s);
    d.run("insert into catalog_health values (?,1,1,'ready')", s);
    for (const v of [variant, "2"])
      d.run(
        "insert into items(shop,id,title,stock,url) values(?,?,?,0,?)",
        s,
        v,
        "Boot " + v,
        "https://example.test/product",
      );
  }
  let line = 0;
  const add = (
    offset,
    expected,
    received = 0,
    v = variant,
    state = "open",
    store = shop,
  ) => {
    d.run(
      "insert into inbound_lines values(?,?,?,?,?,?,?,?,?,?)",
      store,
      randomUUID(),
      v,
      "PO-" + ++line,
      day(offset),
      expected,
      received,
      state,
      1,
      checked,
    );
  };
  const send = (cmd = {}) =>
    inbound(d, shop, "101", "fixture-only", {
      action: "inbound",
      mode: "list",
      ...cmd,
    });
  return { d, add, send };
}

test("PS-14-01 schedule totals all open receipts by UTC date, scoped by shop and variant across all record pages", (t) => {
  const { d, add, send } = setup(t);
  add(-1, 9, 3);
  add(0, 10, 2);
  add(2, 17, 12);
  add(6, 10);
  add(7, 11);
  add(1, 13, 13, "2", "received");
  add(2, 14, 4, variant, "cancelled");
  add(-2, 15, 0, variant, "open", other);
  for (let i = 0; i < 1001; i++) add(2, 3, 2, "2");
  const before = d.one("select total_changes() count").count;
  const first = send(),
    last = send({ page: 40 });
  assert.equal(first.exportProof, null);
  assert.equal(first.total, 1006);
  assert.equal(last.rows.length, 6);
  assert.deepEqual(first.schedule, last.schedule);
  assert.deepEqual(JSON.parse(JSON.stringify(first.schedule)), {
    variant: null,
    checked,
    complete: true,
    nextSeven: 1024,
    total: 5,
    page: 0,
    days: [
      { due: day(-1), lines: 1, units: 6 },
      { due: day(0), lines: 1, units: 8 },
      { due: "2028-02-29", lines: 1002, units: 1006 },
      { due: day(6), lines: 1, units: 10 },
      { due: day(7), lines: 1, units: 11 },
    ],
  });
  assert.equal(first.outstanding, 1041);
  assert.equal(first.overdue, 6);
  const single = send({ variant });
  assert.equal(single.schedule.variant, variant);
  assert.equal(single.schedule.nextSeven, 23);
  assert.equal(single.outstanding, 40);
  assert.equal(send({ closed: true }).schedule, undefined);
  assert.equal(send({ variant: "77" }).schedule.total, 0);
  assert.equal(d.one("select total_changes() count").count, before);
});

test("PS-14-01 paged dates span the private log, reject invalid page controls and disclose incomplete records", (t) => {
  const { d, add, send } = setup(t);
  for (let i = 0; i < 31; i++) add(i, 3);
  const pages = [0, 1, 2].map(
    (schedulePage) => send({ schedulePage }).schedule,
  );
  assert.deepEqual(
    pages.map((x) => x.days.length),
    [14, 14, 3],
  );
  assert.deepEqual(
    pages.flatMap((x) => x.days.map((y) => y.due)),
    Array.from({ length: 31 }, (_, i) => day(i)),
  );
  assert.equal(send({ schedulePage: 3 }).schedule.page, 2);
  for (const schedulePage of [-1, 0.5, "1", 1000001])
    assert.throws(() => send({ schedulePage }));
  d.run("UPDATE inbound_lines SET due='2028-04-31' WHERE reference='PO-31'");
  const invalid = send();
  assert.equal(invalid.rows.length, 25);
  assert.deepEqual(invalid.schedule, { complete: false });
});

test("PS-14-01 receiving, correcting or cancelling moves only the remaining units and never changes Shopify quantities or alerts", (t) => {
  const { d, add, send } = setup(t);
  add(6, 20);
  const before = d.all("SELECT * FROM items");
  const action = (mode, extra) => {
    const { line, revision, proof } = send().rows[0];
    const cmd = {
      variant,
      line,
      revision,
      proof,
      mode,
      requestId: randomUUID(),
      ...extra,
    };
    assert.deepEqual(send(cmd), send(cmd));
    return send().schedule;
  };
  assert.equal(action("receive", { quantity: 6 }).nextSeven, 14);
  assert.equal(action("receive", { quantity: 3 }).nextSeven, 11);
  const edit = action("edit", { expected: 10, reference: "PO-1", due: day(7) });
  assert.equal(edit.nextSeven, 0);
  assert.equal(edit.days[0].units, 1);
  assert.equal(action("cancel", { confirmed: true }).days.length, 0);
  add(2, 4);
  assert.equal(action("receive", { quantity: 4 }).total, 0);
  assert.deepEqual(d.all("SELECT * FROM items"), before);
  assert.equal(d.one("SELECT count(*) n FROM inventory_events").n, 0);
  assert.equal(d.one("SELECT count(*) n FROM alerts").n, 0);
});

function ui(t, overrides = {}) {
  const fixture = setup(t);
  const w = new JSDOM(
    "<main></main>" +
      readFileSync(new URL("./inbound-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously", pretendToBeVisual: true },
  ).window;
  t.after(() => w.close());
  let serverNow = checked;
  w.psEvidenceTime = () => serverNow;
  const calls = [],
    timers = new Map();
  w.setTimeout = (fn, ms) => {
    const id = timers.size + 1;
    timers.set(id, { fn, ms });
    return id;
  };
  w.clearTimeout = (id) => timers.delete(id);
  const data = {
    canEdit: true,
    inboundPlanning: true,
    canManagePlan: true,
    themeEditorAccess: "owner",
    items: [
      { id: variant, title: "Boot" },
      { id: "2", title: "Glove" },
    ],
    ...overrides,
  };
  const q = (s) => w.document.querySelector(s);
  const button = (name) =>
    [...w.document.querySelectorAll("button")].find(
      (el) => el.textContent === name,
    );
  const h = {
    q,
    button,
    w,
    data,
    calls,
    timers,
    ...fixture,
    advance(ms) {
      serverNow += ms;
    },
  };
  w.renderInbound(q("main"), data, async (cmd) => {
    calls.push(cmd);
    return h.filter ? h.filter(fixture.send(cmd)) : fixture.send(cmd);
  });
  if (q("details")) q("details").open = true;
  return h;
}

test("PS-14-01 date navigation stays read-only and independent of variant and record pagination", async (t) => {
  const { q, add, button, w, calls } = ui(t);
  add(-1, 9, 3);
  for (let i = 0; i < 27; i++) add(i, 2);
  add(1, 5, 1, "2");
  await button("Show records").onclick();
  assert.match(q(".ps-arrivals").textContent, /All variants/);
  assert.match(q(".ps-arrivals").textContent, /Next 7 days.*18 units/);
  assert.match(q(".ps-arrivals").textContent, /Overdue.*6 units/);
  assert.match(q(".ps-arrivals").textContent, /Later.*40 units/);
  assert.equal(q(".ps-arrivals tbody").rows.length, 14);
  assert.equal(q(".ps-arrivals tbody").rows[2].cells[1].textContent, "6 units");
  await button("Later dates").onclick();
  assert.equal(calls.at(-1).schedulePage, 1);
  assert.equal(calls.at(-1).page, 0);
  assert.equal(w.document.activeElement, q(".ps-arrivals summary"));
  assert.ok(q(".ps-arrivals details").open);
  assert.match(q(".ps-arrivals summary").textContent, /15–28 of 28/);
  await button("Earlier dates").onclick();
  await button("Next arrivals").onclick();
  assert.match(q(".ps-arrivals").textContent, /Next 7 days.*18 units/);
  const selector = q("select");
  selector.value = variant;
  selector.onchange();
  assert.equal(q(".ps-arrivals"), null);
  await button("Show records").onclick();
  assert.match(q(".ps-arrivals").textContent, new RegExp("#" + variant));
  assert.match(q(".ps-arrivals").textContent, /Next 7 days.*14 units/);
  assert.match(q(".ps-arrivals").textContent, /2028-02-27.*2028-03-04/);
  assert.equal(calls.length, 5);
  assert.ok(calls.every((cmd) => cmd.mode === "list"));
  const records = w.document.querySelectorAll("select")[1];
  records.value = "closed";
  records.onchange();
  await button("Show records").onclick();
  assert.equal(q(".ps-arrivals"), null);
});

test("PS-14-01 midnight, elapsed freshness and invalid schedule snapshots are explicitly flagged without reloading or losing records", async (t) => {
  const h = ui(t);
  h.add(0, 5, 2);
  const read = () => h.button("Show records").onclick();
  await read();
  const timer = [...h.timers.values()][0];
  assert.ok(timer.ms > 14000 && timer.ms <= 15000);
  timer.fn();
  assert.match(h.q(".ps-arrivals").textContent, /stale.*Show records/i);
  assert.equal(h.q(".ps-arrivals table"), null);
  assert.equal(h.calls.length, 1);
  assert.ok(h.button("Record receipt"));
  for (const change of [
    (x) => {
      x.schedule.complete = false;
    },
    (x) => {
      x.schedule.variant = "1";
    },
    (x) => {
      x.schedule.nextSeven = 200;
    },
    (x) => {
      x.schedule.days = [];
    },
    (x) => {
      x.schedule.days[0].units = 8;
    },
    (x) => {
      x.schedule.days[0].due = "2028-02-31";
    },
    (x) => {
      x.schedule.days[0].due = "private-fixture";
    },
    (x) => {
      x.schedule.checked = 0;
    },
  ]) {
    h.filter = (x) => {
      change(x);
      return x;
    };
    await read();
    assert.match(h.q(".ps-arrivals").textContent, /incomplete/i);
    assert.doesNotMatch(h.q(".ps-arrivals").textContent, /private-fixture/);
    assert.ok(h.button("Record receipt"));
  }
  h.filter = null;
  h.advance(15000);
  await read();
  assert.match(h.q(".ps-arrivals").textContent, /stale/i);
});

test("PS-14-01 clears a mismatched response and never renders owner schedule for an unverified role", async (t) => {
  const h = ui(t);
  h.add(0, 3);
  h.filter = (result) => {
    h.data.canManagePlan = false;
    return result;
  };
  await h.button("Show records").onclick();
  assert.equal(h.q(".ps-arrivals"), null);
  h.data.canManagePlan = true;
  h.filter = (result) => {
    h.q("select").value = "2";
    h.q("select").onchange();
    return result;
  };
  await h.button("Show records").onclick();
  assert.equal(h.q(".ps-arrivals"), null);
});

test("PS-14-01 visible rows must agree with their expected day even when an altered schedule still balances", async (t) => {
  const h = ui(t);
  h.add(0, 3);
  h.add(2, 8);
  h.filter = (view) => {
    const [a, b] = view.schedule.days;
    [a.units, b.units] = [b.units, a.units];
    return view;
  };
  await h.button("Show records").onclick();
  assert.match(h.q(".ps-arrivals").textContent, /incomplete/i);
  assert.equal(h.q(".ps-arrivals table"), null);
});

test("PS-14-01 an aged response cannot extend the five-minute schedule window, and changing scope cancels the timer", async (t) => {
  const h = ui(t);
  h.add(5, 7);
  const noon = Date.parse(day(0) + "T12:00:00Z");
  h.filter = (view) => {
    view.schedule.checked = noon;
    return view;
  };
  h.w.psEvidenceTime = () => noon + 240000;
  await h.button("Show records").onclick();
  const timer = [...h.timers.values()][0];
  assert.equal(timer.ms, 60000);
  h.q("select").value = "2";
  h.q("select").onchange();
  assert.equal(h.timers.size, 0);
  await h.button("Show records").onclick();
  timer.fn();
  assert.match(h.q(".ps-arrivals").textContent, /No outstanding units/);
  h.w.psEvidenceTime = () => noon + 300000;
  await h.button("Show records").onclick();
  assert.match(h.q(".ps-arrivals").textContent, /stale/i);
  assert.equal(h.calls.length, 3);
});
