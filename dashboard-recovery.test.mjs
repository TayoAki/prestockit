import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
const source = readFileSync("admin.html", "utf8").replace(
  "<!-- OPERATIONS -->",
  () => readFileSync("reports-admin.html", "utf8"),
);
async function mount(t) {
  const w = new JSDOM(source, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  const now = Date.now();
  const item = {
    title: "Amber",
    id: "10",
    url: "https://example.test",
    plan: "101",
    planonly: 1,
    policy: "CONTINUE",
    owned: 1,
    product_gid: "gid://shopify/Product/10",
    variant_count: 2,
    groupid: "a",
    has_group: 1,
    stock: 0,
    eta: "2099-01-01",
    placement: { outcome: "verified", theme: "123", checked: now },
  };
  const data = {
    shop: "qa.myshopify.com",
    billing: { allowed: true },
    items: [item, { ...item, id: "11", plan: "102", title: "Slate" }],
    catalogHealth: { state: "ready", completed: now - 50, attempted: now },
    operations: {},
    ordersEnabled: true,
    canViewAlerts: true,
    notifications: { states: { failed: 1 } },
    stats: { orders: 0, units: 0, tests: 0, waiting: 0, sent: 0, failed: 1 },
  };
  w.shopify = { idToken: async () => "x" };
  w.fetch = async () => Response.json(data);
  for (const s of w.document.querySelectorAll("script:not([src])"))
    await w.eval(s.textContent);
  const el = (id) => w.document.getElementById(id);
  return { w, data, el, refresh: () => el("sync").onclick() };
}
test("PS-02-06/13 overdue work outranks mail, opens filtered live orders and persists until verified recovery", async (t) => {
  const { w, data, el, refresh } = await mount(t);
  const calls = [];
  let report = {
    totals: { overdue: 2, upcoming: 1, due: 4, review: 0 },
    coverage: { complete: true, refreshed: Date.now() },
  };
  w.orderAction = async (x) => {
    calls.push(x);
    if (!report) throw Error("down");
    return report;
  };
  const message = () => el("psDueWarning").textContent;
  await el("ps-refresh").onclick();
  assert.match(message(), /2 orders are past planned release/);
  assert.ok(
    el("psChecks").textContent.indexOf(message()) <
      el("psChecks").textContent.indexOf("held requests"),
  );
  el("psDueWarning").querySelector("button").click();
  await new Promise((r) => w.setTimeout(r, 20));
  assert.equal(calls.at(-1).tests, false);
  assert.equal(calls.at(-1).due, "overdue");
  const ok = report;
  report = null;
  await el("ps-refresh").onclick();
  assert.match(message(), /2 orders/);
  assert.match(message(), /incomplete/);
  report = {
    ...ok,
    totals: { ...ok.totals, overdue: 0 },
    coverage: { ...ok.coverage, complete: false },
  };
  await el("ps-refresh").onclick();
  assert.match(message(), /2 orders/);
  report.coverage.complete = true;
  await el("ps-refresh").onclick();
  assert.equal(message(), "");
  report = ok;
  await el("ps-refresh").onclick();
  data.ordersEnabled = false;
  await refresh();
  assert.equal(message(), "");
});
test("PS-02-02/11 count verified products and offers separately and retain the last successful sync", async (t) => {
  const { data, el, refresh } = await mount(t);
  const status = () => el("psChecks").textContent;
  assert.match(status(), /2 verified offers across 1 product\b/);
  data.items[0].plan = null;
  data.items[0].has_group = 0;
  await refresh();
  assert.match(status(), /1 verified offer across 1 product\b/);
  data.items[1].plan = null;
  data.items[1].has_group = 0;
  await refresh();
  assert.match(status(), /0 verified offers/);
  data.items[1].plan = "102";
  data.items[1].has_group = 1;
  data.catalogHealth.state = "failed";
  await refresh();
  assert.doesNotMatch(status(), /1 verified offer/);
  assert.match(status(), /Last sync attempt/);
  assert.match(status(), /Last sync /);
  assert.match(status(), /Refresh failed/);
});
