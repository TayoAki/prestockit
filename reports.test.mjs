import test from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { orderReport } from "./reports.js";

const tenant = "alpha.myshopify.com",
  now = Date.parse("2027-03-14T20:00Z");
const gid = (kind, id = 1) => "gid://shopify/" + kind + "/" + id;
const page = (nodes, cursor) => ({
  nodes,
  pageInfo: { hasNextPage: Boolean(cursor), endCursor: cursor },
});
const line = (id = 1, patch = {}) => ({
  id: gid("LineItem", id),
  name: "Blue / M",
  quantity: 3,
  currentQuantity: 3,
  unfulfilledQuantity: 3,
  variant: { id: gid("ProductVariant", id) },
  sellingPlan: {
    name: "Preorder · ships 2027-03-20",
    sellingPlanId: gid("SellingPlan", 11),
  },
  ...patch,
});
const head = (id, lines, patch = {}) => ({
  id: gid("Order", id),
  name: "#" + id,
  test: false,
  presentmentCurrencyCode: "USD",
  displayFinancialStatus: "PAID",
  createdAt: "2027-03-14T14:00Z",
  updatedAt: "2027-03-14T15:00Z",
  cancelledAt: null,
  lineItems: page(lines),
  ...patch,
});
const groupLine = (id, qty, lid = 1) => ({
  id: gid("FulfillmentOrderLineItem", id),
  remainingQuantity: qty,
  lineItem: { id: gid("LineItem", lid) },
});
const group = (qty, patch = {}) => ({
  id: gid("FulfillmentOrder"),
  status: "SCHEDULED",
  fulfillAt: "2027-03-22T12:00Z",
  lineItems: page([groupLine(1, qty)]),
  ...patch,
});
const fulfilled = (qty) => ({
  id: gid("Fulfillment"),
  status: "SUCCESS",
  createdAt: "2027-03-14T15:00Z",
  fulfillmentLineItems: page([
    {
      id: gid("FulfillmentLineItem"),
      quantity: qty,
      lineItem: { id: gid("LineItem") },
    },
  ]),
});
const detail = (groups, receipts = [], patch = {}) => ({
  id: gid("Order"),
  updatedAt: "2027-03-14T15:00Z",
  fulfillments: receipts,
  fulfillmentsCount: {
    count: new Set(receipts.map((r) => r.id)).size,
    precision: "EXACT",
  },
  fulfillmentOrders: page(groups),
  ...patch,
});
function fixture(orders, details, fn, seed) {
  const d = database(":memory:");
  for (const [shop, p] of [
    [tenant, 11],
    ["beta.myshopify.com", 22],
  ]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run("insert into plans values(?,?)", shop, String(p));
  }
  if (seed) seed(d);
  return async (opts = {}, shop = tenant, trusted = {}) =>
    orderReport(
      d,
      shop,
      async (q, x) => {
        const name = q.match(/query (\w+)/)[1];
        const alt = fn?.(name, x);
        if (alt !== undefined) return alt;
        if (name === "RefundHistory")
          return { order: { updatedAt: orders[0].updatedAt, refunds: [] } };
        if (name === "OrderZone")
          return { shop: { ianaTimezone: "America/New_York" } };
        if (name === "OrderWindow" || name === "InsightWindow")
          return { orders: page(orders) };
        if (name === "OrderCommitments")
          return { order: { ...details, id: x.id } };
        throw Error(name);
      },
      { ...opts, now: trusted.clock || now, actor: trusted.actor || "11" },
      trusted,
    );
}
test("PS-08-13 cancelled and refunded three-unit order retains gross activity and owes zero", async () => {
  const a = await fixture(
    [
      head(1, [line(1, { currentQuantity: 0, unfulfilledQuantity: 0 })], {
        displayFinancialStatus: "REFUNDED",
        cancelledAt: "2027-03-14T16:00Z",
      }),
    ],
    detail([]),
  )();
  assert.equal(a.totals.units, 3);
  assert.equal(a.totals.due, 0);
  assert.equal(a.totals.cancelled, 1);
  assert.equal(a.totals.paid, 0);
  assert.equal(a.rows[0].due, 0);
});
test("PS-08-07 mixed paid order counts two plans once, one shipped and one removed", async () => {
  const l = line(1, { currentQuantity: 2, unfulfilledQuantity: 1 });
  const a = await fixture(
    [head(1, [line(7, { sellingPlan: null }), l, l, line(2)])],
    detail(
      [
        group(1),
        group(3, {
          id: gid("FulfillmentOrder", 2),
          lineItems: page([groupLine(2, 3, 2)]),
        }),
      ],
      [fulfilled(1), fulfilled(1)],
    ),
  )();
  assert.equal(a.coverage.complete, true);
  assert.equal(a.totals.orders, 1);
  assert.equal(a.totals.paid, 1);
  assert.equal(a.totals.units, 6);
  assert.equal(a.totals.removed, 1);
  assert.equal(a.totals.due, 4);
  assert.equal(a.totals.fulfilled, 1);
  assert.equal(a.totals.paidDue, 4);
  assert.equal(
    a.rows[0].adminUrl,
    "https://admin.shopify.com/store/alpha/orders/1",
  );
  assert.equal(a.rows[0].lines.length, 2);
  assert.equal(a.rows[0].lines[0].originalDate, "2027-03-20");
  assert.equal(
    a.rows[0].lines[0].groups[0].dispatch,
    Date.parse("2027-03-22T12:00Z"),
  );
});
test("PS-13-03 refunds without removal and pending payments preserve outstanding units, never count as paid", async () => {
  for (const status of [
    "PARTIALLY_REFUNDED",
    "PARTIALLY_PAID",
    "REFUNDED",
    "AUTHORIZED",
    "PENDING",
  ]) {
    const fn = fixture(
      [head(1, [line()], { displayFinancialStatus: status })],
      detail([group(3)]),
    );
    const a = await fn({ finance: status });
    assert.equal(a.totals.paid, 0);
    assert.equal(a.totals.paidDue, 0);
    assert.equal(a.totals.due, 3);
    assert.equal(a.totals.removed, 0);
    assert.equal((await fn({ finance: "PAID" })).totals.orders, 0);
  }
});
test("PS-08-10 overdue and upcoming orders use current group dispatch and distinguish release from shipment", async () => {
  const fn = fixture(
    [head(1, [line()]), head(2, [line()])],
    {},
    (name, { id }) => {
      if (name === "OrderCommitments")
        return {
          order: detail(
            [
              group(3, {
                status: "OPEN",
                fulfillAt:
                  id === gid("Order")
                    ? "2027-03-13T12:00Z"
                    : "2027-03-17T12:00Z",
              }),
            ],
            [],
            { id },
          ),
        };
    },
  );
  const a = await fn({ due: "overdue" });
  assert.equal(a.totals.orders, 1);
  assert.equal(a.totals.overdue, 1);
  assert.equal(a.totals.fulfilled, 0);
  assert.equal(a.rows[0].label, "#1");
  assert.equal((await fn({ due: "upcoming" })).rows[0].label, "#2");
});
test("PS-08-04 filter, cursor binding, test exclusion and tenant ownership", async () => {
  const fn = fixture(
    [
      head(1, [line()]),
      head(2, [line()]),
      head(2, [line()]),
      head(3, [line()], { test: true }),
    ],
    detail([group(3)]),
  );
  const a = await fn({ limit: 1 });
  assert.equal(a.totals.orders, 2);
  assert.equal(a.rows.length, 1);
  assert.ok(a.next);
  const b = await fn({ limit: 1, after: a.next });
  assert.equal(b.next, null);
  assert.notEqual(b.rows[0].id, a.rows[0].id);
  await assert.rejects(fn({ limit: 1, after: a.next, tests: true }), {
    name: "ZodError",
  });
  await assert.rejects(fn({ limit: 1, after: a.next }, "beta.myshopify.com"), {
    name: "ZodError",
  });
  await assert.rejects(fn({ limit: 1, after: a.next + "extra" }), {
    name: "ZodError",
  });
  assert.equal((await fn({ tests: true })).totals.orders, 1);
  assert.equal((await fn({ q: "1" })).rows[0].label, "#1");
  assert.equal((await fn({ q: "#2" })).totals.orders, 1);
  assert.equal((await fn({}, "beta.myshopify.com")).totals.orders, 0);
});
test("PS-08-14 partial line cancellation and zero actual shipments keep siblings intact", async () => {
  const l = line(1, { currentQuantity: 0, unfulfilledQuantity: 0 });
  const a = await fixture(
    [head(1, [l, line(2)])],
    detail([group(3, { lineItems: page([groupLine(2, 3, 2)]) })]),
  )();
  assert.equal(a.totals.due, 3);
  assert.equal(a.totals.removed, 3);
  assert.equal(a.rows[0].lines[0].due, 0);
  assert.equal(a.rows[0].lines[1].due, 3);
  assert.equal(a.rows[0].cancelled, null);
});
test("PS-13-14 no permission, partial assignment and changed source are unknown, never a verified zero", async () => {
  for (const [data, opts] of [
    [detail([]), {}],
    [detail([group(1)]), {}],
    [detail([group(3)], [], { updatedAt: "2027-03-15T14:00Z" }), {}],
    [detail([group(3)]), { fulfillment: false }],
    [detail([group(3, { status: "CANCELLED" })]), {}],
  ]) {
    const a = await fixture(
      [head(1, [line()])],
      data,
    )({ ...opts, due: "unknown" });
    assert.equal(a.coverage.complete, false);
    assert.equal(a.totals.unknown, 1);
    assert.equal(a.rows[0].due, null);
    assert.equal(a.variants[0].unknown, 1);
  }
});
test("PS-13-13 shop date boundaries use local DST and reject out-of-range queries", async () => {
  let filter;
  const fn = fixture([head(1, [line()])], detail([group(3)]), (k, x) => {
    if (k === "OrderWindow") filter = x.filter;
  });
  const a = await fn({ from: "2027-03-14", to: "2027-03-14" });
  assert.equal(a.coverage.earliest, Date.parse("2027-03-14T05:00Z"));
  assert.match(filter, /2027-03-15T04:00:00/);
  await assert.rejects(fn({ from: "2027-01-01" }), { name: "ZodError" });
  await assert.rejects(fn({ from: "2027-03-14", to: "2027-03-13" }), {
    name: "ZodError",
  });
  await assert.rejects(fn({ shop: "beta" }), { name: "ZodError" });
});
test("PS-08-02 traverse paged items, schedules and shipment lines, deduplicating event replays", async () => {
  const ord = head(1, [], {
    lineItems: page([line(2, { sellingPlan: null })], "more"),
  });
  const assigned = detail(
    [],
    [{ ...fulfilled(1), fulfillmentLineItems: page([], "legs") }],
    { fulfillmentOrders: page([], "groups") },
  );
  const more = group(1, { lineItems: page([groupLine(1, 1)], "quantities") });
  const a = await fixture([ord], assigned, (k, x) => {
    if (k === "MoreOrderItems")
      return {
        order: {
          updatedAt: ord.updatedAt,
          lineItems: page([line(1, { unfulfilledQuantity: 2 })]),
        },
      };
    if (k === "MoreOrderGroups")
      return {
        order: { updatedAt: ord.updatedAt, fulfillmentOrders: page([more]) },
      };
    if (k === "MoreGroupLines")
      return {
        fulfillmentOrder: {
          lineItems: page([groupLine(1, 1), groupLine(2, 1)]),
        },
      };
    if (k === "MoreShipmentLines")
      return {
        node: { fulfillmentLineItems: fulfilled(1).fulfillmentLineItems },
      };
    if (k === "OrderWindow")
      return { orders: x.after ? page([ord]) : page([ord], "more") };
  })();
  assert.equal(a.totals.fulfilled, 1);
  assert.equal(a.totals.orders, 1);
  assert.equal(a.totals.due, 2);
  assert.equal(a.coverage.complete, true);
});
test("PS-13-14 repeated cursor and interrupted pages are visibly incomplete", async () => {
  const read = fixture([], detail([group(3)]), (k) =>
    k === "OrderWindow"
      ? { orders: page([head(1, [line()])], "bad") }
      : undefined,
  );
  const a = await read();
  assert.equal(a.coverage.complete, false);
  assert.equal(a.totals.orders, 1);
  assert.match(a.coverage.reason, /incomplete_pages/);
});
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
test("PS-08-01 admin report loads only for permitted expansion, renders text, filters tests and drops stale results", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const el = (id) => w.document.getElementById(id);
    const payload = await fixture(
      [head(1, [line(1, { name: "<img src=x>" })])],
      detail([group(3)]),
    )();
    const queue = [];
    w.orderAction = (filters) =>
      new Promise((resolve) => queue.push({ filters, resolve }));
    w.renderOrders({ ordersEnabled: true, shop: tenant });
    assert.equal(queue.length, 0);
    el("ps-order-view").open = true;
    await new Promise((r) => w.setTimeout(r, 5));
    assert.equal(queue.length, 1);
    assert.equal(queue[0].filters.tests, false);
    queue[0].resolve(payload);
    await Promise.resolve();
    await new Promise((r) => w.setTimeout(r, 0));
    assert.match(el("ps-order-list").textContent, /3 due/);
    assert.match(el("ps-order-list").textContent, /<img src=x>/);
    assert.equal(el("ps-order-list").querySelector("img"), null);
    assert.equal(
      el("ps-order-list").querySelector("a").href,
      payload.rows[0].adminUrl,
    );
    const form = el("ps-order-filters");
    form.elements.scope.value = "qa";
    form.requestSubmit();
    assert.equal(queue[1].filters.tests, true);
    w.renderOrders({ ordersEnabled: false });
    queue[1].resolve(payload);
    await new Promise((r) => w.setTimeout(r, 0));
    assert.equal(el("ps-orders").hidden, true);
    assert.equal(el("ps-order-list").textContent, "");
  } finally {
    w.close();
  }
});
test("PS-13-15 currencies stay separate and linked refunds never take unrelated money or quantity", async () => {
  const first = head(1, [line()], {
    presentmentCurrencyCode: "CAD",
    displayFinancialStatus: "PARTIALLY_REFUNDED",
  });
  const second = head(2, [line()], { presentmentCurrencyCode: "EUR" });
  const refunded = (id, amount) => ({
    quantity: 1,
    lineItem: { id: gid("LineItem", id) },
    subtotalSet: { presentmentMoney: { amount, currencyCode: "CAD" } },
  });
  const fn = fixture([first, second], detail([group(3)]), (k) => {
    if (k === "RefundHistory")
      return {
        order: {
          updatedAt: first.updatedAt,
          refunds: [
            {
              id: gid("Refund"),
              createdAt: "2027-03-14T17:00Z",
              refundLineItems: page([refunded(99, "500.00")], "r2"),
            },
          ],
        },
      };
    if (k === "MoreRefundLines")
      return { node: { refundLineItems: page([refunded(1, "9.90")]) } };
  });
  const a = await fn();
  assert.equal(a.currencies.length, 2);
  assert.ok(a.currencies.every((c) => c.due === 3));
  const rows = (await fn({ currency: "CAD" })).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].due, 3);
  assert.deepEqual(
    rows[0].events.map((e) => e.kind),
    ["placed", "refund record"],
  );
  assert.equal(rows[0].events[1].currency, "CAD");
  assert.equal(rows[0].events[1].amount, "9.90");
  assert.equal(rows[0].lines[0].refunds.length, 1);
  await assert.rejects(fn({ currency: "USDX" }), { name: "ZodError" });
});
const owner = { exportReports: true };
test("PS-08-20 owner exports default off and fail closed on role, filter, actor, content or time changes", async () => {
  const order = head(1, [line(1, { sku: "=1+1", vendor: "example\nbrand" })]);
  const load = fixture([order], detail([group(3)]));
  assert.equal((await load()).exportProofs, undefined);
  await assert.rejects(load({ exportReports: true }), { name: "ZodError" });
  const report = await load({}, tenant, owner);
  const pick = { exportKind: "orders", proof: report.exportProofs.orders };
  assert.equal(report.rows[0].lines[0].vendor, undefined);
  assert.equal(report.rows[0].lines[0].sku, undefined);
  const { file, csv } = await load(pick, tenant, owner);
  assert.match(file, /^prestockit-orders-live-.*csv$/);
  assert.match(csv, /"'=1\+1"/);
  assert.doesNotMatch(csv, /example|myshopify|gid:|@/);
  await assert.rejects(load(pick), { name: "ZodError" });
  await assert.rejects(load({ ...pick, q: "1" }, tenant, owner), {
    name: "ZodError",
  });
  await assert.rejects(load(pick, tenant, { ...owner, actor: "12" }), {
    name: "ZodError",
  });
  await assert.rejects(load(pick, tenant, { ...owner, clock: now + 300001 }), {
    name: "ZodError",
  });
  order.displayFinancialStatus = "PENDING";
  await assert.rejects(load(pick, tenant, owner), { name: "ZodError" });
});
test("PS-08-22 supplier groups split dates across all pages without names or references", async () => {
  const orders = [1, 2].map((i) =>
    head(i, [line(1, { vendor: " +example", sku: null })]),
  );
  const load = fixture(
    orders,
    detail([
      group(1),
      group(2, {
        id: gid("FulfillmentOrder", 2),
        fulfillAt: "2027-03-23T12:00Z",
        lineItems: page([groupLine(2, 2)]),
      }),
    ]),
  );
  const r = await load({ limit: 1 }, tenant, owner);
  assert.ok(r.next);
  const { csv } = await load(
    { exportKind: "supplier", proof: r.exportProofs.supplier },
    tenant,
    owner,
  );
  assert.match(csv, /"'\+example","Unknown SKU","2027-03-22","2"/);
  assert.match(csv, /"'\+example","Unknown SKU","2027-03-23","4"/);
  assert.doesNotMatch(csv, /Blue|#1|#2|@|gid:|myshopify/);
  assert.equal(csv.trim().split("\r\n").length, 3);
});
test("PS-13-29 analytics exports match full filtered results and refuse incomplete coverage", async () => {
  const load = fixture(
    [head(1, [line()]), head(2, [line()]), head(3, [line()], { test: true })],
    detail([group(3)]),
  );
  const r = await load({ limit: 1 }, tenant, owner);
  const { csv } = await load(
    { exportKind: "analytics", proof: r.exportProofs.analytics },
    tenant,
    owner,
  );
  assert.match(csv, /"USD","2","2","6","6","6","0","0","0","0"/);
  assert.equal(
    (await load({ fulfillment: false }, tenant, owner)).exportProofs,
    undefined,
  );
});
test("PS-08-20 downloads require a fresh server check, dirty controls prevent export, revocation clears pending work", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const payload = await fixture([head(1, [line()])], detail([group(3)]))(
      {},
      tenant,
      owner,
    );
    let started = 0,
      resolve;
    w.orderAction = async (f) => {
      if (!f.exportKind) return payload;
      started++;
      return await new Promise((r) => (resolve = r));
    };
    w.renderOrders({ shop: tenant, ordersEnabled: true });
    w.document.querySelector("#ps-order-view").open = true;
    await new Promise((r) => w.setTimeout(r, 10));
    const nav = w.document.querySelector("nav[aria-label='CSV downloads']");
    nav.closest("details").open = true;
    assert.equal(nav.querySelectorAll("button").length, 3);
    const button = nav.querySelector("button");
    const field = w.document.querySelector("input[type=search]");
    field.value = "changed";
    button.click();
    assert.equal(started, 0);
    field.value = "";
    button.click();
    assert.equal(started, 1);
    assert.equal(button.disabled, true);
    let created = false;
    w.URL.createObjectURL = () => {
      created = true;
      return "blob:sample";
    };
    w.renderOrders({ ordersEnabled: false });
    resolve({ file: "prestockit-orders-live.csv", csv: "data" });
    await new Promise((r) => w.setTimeout(r, 0));
    assert.equal(created, false);
  } finally {
    w.close();
  }
});
const planFeature = { demandPlanner: true };
function seedDemand(d) {
  for (const shop of [tenant, "beta.myshopify.com"]) {
    d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
    for (const id of ["1", "2", "3"]) {
      d.run(
        "insert into items(shop,id,title,stock,url,product_gid) values(?,?,?,?,?,?)",
        shop,
        id,
        "Sample " + id,
        Number(id),
        "https://example.test",
        gid("Product", id === "3" ? 99 : 33),
      );
      const dims = [
        { name: "Colour", value: id === "1" ? "Blue" : "blue" },
        { name: "Size", value: id === "1" ? "Small" : "Medium" },
      ];
      d.run(
        "insert into catalog_meta(shop,id,sku,template,options) values(?,?,?,'product',?)",
        shop,
        id,
        "SKU-" + id,
        JSON.stringify(id === "3" ? [] : id === "1" ? dims : dims.reverse()),
      );
    }
    function request(id, recipient, created = now, sent = null, attempt = 0) {
      d.run(
        "insert into alerts(shop,id,recipient,email,created,sent,attempt) values(?,?,?,?,?,?,?)",
        shop,
        id,
        recipient,
        "private-sealed",
        created,
        sent,
        attempt,
      );
    }
    request("1", "shared");
    request("2", "shared");
    request("2", "second");
    request("2", "expired", now - 90 * 86400000);
    request("2", "alreadySent", now, now);
    request("1", "failed", now, null, 7);
    request("3", "missingOption");
    d.run("insert into alert_preferences values(?,'3',0,1,1)", shop);
    if (shop !== tenant) request("1", "foreign");
  }
}
test("PS-17-01 planner separates requests, filtered commitments, stock and test scope by tenant", async () => {
  const fn = fixture(
    [
      head(1, [line()]),
      head(2, [line()], { displayFinancialStatus: "PENDING" }),
    ],
    detail([group(3)]),
    null,
    seedDemand,
  );
  assert.equal((await fn()).demand, undefined);
  await assert.rejects(fn({ demandPlanner: true }), { name: "ZodError" });
  const a = await fn({}, tenant, planFeature);
  assert.equal(a.demand.active, 4);
  assert.equal(a.demand.held, 1);
  const first = a.demand.variants.find((v) => v.id === "1");
  assert.equal(first.due, 6);
  assert.equal(first.paidDue, 3);
  assert.equal(first.requests, 1);
  assert.equal(first.stock, 1);
  assert.doesNotMatch(
    JSON.stringify(a.demand),
    /shared|sealed|second|foreign|email/,
  );
  assert.equal(
    (await fn({ tests: true }, tenant, planFeature)).demand,
    undefined,
  );
  const filtered = await fn({ finance: "PAID" }, tenant, planFeature);
  assert.equal(filtered.demand.active, 4);
  assert.equal(filtered.demand.variants.find((v) => v.id === "1").due, 3);
});
test("PS-13-10 options ranked separately across name order, missing options, held and stale catalog", async () => {
  const fn = fixture([], null, null, seedDemand);
  const a = await fn({}, tenant, { ...planFeature, clock: now + 310000 });
  assert.deepEqual(a.demand.products, [
    { label: "33", requests: 3 },
    { label: "99", requests: 1 },
  ]);
  assert.equal(a.demand.sizes[0].label, "Medium");
  assert.equal(a.demand.colors[0].requests, 3);
  assert.equal(a.demand.unknownColor, 1);
  assert.equal(a.demand.unknownSize, 1);
  assert.equal(a.demand.fresh, false);
  assert.equal(a.demand.variants[0].stock, null);
  assert.equal(a.demand.active, 4);
});
test("PS-17-01 no-order planner works on waitlist-only stores with search and readable headings", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const payload = await fixture(
      [],
      null,
      null,
      seedDemand,
    )({}, tenant, planFeature);
    w.orderAction = async () => payload;
    w.renderOrders({ shop: tenant, ordersEnabled: true });
    w.document.querySelector("#ps-order-view").open = true;
    await new Promise((r) => w.setTimeout(r, 10));
    const el = (q) => w.document.querySelector("#ps-order-list " + q);
    assert.match(el("caption").textContent, /Variant commitments/);
    assert.equal(el("tbody").children.length, 3);
    assert.match(el("tbody th").textContent, /Sample 2/);
    el("input").value = "SKU-3";
    el("input").dispatchEvent(new w.Event("input"));
    assert.equal(el("tbody").children.length, 1);
    assert.match(el("tbody th").textContent, /Sample 3/);
  } finally {
    w.close();
  }
});
test("PS-08-02 reporting coalesces owned order details, pushes down scope and never leaks arbitrary search syntax", async () => {
  const orders = Array.from({ length: 12 }, (_, i) => head(i + 1, [line()]));
  let groups = 0,
    singles = 0,
    nativeFilter;
  const read = fixture(orders, detail([group(3)]), (name, args) => {
    if (name === "PreorderBatch") {
      groups++;
      assert.ok(args.ids.length <= 4);
      return { nodes: args.ids.map((id) => detail([group(3)], [], { id })) };
    }
    if (name === "OrderWindow" || name === "InsightWindow")
      nativeFilter = args.filter;
    if (name === "OrderCommitments") singles++;
  });
  const data = await read();
  assert.equal(data.totals.orders, 12);
  assert.equal(data.totals.due, 36);
  assert.equal(data.coverage.complete, true);
  assert.equal(groups, 3);
  assert.equal(singles, 0);
  assert.match(nativeFilter, /test:false/);
  await read({ q: "#1", tests: true });
  assert.match(nativeFilter, /test:true AND name:"1"/);
  await read({ q: '" OR name:123' });
  assert.doesNotMatch(nativeFilter, / OR /);
});
test("PS-02-05 split schedules can need both past and upcoming release reviews and still count as one order", async () => {
  const load = fixture(
    [head(1, [line()])],
    detail([
      group(1, { fulfillAt: "2027-03-14T12:00Z", status: "OPEN" }),
      group(2, {
        fulfillAt: "2027-03-16T12:00Z",
        id: gid("FulfillmentOrder", 2),
        lineItems: page([groupLine(2, 2)]),
      }),
    ]),
  );
  const r = await load();
  assert.equal(r.totals.orders, 1);
  assert.equal(r.totals.upcoming, 1);
  assert.equal(r.totals.overdue, 1);
  assert.equal(r.totals.review, 0);
  assert.equal((await load({ due: "upcoming" })).totals.orders, 1);
  assert.equal((await load({ due: "overdue" })).totals.orders, 1);
});
test("PS-02-04 home cards load explicitly and preserve live scope on drilldown", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const payload = await fixture([head(1, [line()])], detail([group(3)]))();
    const calls = [];
    w.orderAction = async (request) => {
      calls.push(request);
      return payload;
    };
    w.renderOrders({ ordersEnabled: true, shop: tenant });
    assert.equal(calls.length, 0);
    w.document.querySelector("#ps-refresh").click();
    await new Promise((r) => w.setTimeout(r, 5));
    const card = w.document.querySelector(
      "#ps-home-cards button[data-filter=outstanding]",
    );
    assert.match(card.textContent, /3Units due/);
    card.click();
    await new Promise((r) => w.setTimeout(r, 10));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tests, false);
    assert.equal(calls[1].due, "outstanding");
    w.renderOrders({ ordersEnabled: false });
    assert.equal(w.document.querySelector("#ps-home-cards").textContent, "");
  } finally {
    w.close();
  }
});
test("PS-01-12 verify only a paid test order with the exact variant, plan, purchased terms and active schedule", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const payload = await fixture(
      [head(1, [line()], { test: true })],
      detail([group(3, { fulfillAt: "2027-03-20T12:00Z" })]),
    )({ tests: true });
    const item = { id: "1", title: "Blue M", plan: "11", eta: "2027-03-20" };
    w.renderOrders({ ordersEnabled: true, shop: tenant, items: [item] });
    const form = w.document.querySelector("#ps-test-form");
    form.elements.number.value = "#1";
    const verify = async (mutate) => {
      const copy = structuredClone(payload);
      if (mutate) mutate(copy.rows[0], copy);
      w.orderAction = async (input) => {
        assert.equal(input.tests, true);
        assert.equal(input.q, "#1");
        return copy;
      };
      form.requestSubmit();
      await new Promise((r) => w.setTimeout(r, 0));
      return w.document.querySelector("#ps-test-result").textContent;
    };
    assert.match(await verify(), /^Verified test order #1/);
    for (const change of [
      (r) => (r.test = false),
      (r) => (r.cancelled = now),
      (r) => (r.finance = "PENDING"),
      (r) => (r.lines[0].plan = gid("SellingPlan", 66)),
      (r) => (r.lines[0].variant = "other"),
      (r) => (r.lines[0].groups[0].state = "OPEN"),
      (r) => (r.lines[0].groups[0].dispatch = now),
      (r) => (r.lines[0].originalDate = "2028-03-20"),
      (_, x) => (x.coverage.complete = false),
      (r) => (r.lines[0].due = 1),
    ])
      assert.doesNotMatch(await verify(change), /^Verified test order/);
  } finally {
    w.close();
  }
});

import { report } from "./reports.js";
test("PS-02-03 legacy totals deduplicate repeated order and line IDs, refuse incomplete results at the page budget", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop)values(?)", tenant);
  d.run("insert into plans(shop,plan)values(?,'11')", tenant);
  const repeated = head(1, [line(), line()]);
  const good = await report(d, tenant, async () => ({
    orders: page([repeated, repeated]),
  }));
  assert.deepEqual(good, { orders: 1, units: 3, tests: 0 });
  let calls = 0;
  await assert.rejects(
    report(d, tenant, async () => ({
      orders: page([repeated], "next" + ++calls),
    })),
    /narrower/,
  );
  assert.equal(calls, 25);
});

test("PS-16-10/PS-08-20 owner preview and export both authenticate online, downgrade and forged options cannot download", async (t) => {
  const { build } = await import("./server.js"),
    { default: request } = await import("supertest");
  const staff = {
    associated_user: {
      id: 1,
      account_owner: true,
      email_verified: true,
      email: "owner@example.test",
    },
    associated_user_scope:
      "read_inventory,read_products,read_purchase_options,read_orders,read_merchant_managed_fulfillment_orders",
  };
  const { app, d } = build(
    {
      APP_URL: "https://example.test",
      SHOPIFY_API_KEY: "client",
      SHOPIFY_API_SECRET: "fixture",
      DB_PATH: ":memory:",
      DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
      ENABLE_ORDER_EXPORTS: "1",
      ENABLE_DEMAND_PLANNER: "1",
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest: "https://" + tenant,
          iss: "https://" + tenant + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 60,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop: tenant,
            isOnline: true,
            accessToken: "fixture-online",
            onlineAccessInfo: staff,
          },
        }),
      },
    }),
  );
  d.run("insert into stores(shop) values(?)", tenant);
  d.run("insert into plans(shop,plan) values(?,'11')", tenant);
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const sample = head(1, [line()], { createdAt: new Date().toISOString() });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.headers["X-Shopify-Access-Token"], "fixture-online");
    const operation = JSON.parse(options.body).query.match(/query (\w+)/)[1];
    const result = {
      OrderScopes: {
        currentAppInstallation: {
          accessScopes: [
            { handle: "read_orders" },
            { handle: "read_merchant_managed_fulfillment_orders" },
          ],
        },
      },
      OrderZone: { shop: { ianaTimezone: "UTC" } },
      OrderWindow: { orders: page([sample]) },
      InsightWindow: { orders: page([sample]) },
      OrderCommitments: { order: detail([group(3)]) },
    }[operation];
    assert.ok(result);
    return Response.json({ data: result });
  };
  const read = (filters) =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer qa")
      .send({ action: "orders", filters });
  d.run("insert into items(shop,id,title) values(?,'1','Blue')", tenant);
  d.run(
    "insert into alerts(shop,id,recipient,created) values(?,'1','sensitive',?)",
    tenant,
    Date.now() - 1000,
  );
  const wait = { view: "waitlist", period: "active" };
  const first = await read(wait).expect(200);
  assert.equal(first.body.totals.waiting, 1);
  assert.ok(first.body.proof);
  const csv = await read({ ...wait, proof: first.body.proof }).expect(200);
  assert.doesNotMatch(csv.body.csv, /sensitive/);
  const r = await read({}).expect(200);
  assert.ok(r.body.exportProofs);
  assert.ok(r.body.demand);
  const download = { proof: r.body.exportProofs.orders, exportKind: "orders" };
  assert.match((await read(download).expect(200)).body.csv, /Original units/);
  staff.associated_user.account_owner = false;
  for (const filters of [
    wait,
    { ...wait, proof: first.body.proof },
    { ...wait, waitlistReports: true },
  ]) {
    const denied = await read(filters);
    assert.ok([400, 403].includes(denied.status));
    assert.equal(denied.body.csv, undefined);
    assert.equal(denied.body.products, undefined);
  }
  const revoked = await read(download);
  assert.ok([400, 403].includes(revoked.status));
  assert.equal(revoked.body.csv, undefined);
  await read({ exportReports: true, demandPlanner: true, ...download }).expect(
    400,
  );
  const fresh = await read({}).expect(200);
  assert.equal(fresh.body.demand, undefined);
  assert.equal(fresh.body.exportProofs, undefined);
  // A reporting staff member can see counts, never links to orders of
  // ambiguous ownership. Client-supplied privileges are not accepted.
  sample.lineItems.nodes[0].sellingPlan.sellingPlanId = null;
  const gaps = (await read({}).expect(200)).body.coverage.missingPlans;
  assert.deepEqual(gaps, { orders: 1, lines: 1 });
  await read({ reviewOrderGaps: true }).expect(400);
  staff.associated_user.account_owner = true;
  const links = (await read({}).expect(200)).body.coverage.missingPlans.review;
  assert.equal(links[0].adminUrl, "https://admin.shopify.com/store/alpha/orders/1");
  staff.associated_user.account_owner = false;
  staff.associated_user_scope =
    "read_inventory,read_products,read_purchase_options";
  await read(download).expect(403);
});
function moneyBag(amount, currencyCode = "USD") {
  return { presentmentMoney: { amount, currencyCode } };
}
const paidFacts = {
  createdAt: "2027-03-01T10:00Z",
  edited: false,
  fullyPaid: true,
  originalTotalPriceSet: moneyBag("21.60"),
  totalReceivedSet: moneyBag("21.60"),
  totalRefundedSet: moneyBag("0"),
};
test("PS-13-17 uses post-discount pre-tax presentment amounts once and skips unallocated refunds", async () => {
  const native = (amount) =>
    line(1, { priceAfterAllDiscountsBeforeTaxesSet: moneyBag(amount) });
  const first = head(1, [native("10.80")], {
    ...paidFacts,
    displayFinancialStatus: "PARTIALLY_REFUNDED",
    totalRefundedSet: moneyBag("10.80"),
  });
  const second = head(
    2,
    [
      native("3.10"),
      line(99, {
        sellingPlan: null,
        priceAfterAllDiscountsBeforeTaxesSet: moneyBag("625.00"),
      }),
    ],
    paidFacts,
  );
  const fn = fixture([first, second], detail([group(3)]), (op) => {
    if (op === "RefundHistory")
      return {
        order: {
          updatedAt: first.updatedAt,
          refunds: [
            {
              id: gid("Refund"),
              createdAt: "2027-03-14T17:00Z",
              refundLineItems: page([
                {
                  lineItem: { id: gid("LineItem") },
                  subtotalSet: moneyBag("10.80"),
                  quantity: 1,
                },
              ]),
            },
          ],
        },
      };
  });
  assert.equal((await fn()).insights, undefined);
  const result = await fn({}, tenant, planFeature);
  assert.deepEqual(result.insights.byCurrency, [
    { currency: "USD", amount: "13.90", included: 2, excluded: 0 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /625\.00|21\.60/);
  first.totalRefundedSet = moneyBag("15.00");
  assert.deepEqual((await fn({}, tenant, planFeature)).insights.byCurrency, [
    { currency: "USD", amount: "3.10", included: 1, excluded: 1 },
  ]);
});
test("PS-13-17 zero-decimal currency and incompatible presentment amounts remain separate", async () => {
  const first = head(
    1,
    [
      line(1, {
        priceAfterAllDiscountsBeforeTaxesSet: moneyBag("990.00", "JPY"),
      }),
    ],
    {
      ...paidFacts,
      presentmentCurrencyCode: "JPY",
      originalTotalPriceSet: moneyBag("990", "JPY"),
      totalReceivedSet: moneyBag("990", "JPY"),
    },
  );
  const second = head(
    2,
    [
      line(1, {
        priceAfterAllDiscountsBeforeTaxesSet: moneyBag("8.31", "CAD"),
      }),
    ],
    paidFacts,
  );
  const fn = fixture([first, second], detail([group(3)]));
  const { insights: a } = await fn({}, tenant, planFeature);
  assert.deepEqual(
    a.byCurrency.find((v) => v.currency === "JPY"),
    { currency: "JPY", amount: "990", included: 1, excluded: 0 },
  );
  assert.deepEqual(
    a.byCurrency.find((v) => v.currency === "USD"),
    { currency: "USD", amount: null, included: 0, excluded: 1 },
  );
});
test("PS-13-22 cancellation cohorts exclude recent or unpaid, keep partial reductions separate, include only cancellations within seven days", async () => {
  const orders = [
    head(1, [line()], {
      ...paidFacts,
      cancelledAt: "2027-03-05T00:00Z",
      displayFinancialStatus: "REFUNDED",
    }),
    head(2, [line()], { ...paidFacts, cancelledAt: "2027-03-11T00:00Z" }),
    head(
      3,
      [line(1, { currentQuantity: 2, unfulfilledQuantity: 2 })],
      paidFacts,
    ),
    head(4, [line()], { ...paidFacts, createdAt: "2027-03-13T12:00Z" }),
    head(5, [line()], {
      ...paidFacts,
      totalReceivedSet: moneyBag("0"),
      displayFinancialStatus: "PENDING",
    }),
  ];
  const fn = fixture(orders, null, (op, { ids }) =>
    op === "PreorderBatch"
      ? {
          nodes: ids.map((id) =>
            detail([group(id === gid("Order", 3) ? 2 : 3)], [], { id }),
          ),
        }
      : op === "OrderCommitments"
        ? { order: detail([group(3)], [], { id: gid("Order", 5) }) }
        : undefined,
  );
  const { insights: a } = await fn({}, tenant, planFeature);
  assert.equal(a.rate, "33.3");
  assert.equal(a.paidMature, 3);
  assert.equal(a.cancelledEarly, 1);
  assert.equal(a.partialReductions, 1);
  assert.equal(a.excluded, 2);
  assert.equal((await fn({ q: "1" }, tenant, planFeature)).insights.rate, null);
  assert.equal(
    (await fn({ fulfillment: false }, tenant, planFeature)).insights.rate,
    null,
  );
});
test("PS-17-05 finite local questions show dated source, withhold incomplete answers, never send a model request", async () => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const payload = await fixture(
      [head(1, [line()], paidFacts)],
      detail([group(3)]),
      null,
      seedDemand,
    )({}, tenant, planFeature);
    let calls = 0;
    w.orderAction = async () => {
      calls++;
      return payload;
    };
    w.renderOrders({ ordersEnabled: true, shop: tenant });
    w.document.querySelector("#ps-order-view").open = true;
    await new Promise((r) => w.setTimeout(r, 10));
    const picker = w.document.querySelector("#ps-order-list select");
    const pane = picker.closest("details");
    const ask = (key) => {
      picker.value = key;
      picker.dispatchEvent(new w.Event("change"));
      return pane.querySelector('[role="status"]').textContent;
    };
    assert.match(ask("demand"), /Unavailable.*Source/);
    assert.match(ask("value"), /Unavailable.*Source/);
    assert.match(ask("cancellation"), /0.0%.*Source/);
    assert.match(ask("deadlines"), /past a planned release.*Source/);
    assert.equal(ask("change_order"), "");
    assert.equal(calls, 1);
  } finally {
    w.close();
  }
});
test("PS-13-27 option trends compare only complete shop weeks and never reconstruct waitlist history", async () => {
  const prior = head(1, [line()], { createdAt: "2027-03-07T04:59:59Z" });
  const recent = head(2, [line()], { createdAt: "2027-03-07T05:00:00Z" });
  const today = head(3, [line()], { createdAt: "2027-03-14T05:00:00Z" });
  const fn = fixture(
    [prior, recent, today],
    null,
    (name, { ids }) =>
      name === "PreorderBatch"
        ? { nodes: ids.map((id) => detail([group(3)], [], { id })) }
        : undefined,
    seedDemand,
  );
  const result = await fn({}, tenant, planFeature);
  const t = result.trends;
  assert.equal(t.previous, "2027-02-28");
  assert.equal(t.previousEnd, "2027-03-06");
  assert.equal(t.recent, "2027-03-07");
  assert.equal(t.recentEnd, "2027-03-13");
  assert.deepEqual(t.totals, [3, 3]);
  assert.deepEqual(t.sizes.values, [{ label: "Small", units: [3, 3] }]);
  assert.deepEqual(t.colors.values[0].units, [3, 3]);
  assert.equal(
    (await fn({ from: "2027-03-01" }, tenant, planFeature)).trends.reason,
    "window",
  );
  assert.equal(
    (await fn({ finance: "PAID" }, tenant, planFeature)).trends.reason,
    "filters",
  );
  assert.equal(
    (await fn({ fulfillment: false }, tenant, planFeature)).trends.reason,
    "coverage",
  );
  assert.equal(
    (await fn({}, tenant, { ...planFeature, clock: now + 360000 })).trends
      .reason,
    "catalog",
  );
  assert.equal(
    (await fn({ tests: true }, tenant, planFeature)).trends,
    undefined,
  );
  assert.equal((await fn()).trends, undefined);
});
test("PS-13-27 unmapped options remain visible and suppress individual trend differences", async () => {
  const first = head(
    1,
    [line(1, { variant: { id: gid("ProductVariant", 3) } })],
    { createdAt: "2027-03-03T07:00:00Z" },
  );
  const second = head(2, [line()], { createdAt: "2027-03-09T07:00:00Z" });
  const fn = fixture([first, second], detail([group(3)]), null, seedDemand);
  const result = await fn({}, tenant, planFeature);
  assert.deepEqual(result.trends.sizes.missing, [3, 0]);
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    w.orderAction = async () => result;
    w.renderOrders({ shop: tenant, ordersEnabled: true });
    w.document.querySelector("#ps-order-view").open = true;
    await new Promise((r) => w.setTimeout(r, 10));
    const table = [...w.document.querySelectorAll("#ps-order-list table")].find(
      (t) => t.caption.textContent.startsWith("Size"),
    );
    assert.match(table.textContent, /Small03Unavailable/);
    assert.match(table.textContent, /Unmapped30Unavailable/);
  } finally {
    w.close();
  }
});
test("PS-08-13 a retired plan with a missing Shopify ID is excluded with explicit partial coverage",async()=>{
 const orphan=line(8,{sellingPlan:{sellingPlanId:null,name:"Preorder · ships 2027-03-20"},currentQuantity:0,unfulfilledQuantity:0});
 const response=await fixture([head(1,[orphan],{displayFinancialStatus:"REFUNDED"})],detail([]))({},tenant,{exportReports:true});
 assert.equal(response.rows.length,0);
 assert.equal(response.coverage.complete,false);
 assert.match(response.coverage.reason,/missing_plan_id/);
 assert.equal(response.exportProofs,undefined);
 const mixed=await fixture([head(1,[orphan,line(1)])],detail([group(3)]))();
 assert.equal(mixed.totals.units,3);assert.equal(mixed.coverage.complete,false);
});

test("PS-08-13 missing test allocations stay out of live reporting and live exports", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values(?)", tenant);
  d.run("insert into plans(shop,plan) values(?,'11')", tenant);
  const missing = line(8, {
    sellingPlan: { name: "Preorder · ships 2027-03-20", sellingPlanId: null },
  });
  const sample = head(8, [missing, missing, line(8)], { test: true });
  const live = head(1, [line()]);
  const read = () =>
    report(d, tenant, async () => ({ orders: page([sample, live]) }));
  assert.deepEqual(await read(), {
    orders: 1,
    units: 3,
    tests: 0,
    unattributedTests: true,
  });
  const run = fixture([sample, live], detail([group(3)]));
  const a = await run({}, tenant, {
    exportReports: true,
    reviewOrderGaps: true,
  });
  assert.equal(a.coverage.complete, true);
  assert.equal(a.coverage.missingPlans, undefined);
  assert.equal(a.totals.orders, 1);
  assert.ok(a.exportProofs.orders);
  const download = { exportKind: "orders", proof: a.exportProofs.orders };
  const { csv } = await run(download, tenant, owner);
  assert.match(csv, /#1/);
  assert.doesNotMatch(csv, /#8|unknown|gid:|admin\.shopify\.com/);
  const b = await run({ tests: true }, tenant, {
    exportReports: true,
    reviewOrderGaps: true,
  });
  assert.equal(b.coverage.complete, false);
  assert.equal(b.coverage.missingPlans.orders, 1);
  assert.equal(b.coverage.missingPlans.lines, 1);
  assert.equal(b.exportProofs, undefined);
  sample.test = false;
  sample.lineItems.nodes.reverse();
  assert.deepEqual(await read(), {
    orders: 1,
    units: 3,
    tests: 0,
    unattributed: true,
  });
  await assert.rejects(run(download, tenant, owner), { name: "ZodError" });
});

test("PS-08-13 owner gap review is limited to ten shop-bound order links", async () => {
  const orders = Array.from({ length: 11 }, (_, i) =>
    head(i + 1, [line(4, { sellingPlan: { sellingPlanId: null } })], {
      name: "private",
    }),
  );
  const run = fixture(orders);
  const r = await run({}, tenant, { reviewOrderGaps: true });
  assert.equal(r.coverage.missingPlans.orders, 11);
  assert.equal(r.coverage.missingPlans.review.length, 10);
  assert.doesNotMatch(JSON.stringify(r), /private/);
  const found = await run({ searchBy: "id", q: "11" }, tenant, {
    reviewOrderGaps: true,
  });
  assert.equal(
    found.coverage.missingPlans.review[0].adminUrl,
    "https://admin.shopify.com/store/alpha/orders/11",
  );
});

test("PS-08-13 unknown plan history can be inspected without guessing ownership or changing quantities", async () => {
  const orphan = line(4, {
    name: "do not return this",
    sku: "hidden",
    sellingPlan: { name: "Preorder · ships 2027-03-20", sellingPlanId: null },
  });
  const item = head(6, [orphan]);
  const extra = head(7, [
    line(2, { sellingPlan: { sellingPlanId: gid("SellingPlan", 22) } }),
  ]);
  const run = fixture([item, extra], detail([group(3)]));
  const raw = await run();
  assert.deepEqual(raw.coverage.missingPlans, { orders: 1, lines: 1 });
  const owner = { reviewOrderGaps: true, exportReports: true };
  const detailView = await run({}, tenant, owner);
  assert.equal(detailView.rows.length, 0);
  assert.deepEqual(detailView.coverage.missingPlans.review, [
    {
      id: gid("Order", 6),
      label: "#6",
      day: "2027-03-14",
      lines: 1,
      adminUrl: "https://admin.shopify.com/store/alpha/orders/6",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(detailView),
    /do not return this|hidden|Preorder · ships|LineItem|ProductVariant/,
  );
  assert.equal(
    (await run({ q: "#7" }, tenant, owner)).coverage.missingPlans,
    undefined,
  );
  assert.equal(
    (await run({ searchBy: "variant", q: "1" }, tenant, owner)).coverage
      .missingPlans,
    undefined,
  );
  assert.equal(
    (await run({ searchBy: "sku", q: "XL" }, tenant, owner)).coverage
      .missingPlans,
    undefined,
  );
  assert.equal(
    (await run({ finance: "REFUNDED" }, tenant, owner)).coverage.missingPlans,
    undefined,
  );
  await assert.rejects(run({ reviewOrderGaps: true }));
  orphan.sellingPlan.sellingPlanId = gid("SellingPlan", 22);
  const recheck = await run({}, tenant, owner);
  assert.equal(recheck.coverage.missingPlans, undefined);
  assert.equal(recheck.coverage.complete, true);
  assert.equal(recheck.totals.orders, 0);
});

test("PS-08-13 a missing test plan opens the test scope, links only to that shop and clears on role change", async (t) => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const opts = {
    shop: tenant,
    canManagePlan: true,
    ordersEnabled: true,
    stats: { unattributedTests: true },
  };
  const run = fixture([
    head(8, [line(2, { sellingPlan: { sellingPlanId: null } })], {
      test: true,
    }),
  ]);
  const answer = await run({ tests: true }, tenant, { reviewOrderGaps: true });
  answer.coverage.missingPlans.review.push({
    ...answer.coverage.missingPlans.review[0],
    label: "wrong shop",
    adminUrl: "https://admin.shopify.com/store/beta/orders/8",
  });
  const replies = [];
  w.orderAction = async (p) => {
    replies.push(p);
    return answer;
  };
  w.renderOrders(opts);
  const button = w.document.querySelector("#ps-order-gaps button");
  assert.match(button.textContent, /test orders/);
  button.click();
  const list = w.document.getElementById("ps-order-list");
  for (let i = 0; i < 40 && !list.querySelector("a"); i++)
    await new Promise((r) => w.setTimeout(r, 5));
  assert.equal(replies[0].tests, true);
  assert.match(list.textContent, /1 excluded line in 1 order/);
  assert.equal(
    list.querySelector("a").href,
    "https://admin.shopify.com/store/alpha/orders/8",
  );
  assert.doesNotMatch(list.textContent, /wrong shop/);
  w.renderOrders({ ...opts, canManagePlan: false });
  await new Promise((r) => w.setTimeout(r, 5));
  assert.equal(w.document.getElementById("ps-order-gaps").hidden, true);
  assert.equal(list.querySelector("a"), null);
  assert.doesNotMatch(list.textContent, /#8/);
});

function fullPeriods(weeks = [4, 10, 5, 8], clock = now) {
  return Array.from({ length: 28 }, (_, i) => {
    const units = weeks[Math.floor(i / 7)];
    return head(
      i + 1,
      [
        line(1, {
          quantity: units,
          currentQuantity: units,
          unfulfilledQuantity: units,
        }),
      ],
      {
        edited: false,
        createdAt: new Date(clock - (28 - i) * 86400000).toISOString(),
      },
    );
  });
}
function planningFixture(
  orders,
  { clock = now, installed = Date.parse("2026-11-01"), stale = false } = {},
) {
  const calls = [];
  const details = (id) => {
    const order = orders.find((x) => x.id === id);
    return detail([group(order.lineItems.nodes[0].quantity)], [], { id });
  };
  const load = fixture(
    orders,
    null,
    (name, { ids, id }) => {
      calls.push(name);
      if (name === "PreorderBatch") return { nodes: ids.map(details) };
      if (name === "OrderCommitments") return { order: details(id) };
    },
    (d) => {
      seedDemand(d);
      d.run(
        "update installations set installed=? where shop=?",
        installed,
        tenant,
      );
      d.run(
        "update catalog_health set completed=? where shop=?",
        stale ? clock - 310000 : clock,
        tenant,
      );
    },
  );
  const estimate = async (opts = {}) =>
    (await load(opts, tenant, { ...planFeature, clock })).planning;
  return { calls, estimate, load };
}
test("PS-13-24 and PS-13-26 never turn unmatched requests or unconfirmed supply into advice", async () => {
  const { load, estimate } = planningFixture([]);
  const result = await estimate();
  assert.deepEqual(result.lost, { reason: "unmatched_requests" });
  assert.deepEqual(result.restock, { reason: "supply_unverified" });
  assert.deepEqual(result.forecast, { reason: "sparse", observed: 0 });
  assert.equal((await load()).planning, undefined);
  assert.equal(
    (await load({ tests: true }, tenant, planFeature)).planning,
    undefined,
  );
  await assert.rejects(
    load({ matchingCoverage: 1, confirmedInbound: 40 }, tenant, planFeature),
    { name: "ZodError" },
  );
  const healthy = await planningFixture(fullPeriods()).estimate();
  assert.deepEqual(healthy.lost, result.lost);
  assert.deepEqual(healthy.restock, result.restock);
  assert.doesNotMatch(
    JSON.stringify(healthy),
    /alert|email|sealed|shared|gid:|#\d|sku|buyer/i,
  );
});
test("PS-13-25 rolling weekday errors use only past observations, all filtered pages and no extra requests", async () => {
  const { calls, estimate } = planningFixture(fullPeriods());
  const { forecast } = await estimate({ limit: 1 });
  assert.deepEqual(calls, [
    "OrderZone",
    "InsightWindow",
    ...Array(7).fill("PreorderBatch"),
  ]);
  assert.deepEqual(forecast, {
    first: "2027-02-14",
    last: "2027-03-13",
    currency: "USD",
    holdouts: [
      { from: "2027-02-28", to: "2027-03-06", error: 14, baseline: 35 },
      { from: "2027-03-07", to: "2027-03-13", error: 7, baseline: 21 },
    ],
    target: "2027-03-15",
    units: 6,
    inputs: [
      { date: "2027-03-01", units: 5 },
      { date: "2027-03-08", units: 8 },
    ],
  });
  const equal = await planningFixture(fullPeriods([3, 3, 3, 3])).estimate();
  const oneLoss = await planningFixture(fullPeriods([4, 10, 5, 5])).estimate();
  for (const result of [equal, oneLoss]) {
    assert.equal(result.forecast.reason, "baseline");
    assert.equal(result.forecast.units, undefined);
    assert.equal(result.forecast.target, undefined);
    assert.equal(result.forecast.holdouts.length, 2);
  }
  const drift = fullPeriods();
  drift.push(
    head(30, [line()], {
      createdAt: new Date(now - 1000).toISOString(),
      edited: true,
    }),
  );
  assert.deepEqual(
    (await planningFixture(drift).estimate()).forecast,
    forecast,
  );
  const clock = Date.parse("2027-03-16T19:00Z");
  const dst = await planningFixture(fullPeriods(undefined, clock), {
    clock,
  }).estimate();
  assert.equal(dst.forecast.target, "2027-03-17");
  assert.equal(dst.forecast.last, "2027-03-15");
  assert.equal(dst.forecast.units, 6);
});
test("PS-13-25 unavailable on missing days, stale installs, unverified ownership, mixed currencies, edits and coverage failures", async () => {
  const sparse = fullPeriods().slice(1);
  const mixed = fullPeriods();
  mixed[0].presentmentCurrencyCode = "CAD";
  const edited = fullPeriods();
  edited[0].edited = true;
  const unknown = fullPeriods();
  delete unknown[0].edited;
  const retired = fullPeriods();
  retired[2].lineItems.nodes[0].sellingPlan.sellingPlanId = null;
  for (const [expected, orders, opts, config] of [
    ["sparse", sparse],
    ["currency", mixed],
    ["edits", edited],
    ["edits", unknown],
    ["coverage", retired],
    ["coverage", fullPeriods(), { fulfillment: false }],
    ["filters", fullPeriods(), { finance: "PAID" }],
    ["window", fullPeriods(), { from: "2027-03-01" }],
    ["window", fullPeriods(), { to: "2027-03-12" }],
    ["catalog", fullPeriods(), {}, { stale: true }],
    ["installation", fullPeriods(), {}, { installed: null }],
    ["installation", fullPeriods(), {}, { installed: now - 86400000 }],
  ]) {
    const result = await planningFixture(orders, config).estimate(opts);
    assert.equal(result.forecast.reason, expected);
    assert.equal(result.forecast.units, undefined);
    assert.equal(result.forecast.holdouts, undefined);
  }
});
test("PS-13-24/25/26 owner sees evidence, conditions and limitations before relying on the estimate", async () => {
  for (const orders of [fullPeriods(), [], fullPeriods([3, 3, 3, 3])]) {
    const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
    try {
      const payload = await planningFixture(orders).load(
        {},
        tenant,
        planFeature,
      );
      let calls = 0;
      w.orderAction = async () => {
        calls++;
        return payload;
      };
      w.renderOrders({ shop: tenant, ordersEnabled: true });
      w.document.querySelector("#ps-order-view").open = true;
      await new Promise((resolve) => w.setTimeout(resolve, 15));
      const pane = w.document.querySelector("#ps-planning-evidence");
      assert.equal(pane.open, false);
      pane.open = true;
      assert.match(pane.textContent, /Lost demand unavailable/);
      assert.match(pane.textContent, /Restock quantity unavailable/);
      if (!payload.planning.forecast.reason) {
        assert.match(
          pane.textContent,
          /Estimated for 2027-03-15 · 6 gross units/,
        );
        assert.equal(pane.querySelectorAll("tbody tr").length, 2);
        assert.match(pane.textContent, /Assumes comparable offers/);
      } else {
        assert.match(pane.textContent, /Estimate unavailable/);
        assert.doesNotMatch(pane.textContent, /Estimated for/);
      }
      pane.querySelector("a").click();
      assert.equal(w.document.querySelector("#ps-demand-panel").open, true);
      assert.equal(calls, 1);
    } finally {
      w.close();
    }
  }
});
const pricedLine = (
  amount = "18.00",
  discounts = ["1.80"],
  currency = "CAD",
  data = {},
) =>
  line(1, {
    originalTotalSet: moneyBag(amount, currency),
    discountAllocations: discounts.map((x) => ({
      allocatedAmountSet: moneyBag(x, currency),
    })),
    ...data,
  });
test("PS-05-04/05 original subtotals follow checkout currency across pages, reversals and mixed carts", async () => {
  const returned = pricedLine("11.95", ["1.00", "0.19"], "EUR", {
    currentQuantity: 0,
    unfulfilledQuantity: 0,
  });
  const ordinary = pricedLine("55.00", [], "CAD", {
    sellingPlan: null,
    id: gid("LineItem", 2),
  });
  const a = pricedLine();
  const orders = [
    head(1, [a, a, ordinary], {
      test: true,
      edited: false,
      presentmentCurrencyCode: "CAD",
    }),
    head(2, [returned], {
      test: true,
      edited: false,
      presentmentCurrencyCode: "EUR",
      cancelledAt: "2027-03-14T16:00:00Z",
      displayFinancialStatus: "REFUNDED",
    }),
  ];
  const read = fixture(orders, detail([group(3)]), (op, x) =>
    op === "OrderCommitments" && x.id === orders[1].id
      ? { order: { ...detail([]), id: x.id } }
      : undefined,
  );
  const result = await read({ checkout: true, tests: true, limit: 1 });
  assert.equal(result.coverage.complete, true);
  assert.equal(result.rows.length, 1);
  assert.equal(result.currencies.length, 2);
  const cad = result.currencies.find((c) => c.currency === "CAD"),
    eur = result.currencies.find((c) => c.currency === "EUR");
  assert.deepEqual(cad.checkout, {
    original: "18.00",
    discount: "1.80",
    subtotal: "16.20",
  });
  assert.deepEqual(eur.checkout, {
    original: "11.95",
    discount: "1.19",
    subtotal: "10.76",
  });
  assert.equal(result.totals.checkout, undefined);
  assert.deepEqual(result.rows[0].lines[0].checkout, eur.checkout);
  assert.equal((await read({ tests: true })).currencies[0].checkout, undefined);
  await assert.rejects(read({ tests: true, limit: 1, after: result.next }));
});
test("PS-13-14/15 original price summaries suppress edits, missing money, impossible allocations, mixed currencies and gaps", async () => {
  const run = (item, edited = false, opts = {}) =>
    fixture(
      [head(1, [item], { edited, presentmentCurrencyCode: "JPY" })],
      detail([group(3)]),
    )({ checkout: true, ...opts });
  const good = () => pricedLine("1299.00", ["100.00"], "JPY");
  const ok = await run(good());
  assert.equal(ok.currencies[0].checkout.subtotal, "1199");
  for (const r of [
    await run(good(), true),
    await run(line()),
    await run(pricedLine()),
    await run(pricedLine("1", ["2"], "JPY")),
    await run(pricedLine("3", ["0.5"], "JPY")),
    await run(good(), false, { fulfillment: false }),
  ])
    assert.equal(r.currencies[0].checkout, null);
});
test("PS-08-04 exact order ID or owned SKU and variant only, keeping related preorders and binding cursor and CSV", async () => {
  const item = pricedLine("16.00", [], "CAD", {
    sku: "A-S",
    variant: { id: gid("ProductVariant", 453) },
  });
  const second = line(2, { sku: "Related" });
  const ordinary = line(3, { sku: "Other", sellingPlan: null });
  const rows = [
    head(112, [item, ordinary, second]),
    head(113, [item, ordinary, second]),
  ];
  const details = detail([
    group(3),
    group(3, {
      id: gid("FulfillmentOrder", 2),
      lineItems: page([groupLine(2, 3, 2)]),
    }),
  ]);
  const read = fixture(rows, details);
  const id = await read({ searchBy: "id", q: "112" });
  assert.equal(id.rows.length, 1);
  assert.equal(id.rows[0].id, gid("Order", 112));
  assert.equal(
    (await read({ searchBy: "variant", q: "453" })).totals.orders,
    2,
  );
  assert.equal((await read({ searchBy: "sku", q: "Other" })).totals.orders, 0);
  assert.equal((await read({ searchBy: "sku", q: "A-" })).totals.orders, 0);
  const params = { searchBy: "sku", q: "A-S", limit: 1 };
  const match = await read(params, tenant, owner);
  assert.equal(match.totals.orders, 2);
  assert.equal(match.rows[0].lines.length, 2);
  await assert.rejects(
    read({ ...params, searchBy: "number", after: match.next }, tenant, owner),
  );
  await assert.rejects(
    read(
      {
        ...params,
        searchBy: "number",
        exportKind: "orders",
        proof: match.exportProofs.orders,
      },
      tenant,
      owner,
    ),
  );
  await assert.rejects(read({ searchBy: "variant", q: "1 OR 2" }));
});
test("PS-08-04 exact SKU search includes paged preorder lines and drops retired or unrelated plan matches", async () => {
  const ord = head(77, [], {
    lineItems: page([line(6, { sellingPlan: null, sku: "hidden" })], "more"),
  });
  const read = fixture([ord], detail([group(3)]), (k) =>
    k === "MoreOrderItems"
      ? {
          order: {
            updatedAt: ord.updatedAt,
            lineItems: page([line(1, { sku: "sku.456" })]),
          },
        }
      : undefined,
  );
  assert.equal(
    (await read({ searchBy: "sku", q: "sku.456" })).totals.orders,
    1,
  );
  assert.equal((await read({ searchBy: "sku", q: "hidden" })).totals.orders, 0);
});
test("PS-08-04/PS-05-04 trusted order view exposes currency subtotal without export access and validates search", async (t) => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const priced = pricedLine("18.00", ["1.80"], "CAD", { sku: "QA-A" });
  const report = fixture(
    [head(1, [priced], { edited: false, presentmentCurrencyCode: "CAD" })],
    detail([group(3)]),
  );
  const q = (s) => w.document.querySelector(s);
  let read = 0;
  w.orderAction = (opts) => {
    read++;
    return report(opts);
  };
  w.renderOrders({ shop: tenant, ordersEnabled: true });
  q("#ps-order-view").open = true;
  const tick = () => new Promise((r) => w.setTimeout(r, 15));
  await tick();
  assert.equal(
    q("#ps-checkout-amounts tbody").textContent,
    "CAD18.001.8016.20",
  );
  assert.match(
    q("#ps-order-list .line").textContent,
    /CAD 18\.00 before discounts/,
  );
  assert.equal(q('#ps-order-list nav[aria-label="CSV downloads"]'), null);
  const form = q("#ps-order-filters");
  form.elements.searchBy.value = "variant";
  form.elements.q.value = "#1";
  form.requestSubmit();
  await tick();
  assert.equal(read, 1);
  assert.match(q("#ps-orders-status").textContent, /numeric Shopify ID/);
  form.elements.searchBy.value = "sku";
  form.elements.q.value = "QA-A";
  form.requestSubmit();
  await tick();
  assert.equal(
    q("#ps-checkout-amounts tbody").textContent,
    "CAD18.001.8016.20",
  );
  form.elements.q.value = "other";
  form.requestSubmit();
  await tick();
  assert.match(q("#ps-order-list").textContent, /No matching/);
  q("#ps-order-reset").click();
  await tick();
  assert.equal(form.elements.searchBy.value, "number");
  assert.ok(q("#ps-checkout-amounts"));
});

test("Report CSV keeps one temporary local save link if automatic download fails and revokes it on replacement or stale scope", async (t) => {
  const { window: w } = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://admin.example.test/",
  });
  t.after(() => w.close());
  const read = fixture([head(1, [line()])], detail([group(3)]));
  const calls = [],
    blobs = [],
    revoked = [];
  w.orderAction = (filters) => {
    calls.push(filters);
    return read(filters, tenant, owner);
  };
  w.URL.createObjectURL = (blob) => "blob:report-" + blobs.push(blob);
  w.URL.revokeObjectURL = (href) => revoked.push(href);
  w.HTMLAnchorElement.prototype.click = () => {
    throw new w.DOMException("blocked", "NotAllowedError");
  };
  w.renderOrders({ shop: tenant, ordersEnabled: true });
  const panel = w.document.querySelector("#ps-order-view");
  panel.open = true;
  await new Promise((done) => w.setTimeout(done, 18));
  const nav = panel.querySelector("nav[aria-label='CSV downloads']");
  const box = nav.closest("details");
  box.open = true;
  const buttons = nav.querySelectorAll("button");
  const link = () => box.querySelector("a[download]");
  await buttons[0].onclick();
  const old = link();
  assert.ok(old);
  assert.equal(old.textContent, "Save CSV");
  assert.equal(old.getAttribute("href"), "blob:report-1");
  assert.match(old.download, /^prestockit-orders-live-/);
  assert.match(box.querySelector("[role=status]").textContent, /Save CSV/);
  assert.equal(old.hidden, false);
  assert.equal(old.tabIndex, 0);
  assert.equal(blobs[0].type, "text/csv;charset=utf-8");
  assert.equal(calls.length, 2);
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.doesNotMatch(box.innerHTML, /data:text|https?:|gid:|prestockit-.*@/);
  await buttons[1].onclick();
  assert.deepEqual(revoked, ["blob:report-1"]);
  assert.ok(!old.isConnected && !old.hasAttribute("href"));
  assert.match(link().download, /^prestockit-supplier-live-/);
  assert.equal(box.querySelectorAll("a[download]").length, 1);
  const input = panel.querySelector("input[type=search]");
  input.value = "changed";
  const stale = link();
  const click = new w.MouseEvent("click", { bubbles: true, cancelable: true });
  stale.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.deepEqual(revoked, ["blob:report-1", "blob:report-2"]);
  assert.equal(link(), null);
  input.value = "";
  await buttons[2].onclick();
  assert.match(link().download, /^prestockit-analytics-live-/);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.equal(link(), null);
  await buttons[0].onclick();
  w.renderOrders({ ordersEnabled: false });
  assert.equal(link(), null);
  assert.deepEqual(revoked, [
    "blob:report-1",
    "blob:report-2",
    "blob:report-3",
    "blob:report-4",
  ]);
});
