import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { inbound } from "./inbound.js";
import { database } from "./db.js";
import { build } from "./server.js";

const shop = "stock-owner.myshopify.com",
  other = "elsewhere.myshopify.com",
  variant = "9007199254740999223",
  key = Buffer.alloc(32, 4).toString("base64");
const list = { action: "inbound", mode: "list" };
const closed = { ...list, closed: true };
const prepare = (view) => ({
  action: "inbound",
  mode: "export",
  closed: view.closed,
  ...(view.variant ? { variant: view.variant } : {}),
  ...view.exportProof,
});
function seed(d, store = shop, count = 30) {
  d.run("INSERT OR IGNORE INTO stores(shop) VALUES(?)", store);
  d.run("INSERT OR IGNORE INTO catalog_health VALUES(?,1,1,'ready')", store);
  for (const id of [variant, "2"])
    d.run(
      "INSERT OR IGNORE INTO items(shop,id,title,stock,url) VALUES(?,?,?,0,?)",
      store,
      id,
      "=EXFIL",
      "https://example.test/private",
    );
  d.atomic(() => {
    for (let i = 1; i <= count; i++) {
      const state = i === 1 ? "received" : i === 2 ? "cancelled" : "open";
      d.run(
        "INSERT INTO inbound_lines VALUES(?,?,?,?,?,?,?,?,?,?)",
        store,
        randomUUID(),
        i === 3 ? "2" : variant,
        "PO-" + i,
        "2099-02-28",
        15,
        i === 1 ? 15 : 3,
        state,
        1,
        i,
      );
    }
  });
  return d;
}
const setup = (count) => {
  const d = seed(database(":memory:"), shop, count);
  return {
    d,
    send: (body, store = shop, actor = "12") =>
      inbound(d, store, actor, key, body),
  };
};
test("Inbound export returns all matching records in the list order without paging identifiers, authority or private fields", () => {
  const { d, send } = setup();
  seed(d, other, 60);
  const first = send(list);
  assert.equal(first.rows.length, 25);
  assert.ok(first.exportProof);
  const records = send(prepare(first));
  const ids = [...first.rows, ...send({ ...list, page: 1 }).rows].map(
    (r) => r.reference,
  );
  assert.equal(records.rows.length, 28);
  assert.deepEqual(
    records.rows.map((x) => x.reference),
    ids,
  );
  assert.ok(records.rows.every((x) => x.state === "open"));
  assert.doesNotMatch(
    JSON.stringify(records),
    /EXFIL|https|myshopify|owner|proof|line|shop|email|changed/,
  );
  const filtered = send(prepare(send({ ...list, variant })));
  assert.equal(filtered.rows.length, 27);
  assert.ok(filtered.rows.every((x) => x.variant === variant));
  assert.deepEqual(
    send(prepare(send(closed))).rows.map((x) => x.state),
    ["cancelled", "received"],
  );
  assert.equal(d.one("select count(*) n from inbound_events").n, 0);
});
test("Inbound export rejects changed filters, another shop, actor or installation, stale pages and expired evidence", (t) => {
  const { send, d } = setup();
  seed(d, other);
  const body = prepare(send(list));
  for (const patch of [
    { closed: true },
    { variant },
    { expires: body.expires + 1 },
    { shop: other },
    { fields: ["email"] },
    { page: 0 },
  ])
    assert.throws(() => send({ ...body, ...patch }));
  assert.throws(() => send(body, other), /inbound_conflict/);
  assert.throws(() => send(body, shop, "11"), /inbound_conflict/);
  const hidden = send({ ...list, page: 1 }).rows[0];
  send({
    action: "inbound",
    mode: "receive",
    quantity: 1,
    line: hidden.line,
    variant: hidden.variant,
    revision: hidden.revision,
    proof: hidden.proof,
    requestId: randomUUID(),
  });
  assert.throws(() => send(body), /inbound_conflict/);
  const fresh = prepare(send(list));
  d.run("UPDATE installations SET generation='new' WHERE shop=?", shop);
  assert.throws(() => send(fresh), /inbound_conflict/);
  const latest = prepare(send(list));
  t.mock.method(Date, "now", () => latest.expires);
  assert.throws(() => send(latest), /inbound_conflict/);
});
test("Inbound export cap counts all pages, never truncates, and still allows narrower filters", () => {
  const { send } = setup(1003);
  const view = send(list);
  assert.equal(view.total, 1001);
  assert.equal(view.exportProof, null);
  const one = send({ ...list, variant });
  assert.equal(one.total, 1000);
  assert.equal(send(prepare(one)).rows.length, 1000);
  assert.throws(
    () => send({ ...prepare(one), variant: undefined }),
    /inbound_conflict/,
  );
  assert.equal(send({ ...list, variant: "44" }).exportProof, null);
});
test("Inbound export rejects a damaged stored row rather than emitting spreadsheet formulas or impossible dates", () => {
  for (const [col, raw] of [
    ["reference", "=EXFIL"],
    ["variant", " +123"],
    ["due", "2026-02-29"],
    ["due", "2099-09-01\n=EXFIL"],
  ]) {
    const { d, send } = setup();
    d.run("UPDATE inbound_lines SET " + col + "=? WHERE reference='PO-4'", raw);
    const preview = send(list);
    assert.throws(() => send(prepare(preview)));
  }
});
test("Inbound export HTTP authorization is checked again on download for the signed-in shop owner", async () => {
  const identity = {
    associated_user: {
      id: 1,
      email: "owner@example.test",
      email_verified: true,
      account_owner: true,
    },
    associated_user_scope:
      "write_products,read_inventory,write_purchase_options",
  };
  const dest = "https://" + shop;
  const { app, d } = build(
    {
      APP_URL: "https://example.test",
      SHOPIFY_API_KEY: "client",
      SHOPIFY_API_SECRET: "qa",
      DB_PATH: ":memory:",
      DATA_KEY: key,
      INBOUND_PLANNING: "1",
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest,
          iss: dest + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 300,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "test",
            onlineAccessInfo: identity,
          },
        }),
      },
    }),
  );
  seed(d);
  const post = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer QA").send(body);
  const body = prepare((await post(list).expect(200)).body);
  const response = await post(body).expect(200);
  assert.match(response.headers["cache-control"], /no-store/);
  assert.equal(response.body.rows.length, 28);
  identity.associated_user.account_owner = false;
  await post(body).expect(403);
  identity.associated_user.account_owner = true;
  identity.associated_user_scope =
    "read_products,read_inventory,read_purchase_options";
  await post(body).expect(403);
  await request(app).post("/admin").send(body).expect(401);
});
const cta = "Export all matches as CSV";
function render(t, patch = {}, count) {
  const { send, d } = setup(count);
  const w = new JSDOM(
    "<main></main>" +
      readFileSync(new URL("./inbound-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  ).window;
  t.after(() => w.close());
  const q = (s) => w.document.querySelector(s);
  const files = [],
    links = [],
    revoked = [],
    calls = [];
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:export-" + files.length;
  };
  w.URL.revokeObjectURL = (url) => revoked.push(url);
  w.HTMLAnchorElement.prototype.click = function () {
    links.push(this.download);
    if (h.throwClick) throw Error("private");
  };
  const delay = w.setTimeout;
  w.setTimeout = (fn, ms) => (ms === 1000 ? fn() : delay(fn, ms));
  const data = {
    canManagePlan: true,
    themeEditorAccess: "owner",
    canEdit: true,
    inboundPlanning: true,
    items: d.all("SELECT id,title FROM items WHERE shop=?", shop),
    ...patch,
  };
  const button = (text) =>
    [...w.document.querySelectorAll("button")].find(
      (n) => n.textContent === text,
    );
  async function text() {
    return new Promise((resolve, reject) => {
      const r = new w.FileReader();
      r.onerror = () => reject(r.error);
      r.onload = () => resolve(r.result);
      r.readAsText(files.at(-1));
    });
  }
  const h = { w, data, send, d, q, files, links, revoked, calls, button, text };
  w.renderInbound(q("main"), data, async (body) => {
    const message = JSON.parse(JSON.stringify(body));
    calls.push(message);
    return h.intercept ? h.intercept(message) : send(message);
  });
  const pane = q("details");
  if (pane) pane.open = true;
  return h;
}
test("Incoming CSV uses exact variant IDs, safe UTC day, page-spanning scope, outstanding and cancelled units, and releases the temporary URL", async (t) => {
  const h = render(t);
  await h.button("Show records").onclick();
  await h.button("Next arrivals").onclick();
  await h.button(cta).onclick();
  const text = await h.text();
  assert.equal(text.trim().split("\r\n").length, 29);
  assert.match(
    text,
    /"9007199254740999223","PO-4","2099-02-28","open","15","3","12","0","1"/,
  );
  assert.doesNotMatch(text, /EXFIL|https|shopify|proof|@|#|[a-f0-9]{32}/);
  assert.deepEqual(h.links, ["prestockit-incoming-open.csv"]);
  assert.deepEqual(h.revoked, ["blob:export-1"]);
  assert.equal(h.q("a"), null);
  const picks = h.w.document.querySelectorAll("select");
  picks[0].value = variant;
  picks[0].onchange();
  picks[1].value = "closed";
  picks[1].onchange();
  await h.button("Show records").onclick();
  await h.button(cta).onclick();
  assert.match(await h.text(), /"cancelled","15","3","0","12","1"/);
  assert.match(await h.text(), /"received","15","15","0","0","1"/);
  assert.equal(h.calls.at(-1).variant, variant);
  assert.equal(h.calls.at(-1).closed, true);
  assert.equal(h.links[1], "prestockit-incoming-closed.csv");
});
test("Incoming CSV hidden when unavailable, too many matches, or owner revoked, and failed clicks still revoke URLs", async (t) => {
  for (const fixture of [
    { canManagePlan: false },
    { themeEditorAccess: "unverified" },
  ]) {
    const h = render(t, fixture);
    await h.button("Show records").onclick();
    assert.equal(h.button(cta), undefined);
  }
  for (const count of [0, 1003]) {
    const h = render(t, {}, count);
    await h.button("Show records").onclick();
    assert.equal(h.button(cta), undefined);
    if (count) assert.match(h.q("main").textContent, /1,000/);
  }
  const h = render(t);
  h.throwClick = true;
  await h.button("Show records").onclick();
  await h.button(cta).onclick();
  assert.deepEqual(h.revoked, ["blob:export-1"]);
  assert.equal(h.q("a"), null);
  assert.doesNotMatch(h.q("[role=status]").textContent, /private|requested/);
});
test("Incoming CSV checks owner and active filter again after awaiting the response, rejects unexpected data, and prevents concurrent downloads", async (t) => {
  for (const action of [
    "revoke",
    "close",
    "filter",
    "hide",
    "repeat",
    "formula",
    "date",
    "wrong-variant",
    "partial",
    "extra",
    "duplicate",
    "throw",
  ]) {
    const h = render(t),
      picker = h.q("select");
    picker.value = variant;
    picker.onchange();
    await h.button("Show records").onclick();
    const control = h.button(cta);
    let finish, cmd;
    h.intercept = (body) => {
      cmd = body;
      return new Promise((resolve, reject) => {
        finish = action === "throw" ? reject : resolve;
      });
    };
    const pending = control.onclick();
    await control.onclick();
    assert.equal(h.calls.length, 2);
    const response = h.send(cmd),
      row = response.rows.at(-1);
    if (action === "revoke") h.data.canManagePlan = false;
    if (action === "close") h.q("details").open = false;
    if (action === "filter") {
      picker.value = "2";
      picker.onchange();
    }
    if (action === "hide") h.q("main").remove();
    if (action === "formula") row.reference = "＝SUM(A1)";
    if (action === "date") row.due = "2099-02-29";
    if (action === "wrong-variant") row.variant = "2";
    if (action === "partial") response.rows.pop();
    if (action === "extra") row.secret = "private";
    if (action === "duplicate") row.reference = response.rows[0].reference;
    finish(response);
    await pending;
    assert.equal(h.files.length, action === "repeat" ? 1 : 0, action);
  }
});
