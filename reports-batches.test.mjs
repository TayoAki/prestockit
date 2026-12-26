import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";

const shop = "batches.myshopify.com",
  other = "other.myshopify.com",
  now = Date.parse("2027-03-15T15:00Z"),
  later = "2027-03-26T01:00:00Z",
  scheduled = "2027-03-24T01:00Z";
const gid = (kind, id) => "gid://shopify/" + kind + "/" + id;
const page = (nodes, endCursor = null) => ({
  nodes,
  pageInfo: { hasNextPage: !!endCursor, endCursor },
});
const order = (
  n,
  {
    variant = 1,
    qty = 3,
    finance = "PAID",
    plan = 11,
    title = "Blue preorder",
    test = false,
    cancelled = false,
  } = {},
) => ({
  id: gid("Order", n),
  name: "#QA" + n,
  test,
  displayFinancialStatus: finance,
  createdAt: "2027-03-13T12:00Z",
  updatedAt: "2027-03-13T12:30Z",
  presentmentCurrencyCode: "USD",
  cancelledAt: cancelled ? "2027-03-14T12:00Z" : null,
  lineItems: page([
    {
      id: gid("LineItem", n),
      name: title,
      sku: "hidden SKU",
      vendor: "hidden vendor",
      variant: variant ? { id: gid("ProductVariant", variant) } : null,
      quantity: qty,
      currentQuantity: qty,
      unfulfilledQuantity: qty,
      sellingPlan: {
        sellingPlanId: gid("SellingPlan", plan),
        name: "Preorder · ships 2027-03-20",
      },
    },
  ]),
});
function detail(o, parts = [[3, scheduled]], sent = 0) {
  const line = o.lineItems.nodes[0];
  line.unfulfilledQuantity = line.currentQuantity - sent;
  return {
    id: o.id,
    updatedAt: o.updatedAt,
    fulfillmentsCount: { precision: "EXACT", count: sent ? 1 : 0 },
    fulfillments: sent
      ? [
          {
            id: gid("Fulfillment", 1),
            status: "SUCCESS",
            createdAt: "2027-03-14T10:00Z",
            fulfillmentLineItems: page([
              { id: "shipment", lineItem: { id: line.id }, quantity: sent },
            ]),
          },
        ]
      : [],
    fulfillmentOrders: page(
      parts.map(([remainingQuantity, fulfillAt, status = "SCHEDULED"], i) => ({
        id: gid("FulfillmentOrder", i + 1),
        status,
        fulfillAt,
        lineItems: page([
          { id: "row" + i, remainingQuantity, lineItem: { id: line.id } },
        ]),
      })),
    ),
  };
}
function setup(
  orders,
  schedules = orders.map((o) => detail(o)),
  interruption = false,
) {
  const d = database(":memory:"),
    requests = [];
  for (const [tenant, plan] of [
    [shop, 11],
    [other, 22],
  ]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run("insert into plans values(?,?)", tenant, String(plan));
  }
  const match = (id) => schedules.find((d) => d.id === id);
  const g = async (q, x) => {
    requests.push([q, x]);
    if (q === reportQueries.zone)
      return { shop: { ianaTimezone: "America/New_York" } };
    if (q === reportQueries.window) {
      if (x.after && interruption) throw Error("Interrupted");
      return {
        orders: x.after
          ? page(orders.slice(15))
          : page(
              orders.slice(0, 15),
              orders.length > 15 || interruption ? "more" : null,
            ),
      };
    }
    if (q === reportQueries.batch) return { nodes: x.ids.map(match) };
    if (q === reportQueries.commitments) return { order: match(x.id) };
    throw Error("Unexpected read");
  };
  return {
    requests,
    read: (filters = {}, owner = false, tenant = shop) =>
      orderReport(
        d,
        tenant,
        g,
        {
          view: "batches",
          actor: "7",
          fulfillment: true,
          tests: false,
          now,
          ...filters,
        },
        { exportReports: owner, demandPlanner: true },
      ),
  };
}
test("PS-08-03/07/09/12 batches combine split scheduled quantities by actual UTC release and variant across all order pages", async () => {
  const orders = Array.from({ length: 27 }, (_, i) => order(i + 1));
  orders.push(
    order(28, { variant: 2 }),
    order(29, { cancelled: true }),
    order(30, { plan: 22 }),
  );
  const details = orders.map((o) => detail(o));
  details[0] = detail(
    orders[0],
    [
      [1, scheduled],
      [1, later],
    ],
    1,
  );
  details[1] = detail(orders[1], [
    [1, scheduled],
    [2, scheduled],
  ]);
  details[2] = detail(orders[2], [[0, scheduled, "CLOSED"]], 3);
  orders[1].lineItems.nodes.push({
    ...orders[1].lineItems.nodes[0],
    id: "normal",
    sellingPlan: null,
  });
  const { read, requests } = setup(orders, details);
  const r = await read();
  assert.deepEqual(r.totals, { scheduled: 80, due: 80, unknown: 0, review: 0 });
  assert.deepEqual(
    r.groups.map((g) => [g.release, g.variant, g.units, g.orders.length]),
    [
      ["2027-03-24", "1", 76, 26],
      ["2027-03-24", "2", 3, 1],
      ["2027-03-26", "1", 1, 1],
    ],
  );
  const entry = r.groups[0].orders.find((o) => o.label === "#QA2");
  assert.equal(entry.units, 3);
  assert.equal(
    entry.adminUrl,
    "https://admin.shopify.com/store/batches/orders/2",
  );
  assert.equal(r.proof, undefined);
  assert.equal(r.coverage.complete, true);
  assert.doesNotMatch(
    JSON.stringify(r),
    /hidden|QA29|QA30|LineItem|payments|supplier/,
  );
  assert.ok(requests.every(([doc]) => doc.startsWith("query ")));
  assert.equal(requests.filter(([q]) => q === reportQueries.window).length, 2);
});
test("PS-08-07/09/12 batches separate holds, missing dates, open units, unknown quantities, missing variants and payment exceptions", async () => {
  const orders = [
    order(1),
    order(2),
    order(3),
    order(4, { variant: null }),
    order(5, { finance: "PENDING" }),
    order(6),
    order(7),
  ];
  const details = orders.map((o) => detail(o));
  details[0] = detail(orders[0], [
    [1, scheduled],
    [1, later, "ON_HOLD"],
    [1, null],
  ]);
  details[1] = detail(orders[1], [[3, scheduled, "OPEN"]]);
  details[2] = detail(orders[2], [[1, scheduled]]);
  details[5].fulfillmentsCount.precision = "AT_LEAST";
  details[6] = detail(orders[6], [[3, scheduled, "IN_PROGRESS"]]);
  const r = await setup(orders, details).read({}, true);
  assert.deepEqual(r.totals, { scheduled: 1, due: 18, unknown: 1, review: 17 });
  assert.equal(r.groups.length, 1);
  assert.deepEqual(r.exceptions.map((x) => x.reason).sort(), [
    "date",
    "history",
    "hold",
    "in_progress",
    "open",
    "payment",
    "quantity",
    "variant",
  ]);
  assert.equal(r.exceptions.find((x) => x.reason === "quantity").units, null);
  assert.equal(r.coverage.complete, false);
  assert.equal(r.proof, undefined);
});
test("PS-08-16/20 batches enforce actor, fulfillment access, shop, date and test boundaries before returning data", async () => {
  const { read, requests } = setup([
    order(1),
    order(2, { test: true }),
    order(3, { plan: 22 }),
  ]);
  for (const invalid of [
    { actor: "" },
    { fulfillment: false },
    { fulfillment: undefined },
    { exportKind: "orders" },
    { after: "forged" },
    { q: "12" },
  ])
    await assert.rejects(read(invalid), { name: "ZodError" });
  assert.equal(requests.length, 0);
  await assert.rejects(read({ from: "2027-01-01" }), { name: "ZodError" });
  assert.equal((await read({ tests: true })).groups[0].orders[0].label, "#QA2");
  assert.equal(
    (await read({}, false, other)).groups[0].orders[0].label,
    "#QA3",
  );
  assert.equal((await read({ from: "2027-03-14" })).groups.length, 0);
  const partial = await setup([order(1)], undefined, true).read({}, true);
  assert.equal(partial.coverage.complete, false);
  assert.equal(partial.proof, undefined);
  assert.match(partial.coverage.reason, /incomplete_pages/);
});
test("PS-08-20 batch CSV rechecks owner permission, period, evidence and actor, omits orders, and neutralizes spreadsheet formulas", async () => {
  const o = order(1, { title: " =1+1" }),
    d = detail(o);
  const { read } = setup([o], [d]);
  const { proof } = await read({}, true);
  assert.ok(proof);
  const file = await read({ proof }, true);
  assert.match(file.file, /^prestockit-batches-live-/);
  assert.match(file.csv, /2027-03-24/);
  assert.match(file.csv, /' =1\+1/);
  assert.doesNotMatch(file.csv, /QA1|gid:|https:|hidden/);
  await assert.rejects(read({ proof }), { name: "ZodError" });
  for (const patch of [
    { tests: true },
    { actor: "8" },
    { now: now + 300001 },
    { from: "2027-03-12" },
    { proof: proof.slice(0, 18) + "x".repeat(39) },
  ])
    await assert.rejects(read({ proof, ...patch }, true), { name: "ZodError" });
  d.fulfillmentOrders.nodes[0].fulfillAt = later;
  await assert.rejects(read({ proof }, true), { name: "ZodError" });
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
function dashboard(t) {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const el = (id) => w.document.getElementById("ps-batch-" + id);
  const panel = el("report"),
    form = el("filters"),
    results = el("results"),
    status = el("status");
  const tick = () => new Promise((r) => w.setTimeout(r, 12));
  const run = async () => {
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await tick();
  };
  w.renderOrders({ ordersEnabled: true, shop });
  panel.open = true;
  return { w, panel, form, results, status, tick, run };
}
test("PS-08-03/07/09/16 worksheet shows only safe admin links, exceptions and live/test labels with no automatic reads", async (t) => {
  const { w, form, results, status, run, tick } = dashboard(t);
  const { read, requests } = setup([
    order(1, { title: '<img src="test">' }),
    order(2, { finance: "PENDING" }),
    order(3, { test: true }),
  ]);
  w.orderAction = read;
  await tick();
  assert.equal(requests.length, 0);
  await run();
  assert.match(status.textContent, /Live orders/);
  assert.match(results.textContent, /2027-03-24/);
  assert.match(results.textContent, /payment/i);
  assert.equal(results.querySelector("img"), null);
  assert.equal(results.querySelector("td:not([data-label])"), null);
  assert.equal(
    results.querySelector("a").href,
    "https://admin.shopify.com/store/batches/orders/1",
  );
  assert.equal(results.querySelector("button"), null);
  form.elements.scope.value = "qa";
  form.dispatchEvent(new w.Event("input"));
  assert.equal(results.textContent, "");
  await run();
  assert.match(status.textContent, /Test orders only/);
  assert.match(results.textContent, /#QA3/);
  assert.doesNotMatch(results.textContent, /#QA1/);
  w.orderAction = async (args) => {
    const data = await read(args);
    data.groups[0].orders[0].adminUrl =
      "https://admin.shopify.com/store/other/orders/3";
    return data;
  };
  await run();
  assert.equal(results.querySelector("a"), null);
  w.renderOrders({ ordersEnabled: false });
  assert.equal(results.textContent, "");
  assert.equal(form.elements.scope.value, "live");
});
test("PS-08-20 worksheet discards stale download on close and suppresses false zero during interrupted scans", async (t) => {
  const { w, panel, results, status, run, tick } = dashboard(t);
  const { read } = setup([order(1)]);
  let resolve,
    downloads = 0;
  w.orderAction = (args) =>
    args.proof ? new Promise((done) => (resolve = done)) : read(args, true);
  w.URL.createObjectURL = () => {
    downloads++;
    return "blob:example";
  };
  await run();
  results.querySelector("button").click();
  panel.open = false;
  await tick();
  resolve({ csv: "safe", file: "prestockit-batches-live.csv" });
  await tick();
  assert.equal(downloads, 0);
  assert.equal(results.textContent, "");
  panel.open = true;
  w.orderAction = setup([], [], true).read;
  await run();
  assert.match(results.textContent, /Partial/);
  assert.doesNotMatch(results.textContent, /No outstanding/);
  w.orderAction = async () => {
    throw Error("private");
  };
  await run();
  assert.match(status.textContent, /access/i);
  assert.doesNotMatch(status.textContent, /private/);
});
