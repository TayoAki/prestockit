// The "fully sold out" checks in shop.js and campaigns.js are relaxed only
// for a variant the merchant declared as presold from stock, and only while
// FEATURE_QUANTITY_CAPS=1. With the flag off nothing changes, even if rule
// rows from an earlier run are still in the database.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "./fake-shopify.mjs";
import {
  create,
  family,
  fromStock,
  inspectProduct,
  planContents,
  protect,
  publish,
  registerStockSources,
  stockSourceIds,
  sync,
  updateOffer,
  updateShipDate,
} from "../../shop.js";
import {
  checkOffer,
  finishOffer,
  publicPlans,
  saveDraft,
} from "../../campaigns.js";

const date = "2099-03-14";
const product = "gid://shopify/Product/8";
// Variant 21 holds stock and denies overselling. Variant 22 is sold out and
// continues selling, as today's preorders require.
async function seed(d, { planOnly = true, stock = 5, policy21 = "DENY" } = {}) {
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: ["21", "22"].map((id) => ({
        id: "gid://shopify/ProductVariant/" + id,
        displayName: "Tee " + id,
        sku: "size-" + id,
        price: "15.00",
        inventoryItem: { tracked: true },
        inventoryPolicy:
          id === "21" ? policy21 : planOnly ? "CONTINUE" : "DENY",
        sellableOnlineQuantity: id === "21" ? stock : 0,
        sellingPlanGroups: { nodes: [] },
        product: {
          id: product,
          handle: "tee",
          variantsCount: { count: 2 },
          requiresSellingPlan: planOnly,
          onlineStoreUrl: "https://" + shop + "/products/tee",
        },
      })),
    },
  }));
  if (planOnly)
    d.run(
      "INSERT OR IGNORE INTO protections SELECT shop,id FROM items WHERE shop=?",
      shop,
    );
}
const item = (d, id) =>
  d.one("select * from items where shop=? and id=?", shop, id);
function declare(d, id = "21") {
  d.run(
    "INSERT INTO quantity_caps_rules(shop,id,source,started,updated) VALUES(?,?,'stock',0,0)",
    shop,
    id,
  );
}
// Answers the create mutation and records what was asked for.
function creator(sent) {
  let next = 900;
  return async (query, variables) => {
    assert.equal(query, create);
    sent.push(variables.input.sellingPlansToCreate[0].inventoryPolicy.reserve);
    const plan = String(next++);
    return {
      sellingPlanGroupCreate: {
        userErrors: [],
        sellingPlanGroup: {
          id: "gid://shopify/SellingPlanGroup/" + plan,
          sellingPlans: {
            nodes: [{ id: "gid://shopify/SellingPlan/" + plan }],
          },
        },
      },
    };
  };
}
const approval = (id) => ({
  action: "publish",
  id,
  revision: 1,
  date,
  capacity: true,
  channels: true,
});

test("with the flag off an in-stock variant cannot be published, rule row or not", async (t) => {
  const { d } = fixture(t, { flag: "0" });
  await seed(d);
  declare(d);
  assert.equal(fromStock(d, shop, "21"), false);
  assert.deepEqual(stockSourceIds(d, shop), []);
  const sent = [];
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "21"), date),
    /Ineligible/,
  );
  // Its sold-out sibling is blocked too, because the family holds stock.
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "22"), date),
    /Ineligible/,
  );
  assert.deepEqual(sent, []);
  saveDraft(d, shop, item(d, "22"), { date, revision: 0, name: "Spring" });
  assert.throws(
    () => checkOffer(d, shop, item(d, "22"), approval("22")),
    /ineligible/,
  );
  assert.equal(
    family(d, shop, item(d, "21")).some((row) => "presold" in row),
    false,
  );
});

test("with the flag on an undeclared in-stock variant is still refused", async (t) => {
  const { d } = fixture(t);
  await seed(d);
  const sent = [];
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "21"), date),
    /Ineligible/,
  );
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "22"), date),
    /Ineligible/,
  );
  assert.deepEqual(sent, []);
});

test("a declared variant is presold from stock: DENY, reserved at sale, and its sold-out sibling may run beside it", async (t) => {
  const { d } = fixture(t);
  await seed(d);
  declare(d);
  assert.equal(fromStock(d, shop, "21"), true);
  for (const id of ["21", "22"])
    saveDraft(d, shop, item(d, id), { date, revision: 0, name: "Spring" });
  assert.ok(checkOffer(d, shop, item(d, "21"), approval("21")).fingerprint);
  const sent = [];
  const before = family(d, shop, item(d, "21"));
  await publish(d, shop, creator(sent), item(d, "21"), date);
  assert.deepEqual(sent, ["ON_SALE"]);
  assert.equal(item(d, "21").plan, "900");

  // The guarded flow's final read accepts stock and DENY for this variant.
  d.run(
    "INSERT INTO offer_changes VALUES(?,?,?,?,'pending',?,NULL)",
    shop,
    "21",
    1,
    "publish",
    Date.now(),
  );
  finishOffer(d, shop, "21", approval("21"), before);
  assert.equal(
    d.one("SELECT phase FROM offer_changes WHERE id='21'").phase,
    "verified",
  );

  // The sold-out sibling keeps today's terms.
  saveDraft(d, shop, item(d, "22"), { date, revision: 1, name: "Spring" });
  assert.ok(
    checkOffer(d, shop, item(d, "22"), { ...approval("22"), revision: 2 }),
  );
  await publish(d, shop, creator(sent), item(d, "22"), date);
  assert.deepEqual(sent, ["ON_SALE", "ON_FULFILLMENT"]);

  // The storefront lists both while the declared variant has stock.
  const listed = () =>
    publicPlans(d, shop, ["8"], Date.now())
      .map((row) => row.id)
      .sort();
  assert.deepEqual(listed(), ["21", "22"]);
  // Once its stock is gone, Shopify refuses the sale and we stop offering it.
  d.run("UPDATE items SET stock=0 WHERE id='21'");
  assert.deepEqual(listed(), ["22"]);
  // A declared variant that starts overselling no longer meets its terms.
  d.run("UPDATE items SET stock=5,policy='CONTINUE' WHERE id='21'");
  assert.deepEqual(listed(), ["22"]);
  // The statement binds the list as one value per use, so a list far past
  // SQLite's limit of 32,766 bound values still answers, and the same way.
  d.run("UPDATE items SET policy='DENY' WHERE id='21'");
  assert.deepEqual(listed(), ["21", "22"]);
  const many = ["21"];
  for (let n = 0; n < 40000; n++) many.push(String(7000000 + n));
  registerStockSources(d, {
    has: (_, id) => id === "21",
    ids: () => many,
  });
  assert.deepEqual(listed(), ["21", "22"]);
  // An ID that is not a plain number never reaches the statement.
  registerStockSources(d, {
    has: (_, id) => id === "21",
    ids: () => ["21", "22) OR 1=1 --", '"]'],
  });
  assert.deepEqual(listed(), ["21", "22"]);
  // Without any declaration the product holds stock, so nothing is offered:
  // the rule from before the feature.
  registerStockSources(d, { has: () => false, ids: () => [] });
  assert.deepEqual(listed(), []);
});

test("a declared variant must deny overselling and hold stock to be published", async (t) => {
  const { d } = fixture(t);
  await seed(d, { policy21: "CONTINUE" });
  declare(d);
  const sent = [];
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "21"), date),
    /Ineligible/,
  );
  d.run("UPDATE items SET policy='DENY',stock=0 WHERE id='21'");
  await assert.rejects(
    publish(d, shop, creator(sent), item(d, "21"), date),
    /Ineligible/,
  );
  saveDraft(d, shop, item(d, "21"), { date, revision: 0, name: "Spring" });
  assert.throws(
    () => checkOffer(d, shop, item(d, "21"), approval("21")),
    /ineligible/,
  );
  assert.deepEqual(sent, []);
});

test("checkout protection accepts stock only on a declared variant", async (t) => {
  const { d } = fixture(t);
  await seed(d, { planOnly: false });
  const calls = [];
  const shopify = (quantity) => async (query) => {
    calls.push(query === inspectProduct ? "inspect" : "protect");
    return query === inspectProduct
      ? {
          productVariant: {
            inventoryPolicy: "DENY",
            sellableOnlineQuantity: quantity,
            product: {
              id: product,
              requiresSellingPlan: false,
              variantsCount: { count: 2 },
              sellingPlanGroupsCount: { count: 0 },
              sellingPlanGroups: { nodes: [] },
            },
            sellingPlanGroups: { nodes: [] },
          },
        }
      : {
          productUpdate: {
            product: { id: product, requiresSellingPlan: true },
            userErrors: [],
          },
        };
  };
  await assert.rejects(
    protect(shopify(5), item(d, "21"), family(d, shop, item(d, "21"))),
    /not eligible/,
  );
  // The sold-out sibling cannot be protected either while 21 holds stock.
  await assert.rejects(
    protect(shopify(0), item(d, "22"), family(d, shop, item(d, "22"))),
    /not eligible/,
  );
  assert.equal(calls.includes("protect"), false);
  declare(d);
  calls.length = 0;
  assert.equal(
    await protect(shopify(5), item(d, "21"), family(d, shop, item(d, "21"))),
    true,
  );
  assert.deepEqual(calls, ["inspect", "protect"]);
});

test("the ship date of a presale from stock can change while it holds stock", async (t) => {
  const { d } = fixture(t);
  await seed(d);
  declare(d);
  await publish(d, shop, creator([]), item(d, "21"), date);
  const later = "2099-04-01";
  const group = "gid://shopify/SellingPlanGroup/900";
  const plan = (when) => ({
    id: "gid://shopify/SellingPlan/900",
    category: "PRE_ORDER",
    billingPolicy: {
      remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
      checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
    },
    deliveryPolicy: { fulfillmentExactTime: when + "T12:00:00Z" },
  });
  const g = async (query) => {
    if (query === planContents)
      return {
        sellingPlanGroup: {
          id: group,
          products: { nodes: [] },
          productVariants: {
            nodes: [{ id: "gid://shopify/ProductVariant/21" }],
          },
          sellingPlans: { nodes: [plan(date)] },
        },
      };
    assert.equal(query, updateOffer);
    return {
      sellingPlanGroupUpdate: {
        userErrors: [],
        sellingPlanGroup: { id: group, sellingPlans: { nodes: [plan(later)] } },
      },
    };
  };
  await updateShipDate(d, shop, g, item(d, "21"), later);
  assert.equal(item(d, "21").eta, later);
  // Without the declaration the same change is refused, as before.
  d.run("DELETE FROM quantity_caps_rules");
  await assert.rejects(
    updateShipDate(d, shop, g, item(d, "21"), "2099-04-02"),
    /Ineligible/,
  );
});
