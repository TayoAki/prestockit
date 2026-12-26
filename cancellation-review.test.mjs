import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport } from "./reports.js";
const shop = "qa.myshopify.com",
  now = Date.parse("2027-01-09T17:00Z");
const gid = (kind, n) => "gid://shopify/" + kind + "/" + n;
const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const show = (id, current = 2) => ({
  id: gid("LineItem", id),
  name: "Same item",
  quantity: 2,
  currentQuantity: current,
  unfulfilledQuantity: current,
  variant: { id: gid("ProductVariant", 42) },
  sellingPlan: {
    name: "Preorder · ships 2027-02-01",
    sellingPlanId: gid("SellingPlan", 11),
  },
});
async function result({
  items = [show(1), show(2)],
  finance = "PAID",
  cancelledAt = null,
  refunds = [],
  id = 20,
  omit = false,
} = {}) {
  const d = database(":memory:");
  d.run("insert into stores(shop) values(?)", shop);
  d.run("insert into plans values(?,?)", shop, "11");
  const updatedAt = "2027-01-09T12:00Z";
  const order = {
    id: gid("Order", id),
    name: "#1005",
    test: false,
    presentmentCurrencyCode: "USD",
    displayFinancialStatus: finance,
    cancelledAt,
    createdAt: "2027-01-08T00:00Z",
    updatedAt,
    lineItems: page([
      ...items,
      { ...show(7), name: "PRIVATE Ordinary", sellingPlan: null },
      {
        ...show(8),
        name: "PRIVATE Other app",
        sellingPlan: { sellingPlanId: gid("SellingPlan", 66) },
      },
    ]),
  };
  const detail = {
    id: order.id,
    updatedAt,
    fulfillments: [],
    fulfillmentsCount: { count: 0, precision: "EXACT" },
    fulfillmentOrders: page(
      items
        .filter((l) => l.currentQuantity)
        .map((l, i) => ({
          id: gid("FulfillmentOrder", i + 1),
          status: "SCHEDULED",
          fulfillAt: "2027-02-01T00:00Z",
          lineItems: page([
            {
              id: gid("FulfillmentOrderLineItem", i + 1),
              lineItem: { id: l.id },
              remainingQuantity: l.currentQuantity,
            },
          ]),
        })),
    ),
  };
  const reader = async (doc) => {
    const name = doc.match(/query (\w+)/)?.[1];
    if (name === "RefundHistory" && !omit)
      return { order: { updatedAt, refunds } };
    if (name === "OrderZone") return { shop: { ianaTimezone: "UTC" } };
    if (name === "OrderWindow") return { orders: page([order]) };
    if (name === "OrderCommitments") return { order: detail };
    throw Error("No other reads or writes");
  };
  return orderReport(d, shop, reader, { now, actor: "7" });
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
async function ui(t, response) {
  const dom = new JSDOM(readFileSync("reports-admin.html", "utf8"), {
    runScripts: "dangerously",
    url: "https://example.test",
  });
  const w = dom.window;
  t.after(() => w.close());
  const doc = w.document,
    q = (s) => doc.querySelector(s),
    all = (s) => [...doc.querySelectorAll(s)];
  const calls = [];
  w.orderAction = async (filters) => {
    calls.push(filters);
    return response(calls.length);
  };
  w.renderOrders({ shop, ordersEnabled: true });
  q("#ps-order-view").open = true;
  await tick();
  return { w, doc, q, all, calls };
}
test("PS-09-02/03/05/07 no request inference from quantities, whole-order cancellation or payment", async (t) => {
  const first = await result();
  const { q, calls } = await ui(t, () => first);
  const panel = q(".line .ps-cancel");
  assert.ok(panel);
  assert.match(panel.textContent, /Request decision unavailable/);
  assert.match(panel.textContent, /Check in Shopify/);
  assert.match(panel.textContent, /No whole-order cancellation recorded/);
  assert.match(panel.textContent, /Order payment · paid/i);
  assert.match(panel.textContent, /only the requested/i);
  assert.doesNotMatch(
    panel.textContent,
    /request (approved|pending|declined)|refund issued/i,
  );
  assert.doesNotMatch(q("#ps-order-list").innerHTML, /PRIVATE|gid:\/\/shopify/);
  const link = panel.querySelector("a");
  assert.equal(link.href, "https://admin.shopify.com/store/qa/orders/20");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  assert.equal(calls.length, 1);
});
test("PS-09-03/04/05 exact order and line IDs survive reordering, partial quantity changes and unrelated refunds", async (t) => {
  const first = await result();
  assert.equal(first.coverage.complete, true);
  const refundedLine = (id) => ({
    lineItem: { id: gid("LineItem", id) },
    quantity: 1,
    subtotalSet: { presentmentMoney: { amount: "2.00", currencyCode: "USD" } },
  });
  const second = await result({
    items: [show(2), show(1, 1)],
    finance: "PARTIALLY_REFUNDED",
    refunds: [
      {
        id: gid("Refund", 1),
        createdAt: "2027-01-09T11:00Z",
        refundLineItems: page([refundedLine(1), refundedLine(7)]),
      },
    ],
  });
  const { q, all, doc, calls, w } = await ui(t, (n) =>
    n === 1 ? first : second,
  );
  const button = q(".ps-cancel button");
  button.click();
  button.click();
  await tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  const [other, target] = all(".line .ps-cancel");
  assert.equal(target.open, true);
  assert.equal(other.open, false);
  assert.equal(q("details.order").open, true);
  assert.equal(doc.activeElement, target.querySelector("summary"));
  assert.match(target.textContent, /Current quantity changed from 2 to 1/);
  assert.match(target.textContent, /1 other preorder line unchanged/);
  assert.match(target.textContent, /ordinary items in Shopify/i);
  assert.match(target.textContent, /Order payment · partially refunded/i);
  assert.match(target.textContent, /1 unit in Shopify refund records/);
  assert.match(target.textContent, /settlement/i);
  assert.doesNotMatch(other.textContent, /1 unit in Shopify refund records/);
  assert.match(target.textContent, /Request decision unavailable/);
  assert.doesNotMatch(q("#ps-orders").innerHTML, /PRIVATE|gid:\/\/shopify/);
  assert.equal(w.sessionStorage.length + w.localStorage.length, 0);
});
test("PS-09-07 exact match lost or refunded quantity unavailable never asserts approval or preservation", async (t) => {
  const first = await result();
  const second = await result({
    items: [show(2, 1), show(3)],
    finance: "PARTIALLY_REFUNDED",
    omit: true,
  });
  const third = await result({
    items: [show(3), show(2, 1)],
    finance: "REFUNDED",
    cancelledAt: "2027-01-09T14:30Z",
    omit: true,
  });
  const { q, doc } = await ui(t, (n) => [first, second, third][n - 1]);
  q(".ps-cancel button").click();
  await tick();
  assert.equal(q(".ps-cancel[open]"), null);
  assert.match(
    q("#ps-orders-status").textContent,
    /could not match the same preorder line/i,
  );
  assert.equal(doc.activeElement, q("#ps-orders-status"));
  q(".ps-cancel button").click();
  await tick();
  const text = q(".ps-cancel[open]").textContent;
  assert.match(text, /Whole order cancelled · 2027-01-09 UTC/);
  assert.match(text, /Line refund details unavailable/);
  assert.doesNotMatch(
    text,
    /preorder line unchanged|request approved|settled/i,
  );
});
test("PS-09-04/07 a different order with the same label, invalid destination and stale responses never inherit review state", async (t) => {
  const first = await result();
  first.rows[0].adminUrl = "https://admin.shopify.com/store/foreign/orders/20";
  const later = await result({ id: 21 });
  const { w, q, calls } = await ui(t, (n) => (n === 1 ? first : later));
  assert.equal(q(".order a"), null);
  assert.match(q(".ps-cancel").textContent, /Open Orders in Shopify/);
  q(".ps-cancel button").click();
  await tick();
  assert.equal(q(".ps-cancel[open]"), null);
  assert.equal(calls.length, 2);
  let resolve;
  w.orderAction = () =>
    new Promise((r) => {
      resolve = r;
    });
  const stale = q(".ps-cancel button");
  stale.click();
  w.renderOrders({ ordersEnabled: false });
  resolve(later);
  await tick();
  assert.equal(q("#ps-orders").hidden, true);
  assert.equal(q("#ps-order-list").textContent, "");
  assert.equal(q("#ps-orders-status").textContent, "");
  w.orderAction = () => assert.fail("stale request");
  stale.click();
});
test("PS-09-07 denied refresh drops prior evidence and tab focus returns to status", async (t) => {
  const first = await result();
  const { w, q, doc } = await ui(t, () => first);
  w.orderAction = async () => {
    throw Error("private account details");
  };
  q(".ps-cancel button").click();
  await tick();
  assert.equal(q("#ps-order-list").textContent, "");
  assert.match(q("#ps-orders-status").textContent, /Check access/);
  assert.doesNotMatch(doc.body.textContent, /private account details/);
  assert.equal(doc.activeElement, q("#ps-orders-status"));
});
test("PS-09-01/02/03/04/05/06 + PS-15-06 setup describes self-service cancellation, with no request, decline or contact route", () => {
  const doc = new JSDOM(readFileSync("admin.html", "utf8")).window.document;
  const guide = doc.querySelector("#buyerHelp");
  for (const pattern of [
    /confirmation email/i,
    /delay email/i,
    /order status page/i,
    /original payment method/i,
    /mixed order/i,
    /until any preorder unit on that line is fulfilled/i,
    /never has to contact you/i,
    /told after each cancellation/i,
  ])
    assert.match(guide.textContent, pattern);
  // Requirement 5.4.8: no merchant step, no Shopify request, no contact
  // fallback anywhere in the setup text.
  assert.doesNotMatch(
    guide.textContent,
    /Store default|Customer request|Decline request|refund later|order number|contact page|Cancel items/i,
  );
  assert.equal(guide.querySelectorAll("a").length, 0);
});
test("PS-09-02/05/07 unpaid finance and unsupported pending or declined assertions cannot supply a request decision", async (t) => {
  const first = await result({ finance: "PENDING" });
  first.rows[0].requestDecision = "declined";
  first.rows[0].lines[0].requestState = "pending";
  const { q } = await ui(t, () => first);
  const text = q(".ps-cancel").textContent;
  assert.match(text, /Order payment · pending/);
  assert.match(text, /Request decision unavailable/);
  assert.doesNotMatch(text, /request pending|declined|refund issued/i);
});
