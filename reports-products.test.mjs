import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";

const shop = "demo.myshopify.com",
  prior = "2027-03-08T04:59:59.999Z",
  last = "2027-03-08T05:00:00Z";
function page(nodes, endCursor = null) {
  return { nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } };
}
function line(
  id,
  variant,
  quantity = 1,
  total = "10.50",
  discount = "0.10",
  currencyCode = "USD",
) {
  const amount = (amount) => ({ presentmentMoney: { amount, currencyCode } });
  return {
    id: "gid://shopify/LineItem/" + id,
    name: "private order line",
    sku: "PRIVATE",
    variant: variant ? { id: "gid://shopify/ProductVariant/" + variant } : null,
    quantity,
    originalTotalSet: amount(total),
    discountAllocations: [{ allocatedAmountSet: amount(discount) }],
    sellingPlan: {
      name: "Preorder",
      sellingPlanId: "gid://shopify/SellingPlan/17",
    },
  };
}
function order(id, createdAt, items, patch = {}) {
  return {
    id: "gid://shopify/Order/" + id,
    name: "#PRIVATE" + id,
    createdAt,
    updatedAt: createdAt,
    test: false,
    cancelledAt: null,
    displayFinancialStatus: "PAID",
    presentmentCurrencyCode: "USD",
    edited: false,
    lineItems: page(items),
    ...patch,
  };
}
function setup(
  orders,
  { installed = "2026-01-01T00:00Z", count = 4, interrupted = false } = {},
) {
  const d = database(":memory:"),
    calls = [];
  for (const store of [shop, "other.myshopify.com"]) {
    d.run("insert into stores(shop) values(?)", store);
    d.run("insert into plans values(?,?)", store, store === shop ? "17" : "22");
    d.run(
      "update installations set installed=? where shop=?",
      Date.parse(installed),
      store,
    );
    for (let i = 1; i <= count; i++) {
      const id = store === shop ? (i === 2 ? 101 : 100 + i) : 900 + i;
      d.run(
        "insert into items(shop,id,product_gid) values(?,?,?)",
        store,
        String(i),
        "gid://shopify/Product/" + id,
      );
      d.run(
        "insert into catalog_meta(shop,id,template,handle) values(?,?,'product',?)",
        store,
        String(i),
        store === shop ? "item-" + id : "private",
      );
    }
  }
  const read = (patch = {}) =>
    orderReport(
      d,
      shop,
      async (q, v) => {
        calls.push([q, v]);
        if (q === reportQueries.zone)
          return { shop: { ianaTimezone: "America/New_York" } };
        if (q === reportQueries.checkoutWindow && !v.after)
          return { orders: page(orders, interrupted ? "retry" : null) };
        throw Error("Unavailable order page");
      },
      {
        actor: "2",
        view: "periods",
        period: "week",
        now: Date.parse("2027-03-15T15:00Z"),
        ...patch,
      },
    );
  return { read, calls };
}
test("PS-13 product trends use the same shop calendar and separate stores, plans, test scope and sibling lines", async () => {
  const sibling = line(1, 1, 2),
    other = line(77, 3, 18);
  other.sellingPlan.sellingPlanId = "gid://shopify/SellingPlan/22";
  const { read, calls } = setup([
    order(1, prior, [line(3, 1), line(4, 4)]),
    order(2, last, [sibling, sibling, line(2, 2), line(3, 3), other]),
    order(3, "2027-03-15T03:59Z", [line(5, 2, 2)], { cancelledAt: last }),
    order(4, last, [line(6, 3, 8)], { test: true }),
    order(5, "2027-03-15T04:00Z", [line(7, 1, 20)]),
  ]);
  const r = await read(),
    p = r.products;
  assert.equal(calls.length, 2);
  assert.equal(p.comparable, true);
  assert.deepEqual(
    p.rows.map((x) => [x.id, x.current.units, x.previous.units]),
    [
      ["101", 5, 1],
      ["103", 1, 0],
      ["104", 0, 1],
    ],
  );
  assert.deepEqual(p.rows[0].current, {
    orders: 2,
    units: 5,
    paid: 1,
    cancelled: 1,
  });
  assert.deepEqual(p.rows[0].subtotals, [
    { currency: "USD", current: "31.20", previous: "10.40", change: "+20.80" },
  ]);
  assert.deepEqual(p.rows[2].subtotals, [
    { currency: "USD", current: "0.00", previous: "10.40", change: "-10.40" },
  ]);
  assert.equal(r.current.totals.orders, 2);
  assert.doesNotMatch(
    JSON.stringify(p),
    /PRIVATE|private|gid:|myshopify|buyer/,
  );
  const qa = await read({ tests: true });
  assert.deepEqual(
    qa.products.rows.map((x) => [x.id, x.current.units]),
    [["103", 8]],
  );
});
test("PS-13 calendar month product subtotals retain exact separate presentment amounts and suppress only unverifiable deltas", async () => {
  const jan = "2027-01-03T05:00Z",
    feb = "2027-02-02T05:00Z";
  const { read } = setup([
    order(1, jan, [line(1, 1, 1, "9007199254740995.45", "1.01")]),
    order(2, feb, [line(2, 1, 2, "9007199254740996.47", "2.04")]),
    order(3, feb, [line(3, 1, 1, "210", "10", "JPY")], {
      presentmentCurrencyCode: "JPY",
    }),
    order(4, jan, [line(4, 2, 1, "5.505", "0.015", "KWD")], {
      presentmentCurrencyCode: "KWD",
    }),
    order(5, feb, [line(5, 2, 1, "7", "0", "CAD")], {
      presentmentCurrencyCode: "CAD",
      edited: true,
    }),
  ]);
  const p = (
    await read({ period: "month", now: Date.parse("2027-03-01T12:00Z") })
  ).products;
  assert.equal(p.rows.length, 1);
  assert.deepEqual(p.rows[0].subtotals, [
    { currency: "CAD", current: null, previous: "0", change: null },
    { currency: "JPY", current: "200", previous: "0", change: "+200" },
    { currency: "KWD", current: "0.000", previous: "5.490", change: "-5.490" },
    {
      currency: "USD",
      current: "9007199254740994.43",
      previous: "9007199254740994.44",
      change: "-0.01",
    },
  ]);
});
test("PS-13 deleted variants, unknown products, truncated history or interrupted pages never imply product zeros", async () => {
  const known = order(1, "2027-03-12T05:00Z", [line(1, 1)]);
  const invalid = order(2, last, [line(2, null), line(3, 100)]);
  const previous = order(3, prior, [line(4, 4)]);
  for (const { read } of [
    setup([known, invalid, previous]),
    setup([known, previous], { installed: "2027-03-09T12:00Z" }),
    setup([known, previous], { interrupted: true }),
  ]) {
    const p = (await read()).products;
    assert.equal(p.complete, false);
    assert.equal(p.comparable, false);
    assert.equal(p.rows.length, 1);
    assert.equal(p.rows[0].previous, null);
    assert.equal(p.rows[0].subtotals[0].current, null);
    assert.equal(p.rows[0].subtotals[0].change, null);
  }
  const r = await setup([
    known,
    { ...invalid, createdAt: prior },
    previous,
  ]).read();
  assert.ok(r.previous);
  assert.equal(r.products.complete, true);
  assert.equal(r.products.previousUnmatched, 2);
  assert.equal(r.products.comparable, false);
  assert.equal(r.products.rows.length, 1);
  assert.equal(r.products.rows[0].previous, null);
  assert.equal(r.products.rows[0].subtotals[0].current, "10.40");
  assert.equal(r.products.rows[0].subtotals[0].change, null);
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
async function mount(t, report) {
  const w = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://app.example.test/",
  }).window;
  t.after(() => w.close());
  let calls = 0;
  w.orderAction = async () => {
    calls++;
    return report;
  };
  w.renderOrders({ ordersEnabled: true, shop });
  const q = (sel) => w.document.querySelector(sel);
  q("#ps-period-report").open = true;
  await new Promise((r) => w.setTimeout(r, 10));
  await q("#ps-period-filters").onsubmit({ preventDefault() {} });
  const box = q("#ps-period-products");
  assert.ok(box);
  const input = (selector, value) => {
    const el = box.querySelector(selector);
    el.value = value;
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  return { box, w, input, calls: () => calls, q };
}
test("PS-13 local handle, ID and unit filters paginate verified products without exporting or loading orders again", async (t) => {
  const { read } = setup(
    [
      order(
        1,
        last,
        Array.from({ length: 13 }, (_, i) => line(i + 1, i + 1)),
      ),
      order(2, prior, [line(1, 4, 5), line(2, 5)]),
    ],
    { count: 13 },
  );
  const r = await read();
  r.products.rows[0].handle = "<img src=x>";
  const { box, w, input, calls, q } = await mount(t, r);
  assert.equal(box.querySelector("img,td:not([data-label])"), null);
  assert.equal(box.querySelectorAll("details").length, 10);
  assert.equal(
    box.querySelector("a").href,
    "https://admin.shopify.com/store/demo/products/101",
  );
  box.querySelector("nav button:last-child").click();
  assert.equal(box.querySelectorAll("details").length, 2);
  assert.equal(w.document.activeElement.tagName, "SUMMARY");
  input("select", "down");
  assert.equal(box.querySelectorAll("details").length, 1);
  assert.match(box.querySelector("summary").textContent, /item-104.*-4/);
  input("select", "flat");
  assert.match(box.querySelector("summary").textContent, /item-105/);
  input("select", "up");
  input("input", "ITEM-106");
  assert.match(box.textContent, /item-106/);
  input("input", "#107");
  assert.match(box.textContent, /item-107/);
  input("input", "unknown");
  assert.match(box.textContent, /No matching/);
  assert.equal(calls(), 1);
  assert.equal(w.localStorage.length, 0);
  w.renderOrders({ shop, ordersEnabled: false });
  assert.equal(q("#ps-period-products"), null);
});
test("PS-13 partial product coverage displays only observed values and clearly withholds trends", async (t) => {
  const { read } = setup([order(1, last, [line(1, 1), line(2, null)])]);
  const { box } = await mount(t, await read());
  assert.match(box.textContent, /Partial product coverage/);
  assert.match(box.textContent, /1 this period/);
  assert.doesNotMatch(
    box.querySelector("table").textContent,
    /Change|Previous|USD/,
  );
  assert.equal(box.querySelector("select"), null);
});
