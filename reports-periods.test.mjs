import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";

const tenant = "a.myshopify.com";
const prev = "2027-03-06T22:52Z";
const current = "2027-03-10T10:00Z";
const page = (nodes, endCursor = null) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
});
function item(id, qty = 2, currencyCode = "USD", plan = 11) {
  const amount = (amount) => ({ presentmentMoney: { amount, currencyCode } });
  return {
    id: "gid://shopify/LineItem/" + id,
    name: "Private title",
    sku: "Private SKU",
    quantity: qty,
    sellingPlan: {
      name: "Preorder",
      sellingPlanId: "gid://shopify/SellingPlan/" + plan,
    },
    originalTotalSet: amount("15.01"),
    discountAllocations: [{ allocatedAmountSet: amount("1.03") }],
  };
}
function order(id, createdAt = current, patch = {}) {
  return {
    id: "gid://shopify/Order/" + id,
    name: "#PRIVATE" + id,
    test: false,
    edited: false,
    createdAt,
    updatedAt: createdAt,
    presentmentCurrencyCode: "USD",
    cancelledAt: null,
    displayFinancialStatus: "PAID",
    lineItems: page([item(id)]),
    ...patch,
  };
}
function setup(
  rows = [],
  {
    installed = "2026-01-01T00:00Z",
    remoteInstalled,
    clock = "2027-03-15T16:00Z",
    override,
  } = {},
) {
  const d = database(":memory:"),
    requests = [];
  for (const [shop, plan] of [
    [tenant, 11],
    ["b.myshopify.com", 22],
  ]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run("insert into plans values(?,?)", shop, String(plan));
    d.run(
      "update installations set installed=? where shop=?",
      installed ? Date.parse(installed) : null,
      shop,
    );
  }
  const query = async (q, x) => {
    requests.push([q, x]);
    if (q === reportQueries.zone)
      return {
        shop: { ianaTimezone: "America/New_York" },
        currentAppInstallation: { createdAt: remoteInstalled },
      };
    if (override) return override(q, x);
    if (q === reportQueries.checkoutWindow) return { orders: page(rows) };
    throw Error("Unexpected report read");
  };
  const read = (patch = {}) =>
    orderReport(
      d,
      tenant,
      query,
      {
        view: "periods",
        actor: "7",
        now: Date.parse(clock),
        period: "week",
        fulfillment: true,
        tests: false,
        ...patch,
      },
      { demandPlanner: true, exportReports: true },
    );
  return { read, requests };
}
test("PS-13-13/16/27 shop-local Monday boundaries across DST, owned quantities and order counts only", async () => {
  const { read, requests } = setup([
    order(1, "2027-03-08T04:59:59.999Z"),
    order(2, "2027-03-08T05:00Z", {
      lineItems: page([item(1), item(1), item(2, 1), item(8, 7, "USD", 22)]),
    }),
    order(3, "2027-03-15T03:59:59.999Z", { cancelledAt: "2027-03-15T04:00Z" }),
    order(4, "2027-03-15T04:00Z"),
    order(5, "2027-03-01T04:59Z"),
    order(6, current, { test: true }),
    order(7, current, { lineItems: page([item(6, 2, "USD", 22)]) }),
  ]);
  const live = await read();
  assert.equal(live.period, "week");
  assert.equal(live.from, "2027-03-08");
  assert.equal(live.to, "2027-03-14");
  assert.equal(live.previousFrom, "2027-03-01");
  assert.equal(live.previousTo, "2027-03-07");
  assert.equal(live.complete, true);
  assert.deepEqual(live.current.totals, {
    orders: 2,
    units: 5,
    paid: 1,
    cancelled: 1,
  });
  assert.deepEqual(live.previous.totals, {
    orders: 1,
    units: 2,
    paid: 1,
    cancelled: 0,
  });
  assert.doesNotMatch(
    JSON.stringify(live),
    /gid:|PRIVATE|Private|export|sku|supplier/,
  );
  assert.equal(requests.length, 2);
  assert.equal(
    requests[1][1].filter,
    "created_at:>='2027-03-01T05:00:00.000Z' AND created_at:<'2027-03-15T04:00:00.000Z' AND test:false",
  );
  const qa = await read({ tests: true });
  assert.equal(qa.tests, true);
  assert.equal(qa.current.totals.orders, 1);
  assert.equal(qa.previous.totals.units, 0);
  assert.match(requests.at(-1)[1].filter, /test:true$/);
});
test("PS-13-15/27 calendar month compares unequal durations with separate original prices, missing prices remain unknown", async () => {
  const { read, requests } = setup(
    [
      order(1, "2027-01-01T05:00Z"),
      order(2, "2027-02-01T05:00Z"),
      order(3, "2027-02-02T05:00Z", {
        presentmentCurrencyCode: "EUR",
        lineItems: page([item(3, 1, "EUR")]),
      }),
      order(4, "2027-03-01T04:59Z", {
        edited: true,
        presentmentCurrencyCode: "CAD",
        lineItems: page([item(4, 2, "CAD")]),
      }),
    ],
    { clock: "2027-03-01T14:00Z" },
  );
  const r = await read({ period: "month" });
  assert.equal(r.previousFrom, "2027-01-01");
  assert.equal(r.to, "2027-02-28");
  assert.equal(r.current.totals.orders, 3);
  assert.equal(r.previous.totals.orders, 1);
  assert.deepEqual(
    r.current.currencies
      .map((c) => [c.currency, c.checkout?.subtotal ?? null])
      .sort(),
    [
      ["CAD", null],
      ["EUR", "13.98"],
      ["USD", "13.98"],
    ],
  );
  assert.equal(r.current.totals.subtotal, undefined);
  assert.equal(
    requests[1][1].filter,
    "created_at:>='2027-01-01T05:00:00.000Z' AND created_at:<'2027-03-01T05:00:00.000Z' AND test:false",
  );
});
test("PS-13-14/27 shop read horizon excludes partial previous month, clips a 61-day lookback and discloses coverage", async () => {
  const late = setup([order(1, "2027-02-02T05:00Z")], {
    clock: "2027-03-16T14:00Z",
  });
  const r = await late.read({ period: "month" });
  assert.equal(r.complete, true);
  assert.equal(r.previous, null);
  assert.equal(r.reason, "history");
  assert.equal(r.current.totals.orders, 1);
  assert.match(
    late.requests[1][1].filter,
    /^created_at:>='2027-02-01T05:00:00/,
  );
  const end = setup(
    [order(1, "2027-05-01T12:00Z"), order(2, "2027-05-02T12:00Z")],
    { clock: "2027-06-30T14:00Z" },
  );
  const clipped = await end.read({ period: "month" });
  assert.equal(clipped.complete, false);
  assert.equal(clipped.reason, "history");
  assert.equal(clipped.previous, null);
  assert.equal(clipped.observedFrom, "2027-05-02");
  assert.equal(clipped.current.totals.orders, 1);
  assert.match(end.requests[1][1].filter, /^created_at:>='2027-05-02T04:00:00/);
});
test("PS-13-14/27 late installation excludes partial days, unknown installation never implies full coverage", async () => {
  const partial = setup([order(1), order(2, "2027-03-13T05:00Z")], {
    installed: "2027-03-10T09:00Z",
  });
  const r = await partial.read();
  assert.equal(r.previous, null);
  assert.equal(r.reason, "installation");
  assert.equal(r.observedFrom, "2027-03-11");
  assert.equal(r.current.totals.orders, 1);
  assert.equal(r.complete, false);
  const after = setup([], { installed: "2027-03-15T12:11Z" });
  const none = await after.read();
  assert.equal(none.current, null);
  assert.equal(none.observedFrom, null);
  assert.equal(none.previous, null);
  assert.equal(after.requests.length, 1);
  const unknown = await setup([order(1)], { installed: null }).read();
  assert.equal(unknown.complete, false);
  assert.equal(unknown.reason, "unknown_install");
  assert.equal(unknown.previous, null);
});
test("PS-13-14/27 legacy coverage uses Shopify and respects the later installation after a reinstall", async () => {
  assert.match(reportQueries.zone, /currentAppInstallation\s*\{\s*createdAt/);
  const late = "2027-03-10T09:00Z",
    early = "2027-03-01T00:00Z";
  for (const [installed, remoteInstalled] of [
    [null, late],
    [early, late],
    [late, early],
  ]) {
    const r = await setup([], { installed, remoteInstalled }).read();
    assert.equal(r.observedFrom, "2027-03-11");
    assert.equal(r.reason, "installation");
    assert.equal(r.previous, null);
  }
  const before = setup([], {
    installed: null,
    remoteInstalled: "2027-03-15T12:00Z",
  });
  assert.equal((await before.read()).current, null);
  assert.equal(before.requests.length, 1);
});
test("PS-13-14 interrupted order scan, missing plan IDs and changing line pages suppress comparisons", async () => {
  const broken = setup([], {
    override: (q, x) => {
      if (x.after) throw Error("private detail");
      return { orders: page([order(1)], "next") };
    },
  });
  const r = await broken.read();
  assert.equal(r.previous, null);
  assert.equal(r.complete, false);
  assert.equal(r.reason, "incomplete_pages");
  assert.equal(r.current.totals.orders, 1);
  assert.equal(r.current.currencies[0].checkout, null);
  assert.doesNotMatch(JSON.stringify(r), /private/i);
  const missing = await setup([
    order(1, current, {
      lineItems: page([
        { ...item(1), sellingPlan: { name: "Preorder", sellingPlanId: null } },
      ]),
    }),
  ]).read();
  assert.equal(missing.reason, "missing_plan_id");
  assert.equal(missing.current, null);
  assert.equal(missing.previous, null);
  const changed = await setup([], {
    override: (q) =>
      q === reportQueries.checkoutWindow
        ? {
            orders: page([
              order(1),
              order(2, current, { lineItems: page([item(2)], "more") }),
            ]),
          }
        : { order: { updatedAt: prev, lineItems: page([item(3)]) } },
  }).read();
  assert.equal(changed.previous, null);
  assert.equal(changed.reason, "incomplete_pages");
});
test("PS-13-14 bounds work even with a long stream of irrelevant orders, accepts no range or export overrides", async () => {
  let n = 0;
  const { read, requests } = setup([], {
    override: () => ({ orders: page([], String(++n)) }),
  });
  for (const bad of [
    { from: "2012-01-01" },
    { actor: "" },
    { period: "seven" },
    { proof: "x" },
    { tests: "false" },
    { limit: 100 },
  ]) {
    await assert.rejects(read(bad), { name: "ZodError" });
  }
  assert.equal(requests.length, 0);
  const r = await read();
  assert.ok(n > 1 && n <= 60);
  assert.equal(r.complete, false);
  assert.equal(r.current, null);
  assert.equal(r.previous, null);
  assert.equal(r.reason, "incomplete_pages");
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
const state = { ordersEnabled: true, shop: tenant };
function dashboard(t) {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const el = (id) => w.document.getElementById("ps-period-" + id);
  const panel = el("report"),
    form = el("filters"),
    results = el("results"),
    status = el("status");
  const tick = () => new Promise((r) => w.setTimeout(r, 12));
  const run = async () => {
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await tick();
  };
  return { w, panel, form, results, status, tick, run };
}
test("PS-13-13/15/16/27 report on demand with accessible mobile labels, period changes, resets and separated test data", async (t) => {
  const { w, panel, form, results, status, tick, run } = dashboard(t);
  const { read, requests } = setup([
    order(1, prev),
    order(2),
    order(3),
    order(4, current, { test: true }),
    order(5, "2027-02-02T12:00Z", { test: true }),
  ]);
  w.orderAction = read;
  w.renderOrders(state);
  panel.open = true;
  await tick();
  assert.equal(requests.length, 0);
  await run();
  assert.equal(requests.length, 2);
  assert.equal(status.getAttribute("role"), "status");
  assert.match(
    status.textContent,
    /Live orders.*2027-03-08.*2027-03-14.*America\/New_York/,
  );
  assert.match(results.textContent, /2027-03-01.*2027-03-07/);
  assert.match(results.textContent, /\+1/);
  assert.match(results.textContent, /27.96/);
  assert.match(results.textContent, /13.98/);
  assert.equal(results.querySelector("td:not([data-label])"), null);
  form.elements.period.value = "month";
  form.elements.scope.value = "qa";
  form.dispatchEvent(new w.Event("input"));
  assert.equal(results.textContent, "");
  await run();
  assert.match(status.textContent, /Test orders only.*2027-02-01/);
  assert.match(results.textContent, /60 days/);
  assert.doesNotMatch(results.textContent, /Change|27.96/);
  assert.match(results.textContent, /13.98/);
  w.renderOrders({ shop: tenant, ordersEnabled: false });
  assert.equal(results.textContent, "");
  assert.equal(panel.open, false);
  assert.equal(form.elements.scope.value, "live");
});
test("PS-13-14 stale responses, partial ranges, duplicate submits and staff access changes", async (t) => {
  const { w, panel, form, results, status, tick, run } = dashboard(t);
  const blocked = await setup([], { installed: "2027-03-15T11:00Z" }).read();
  const currentReport = await setup([order(1)]).read();
  let finish,
    calls = 0;
  w.orderAction = async () => {
    calls++;
    return new Promise((r) => {
      finish = r;
    });
  };
  w.renderOrders(state);
  panel.open = true;
  await tick();
  await run();
  await run();
  assert.equal(calls, 1);
  w.renderOrders({ shop: "other.myshopify.com", ordersEnabled: true });
  finish(currentReport);
  await tick();
  assert.equal(results.textContent, "");
  assert.equal(panel.open, false);
  panel.open = true;
  await tick();
  w.orderAction = async () => blocked;
  await run();
  assert.match(results.textContent, /installation/);
  assert.match(results.textContent, /No complete/);
  assert.equal(results.querySelector("table"), null);
  w.orderAction = async () => {
    throw Error("private");
  };
  await run();
  assert.match(status.textContent, /access/);
  assert.doesNotMatch(status.textContent, /private/);
  assert.equal(results.textContent, "");
});
