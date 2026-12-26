import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";
import { retryWindow } from "./mail.js";

const shop = "stock.myshopify.com",
  other = "sibling.myshopify.com",
  now = Date.parse("2026-10-21T14:00Z"),
  day = 86400000;
const grants = {
  waitlistReports: true,
  exportReports: true,
  demandPlanner: true,
};
const watch = { by: "product", only: false, minimum: 1 };
function setup() {
  const d = database(":memory:");
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", tenant);
    d.run(
      "insert into catalog_health(shop,attempted,completed,state) values(?,?,?,'ready')",
      tenant,
      now,
      now,
    );
    d.run(
      "update installations set installed=? where shop=?",
      now - 150 * day,
      tenant,
    );
  }
  const add = (
    id,
    stock,
    {
      tenant = shop,
      product = 1,
      pause = false,
      hold = false,
      plan = 0,
      listed = true,
      minimum = 1,
      used = null,
      pacing = false,
    } = {},
  ) => {
    d.run(
      "insert into items(shop,id,title,url,stock,product_gid,planonly) values(?,?,?,?,?,?,?)",
      tenant,
      String(id),
      "Demo " + id,
      listed ? "link" : null,
      stock,
      "gid://shopify/Product/" + product,
      plan,
    );
    d.run(
      "insert into alert_preferences(shop,id,enabled,minimum,revision) values(?,?,?,?,1)",
      tenant,
      String(id),
      pause ? 0 : 1,
      minimum,
    );
    d.run(
      "insert into alert_pacing(shop,id,email_enabled,gap_minutes,last_claim) values(?,?,?,?,?)",
      tenant,
      String(id),
      hold ? 0 : 1,
      pacing ? 15 : 0,
      now - 100,
    );
    if (used !== null)
      d.run(
        "insert into alert_stock_limits(shop,id,limited,used,cycle) values(?,?,1,?,2)",
        tenant,
        String(id),
        used,
      );
  };
  let n = 0;
  const signup = (
    id,
    {
      tenant = shop,
      ticket = null,
      attempt = 0,
      state = null,
      age = day,
      elapsed = 10,
      sent = null,
    } = {},
  ) => {
    n++;
    const code = "private-link-" + n;
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,attempt,sent,stock_ticket) values(?,?,?,?,?,?,?,?,?)",
      tenant,
      String(id),
      "recipient" + n,
      "shopper@example.test",
      code,
      now - age,
      attempt,
      sent,
      ticket,
    );
    if (state)
      d.run(
        "insert into mail_jobs(shop,job,alert_code,kind,state,started,updated) values(?,?,?,'restock',?,?,?)",
        tenant,
        "secret-job-" + n,
        code,
        state,
        now - elapsed,
        now,
      );
  };
  const query = async (q) => {
    assert.equal(q, reportQueries.zone);
    return { shop: { ianaTimezone: "UTC" } };
  };
  const read = (patch = {}, role = grants, tenant = shop) =>
    orderReport(
      d,
      tenant,
      query,
      { view: "waitlist", actor: "42", period: "active", now, ...patch },
      role,
    );
  const planner = (role = grants) =>
    orderReport(d, shop, query, { actor: "42", now }, role);
  return { d, add, signup, read, planner };
}
function count(counts) {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}
test("PS-13-07/08 Open demand uses each current request once, caps per variant and distinguishes spent slots from inventory and holds", async () => {
  const { add, signup, read } = setup();
  add(1, 0);
  add(2, 1, { used: 1 });
  add(3, 0, { pause: true });
  add(4, 1, { minimum: 2 });
  add(5, null);
  add(6, 4, { hold: true });
  add(7, 3, { used: 2 });
  add(8, 1, { pacing: true });
  add(9, 4, { plan: 1 });
  for (let id = 1; id <= 9; id++) signup(id);
  signup(7);
  signup(7);
  signup(7);
  signup(2, { state: "retry", attempt: 1, ticket: 2 });
  signup(2, { state: "queued", attempt: 1, ticket: 1 });
  signup(2, { state: "uncertain", attempt: 1, ticket: 2 });
  signup(2, { attempt: 7 });
  signup(2, { age: 90 * day });
  signup(2, { age: -1 });
  signup(2, { sent: now });
  add(2, 4, { tenant: other });
  signup(2, { tenant: other });
  const r = await read();
  assert.equal(r.totals.waiting, 15);
  assert.deepEqual(r.supply.counts, {
    out: 1,
    spent: 2,
    held: 2,
    low: 1,
    unknown: 1,
    checking: 1,
    excess: 3,
    pacing: 1,
    blocked: 1,
    retry: 1,
    review: 1,
  });
  assert.equal(count(r.supply.counts), r.totals.waiting);
  const p = r.products[0];
  assert.deepEqual(p.reasons, r.supply.counts);
  for (const v of p.variants) assert.equal(count(v.reasons), v.waiting);
  assert.deepEqual(p.variants.find((v) => v.id === "2").reasons, {
    spent: 2,
    retry: 1,
    review: 1,
  });
  assert.doesNotMatch(
    JSON.stringify(r),
    /private|secret|recipient|email|ticket|shopper|@/i,
  );
});
test("PS-13-07/11-23 Same-cycle retries keep their original claim and do not release or debit capacity again", async () => {
  const { add, signup, read, d } = setup();
  add(12, 3, { used: 2 });
  signup(12, { state: "retry", attempt: 1, ticket: 2 });
  signup(12, { state: "processing", ticket: 2 });
  signup(12, { state: "queued", attempt: 1, ticket: 1, elapsed: retryWindow });
  signup(12);
  signup(12);
  const initial = await read();
  assert.deepEqual(initial.supply.counts, {
    retry: 1,
    review: 2,
    checking: 1,
    excess: 1,
  });
  const state = () =>
    d.one("select used,cycle from alert_stock_limits where shop=?", shop);
  assert.equal(state().used, 2);
  await read({ proof: initial.proof });
  assert.equal(state().used, 2);
  d.run("update items set stock=2 where shop=?", shop);
  assert.deepEqual((await read()).supply.counts, {
    retry: 1,
    review: 2,
    spent: 2,
  });
  await assert.rejects(read({ proof: initial.proof }));
  d.run("update items set stock=0 where shop=?", shop);
  assert.equal(state().used, 0);
  assert.equal(state().cycle, 3);
  assert.deepEqual((await read()).supply.counts, { out: 3, review: 2 });
  d.run("update items set stock=1 where shop=?", shop);
  d.run("update alert_stock_limits set used=1 where shop=?", shop);
  assert.deepEqual((await read()).supply.counts, { spent: 3, review: 2 });
  d.run("update alert_stock_limits set limited=0 where shop=?", shop);
  assert.deepEqual((await read()).supply.counts, {
    retry: 1,
    review: 2,
    checking: 2,
  });
});
test("PS-13-07/08 Inventory events, dirty, late, failed, future, missing and contradicted stock never count as confirmed slots", async () => {
  const { d, add, signup, read } = setup();
  add(1, 3, { used: 1 });
  add(2, 5, { hold: true });
  add(3, 5, { listed: false });
  add(4, 0, { plan: 1 });
  for (const id of [1, 2, 3, 4]) signup(id);
  const unknown = async () => {
    const { supply } = await read();
    assert.equal(supply.fresh, false);
    assert.deepEqual(supply.counts, { unknown: 2, held: 1, blocked: 1 });
  };
  assert.deepEqual((await read()).supply.counts, {
    checking: 1,
    unknown: 1,
    held: 1,
    blocked: 1,
  });
  d.run(
    "update alert_stock_limits set last_full_check=? where shop=?",
    now,
    shop,
  );
  assert.deepEqual((await read()).supply.counts, {
    unknown: 2,
    held: 1,
    blocked: 1,
  });
  d.run("update alert_stock_limits set last_full_check=0 where shop=?", shop);
  d.run("update stores set dirty=1 where shop=?", shop);
  await unknown();
  d.run("update stores set dirty=0 where shop=?", shop);
  d.run(
    "insert into inventory_events(shop,event,received) values(?,'event',?)",
    shop,
    now,
  );
  await unknown();
  d.run("update inventory_events set processed=? where shop=?", now, shop);
  for (const [state, timestamp] of [
    ["ready", now - 300001],
    ["ready", now + 1],
    ["ready", null],
    ["failed", now],
    ["syncing", now],
  ]) {
    d.run(
      "update catalog_health set state=?,completed=? where shop=?",
      state,
      timestamp,
      shop,
    );
    await unknown();
  }
  d.run("delete from catalog_health where shop=?", shop);
  await unknown();
});
test("PS-13-07/08 Filtered product and variant watchboards use only retained open requests in the matching shop, without changing CSV columns", async () => {
  const { read, add, signup } = setup();
  add(11, 1, { used: 1 });
  signup(11);
  add(12, 1, { used: 0 });
  signup(12);
  signup(12);
  add(33, 0, { product: 3 });
  signup(33);
  add(11, 1, { tenant: other });
  signup(11, { tenant: other });
  const report = await read({
    period: "watch",
    watch: { ...watch, minimum: 2, only: true },
  });
  assert.deepEqual(report.supply.counts, { checking: 1, spent: 1, excess: 1 });
  assert.equal(report.rows.length, 1);
  assert.deepEqual(report.rows[0].reasons, report.supply.counts);
  const filters = {
    period: "watch",
    watch: { ...watch, by: "variant" },
    q: "Demo 11",
  };
  const variant = await read(filters);
  assert.equal(variant.rows.length, 1);
  assert.deepEqual(variant.supply.counts, { spent: 1 });
  const exportFile = await read({ ...filters, proof: variant.proof });
  assert.doesNotMatch(
    exportFile.csv,
    /private|secret|@|spent|checking|retry|excess/i,
  );
  assert.deepEqual(
    (await read({ q: "Demo 11" })).supply.counts,
    report.supply.counts,
  );
  assert.deepEqual((await read(filters, grants, other)).supply.counts, {
    checking: 1,
  });
  assert.equal((await read({ period: "thirty" })).supply, undefined);
  await assert.rejects(
    read(filters, { demandPlanner: true, exportReports: true }),
  );
});
test("PS-13-07/10 Demand planner and Waiting now agree on the owner’s active count and ignore future and closed requests", async () => {
  const { planner, read, add, signup } = setup();
  add(17, 2, { used: 2 });
  signup(17);
  signup(17, { sent: now });
  signup(17, { age: -5 });
  add(18, 2, { hold: true });
  signup(18);
  const sheet = await planner();
  assert.equal(sheet.demand.active, 2);
  assert.deepEqual(sheet.demand.supply, (await read()).supply);
  assert.deepEqual(sheet.demand.variants.find((v) => v.id === "17").reasons, {
    spent: 1,
  });
  assert.equal((await planner({})).demand, undefined);
});
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
test("PS-13-07/08 Owner sees snapshot limits, split variant counts, stale guidance and no customer details or hidden staff content", async (t) => {
  const { read, add, signup, d } = setup();
  add(11, 1, { used: 1 });
  add(12, 0, { hold: true });
  signup(11);
  signup(12);
  const { window: w } = new JSDOM(html, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const q = (s) => w.document.querySelector(s),
    tick = () => new Promise((r) => w.setTimeout(r, 12));
  const panel = q("#ps-wait-report"),
    box = q("#ps-wait-results");
  const form = q("#ps-wait-filters");
  const submit = async () => {
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await tick();
  };
  w.orderAction = (patch) => read(patch);
  w.renderOrders({ shop, ordersEnabled: true, canViewAlerts: true });
  panel.open = true;
  await tick();
  assert.match(box.textContent, /Slots used up · 1/);
  assert.match(box.textContent, /Paused or held · 1/);
  assert.match(box.textContent, /No inventory is reserved/);
  assert.equal(
    box.querySelector(".order .stock-reasons").textContent,
    "Paused or held · 1 / Slots used up · 1",
  );
  box.querySelector(".order").open = true;
  await tick();
  assert.equal(box.querySelectorAll("tbody .stock-reasons").length, 2);
  form.elements.period.value = "watch";
  await submit();
  assert.match(
    box.querySelector("#ps-demand-watch").textContent,
    /Slots used up/,
  );
  d.run("update stores set dirty=1 where shop=?", shop);
  await submit();
  assert.match(box.textContent, /fresh catalog sync/);
  assert.match(box.textContent, /Stock unverified · 1/);
  assert.doesNotMatch(
    box.innerHTML,
    /private-link|secret-job|shopper|@example|recipient/i,
  );
  w.renderOrders({ shop, ordersEnabled: true, canViewAlerts: false });
  assert.equal(panel.hidden, true);
  assert.equal(box.childElementCount, 0);
});

test("PS-13-07/08 Positive uncapped inventory keeps every request awaiting a check, capped siblings stay independent and planner observations never mutate delivery state", async () => {
  const { d, read, add, signup } = setup();
  add(1, 1);
  add(2, 3, { used: 2 });
  add(3, -1);
  add(4, 3);
  add(5, 2, { minimum: 2 });
  for (const id of [1, 1, 1, 2, 2, 2, 3, 4, 5]) signup(id);
  d.run(
    "insert into pending_plans(shop,id,code,created) values(?,'4','recovery',?)",
    shop,
    now,
  );
  const before = d.one("select total_changes() n").n;
  let seen = 0;
  const original = d.all;
  d.all = (sql, ...args) => {
    const rows = original(sql, ...args);
    if (sql.includes("AS excess")) {
      seen++;
      for (const row of rows)
        assert.deepEqual(Object.keys(row).sort(), [
          "excess",
          "n",
          "reason",
          "target",
        ]);
    }
    return rows;
  };
  const result = await read();
  assert.deepEqual(result.supply.counts, {
    checking: 5,
    excess: 2,
    out: 1,
    blocked: 1,
  });
  const variants = result.products[0].variants;
  assert.deepEqual(variants.find((v) => v.id === "1").reasons, { checking: 3 });
  assert.deepEqual(variants.find((v) => v.id === "2").reasons, {
    checking: 1,
    excess: 2,
  });
  assert.equal(seen, 1);
  assert.equal(d.one("select total_changes() n").n, before);
});
