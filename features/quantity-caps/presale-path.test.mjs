// The merchant's way to a presale from stock: declare an in-stock variant in
// the panel, with a limit no greater than its stock, and be told what still
// stands between the declaration and a published offer. In-stock siblings
// that would keep selling as ordinary items beside it are refused in words.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "./fake-shopify.mjs";
import feature from "./index.js";
import { sync } from "../../shop.js";
import { checkOffer, saveDraft } from "../../campaigns.js";

const date = "2099-03-14";
const product = "gid://shopify/Product/8";
// One product, three sizes. By default 21 holds 5 units, 22 is sold out and
// 23 holds 2 units. Nothing is plan-only yet: the ordinary starting point.
async function seed(d, sizes = {}) {
  const all = {
    21: { stock: 5 },
    22: { stock: 0 },
    23: { stock: 2 },
    ...sizes,
  };
  const ids = Object.keys(all);
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: ids.map((id) => ({
        id: "gid://shopify/ProductVariant/" + id,
        displayName: "Tee " + id,
        sku: "size-" + id,
        price: "15.00",
        inventoryItem: { tracked: true },
        inventoryPolicy: all[id].policy ?? "DENY",
        sellableOnlineQuantity: all[id].stock,
        sellingPlanGroups: { nodes: [] },
        product: {
          id: product,
          handle: "tee",
          variantsCount: { count: ids.length },
          requiresSellingPlan: all[id].planOnly === true,
          onlineStoreUrl: "https://" + shop + "/products/tee",
        },
      })),
    },
  }));
}
const declare = (id, extra = {}) => ({
  action: "quantityCapsSave",
  id,
  cap: null,
  perOrder: null,
  holdBack: 0,
  source: "stock",
  ...extra,
});
const rule = (d, id) =>
  d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?", shop, id);
const item = (d, id) =>
  d.one("select * from items where shop=? and id=?", shop, id);
const view = (f) =>
  feature.load({ ...f.ctx(), staff: { canEdit: true, canReport: true } });

test("an in-stock variant is declared with a limit no greater than its stock", async (t) => {
  const f = fixture(t);
  await seed(f.d);
  assert.deepEqual(
    (await f.admin(declare("21", { cap: 6 })).expect(200)).body,
    {
      ok: false,
      reason: "cap_over_stock",
      stock: 5,
    },
  );
  assert.equal(rule(f.d, "21"), undefined);
  const { body } = await f.admin(declare("21", { cap: 5 })).expect(200);
  assert.equal(body.ok, true);
  assert.equal(body.rule.source, "stock");
  assert.equal(body.rule.cap, 5);
  assert.equal(body.rule.stock, 5);
  // No limit at all is also fine: Shopify stops at zero.
  assert.equal(
    (await f.admin(declare("21", { cap: null })).expect(200)).body.ok,
    true,
  );
  assert.deepEqual(view(f).presold, ["21"]);
});

test("units already counted leave room under the stock that is left", async (t) => {
  const f = fixture(t);
  await seed(f.d);
  await f.admin(declare("21", { cap: 5 })).expect(200);
  // Three units were sold and counted: Shopify now holds two.
  f.d.run(
    "UPDATE quantity_caps_rules SET folded=3 WHERE shop=? AND id='21'",
    shop,
  );
  f.d.run("UPDATE items SET stock=2 WHERE shop=? AND id='21'", shop);
  // The same limit still fits (5 - 3 sold = 2 in stock). One more does not.
  assert.equal(
    (await f.admin(declare("21", { cap: 5, perOrder: 1 })).expect(200)).body.ok,
    true,
  );
  assert.deepEqual(
    (await f.admin(declare("21", { cap: 6 })).expect(200)).body,
    {
      ok: false,
      reason: "cap_over_stock",
      stock: 2,
    },
  );
  assert.equal(rule(f.d, "21").cap, 5);
});

test("a variant Shopify would not stop at zero cannot be declared", async (t) => {
  const f = fixture(t);
  await seed(f.d, { 21: { stock: 5, policy: "CONTINUE" } });
  assert.deepEqual((await f.admin(declare("21")).expect(200)).body, {
    ok: false,
    reason: "stock_policy",
  });
  assert.deepEqual((await f.admin(declare("22")).expect(200)).body, {
    ok: false,
    reason: "no_stock",
  });
  assert.equal(
    f.d.one("SELECT count(*) n FROM quantity_caps_rules").n,
    0,
    "nothing was stored",
  );
  // A sold-out variant keeps the ordinary limit on incoming stock.
  assert.equal(
    (await f.admin(declare("22", { source: "backorder", cap: 9 })).expect(200))
      .body.ok,
    true,
  );
  // A declaration that already exists can still be edited once the stock is
  // gone: the drift check, not this form, deals with a changed variant.
  await seed(f.d);
  await f.admin(declare("21")).expect(200);
  f.d.run("UPDATE items SET stock=0 WHERE shop=? AND id='21'", shop);
  assert.equal(
    (await f.admin(declare("21", { perOrder: 1 })).expect(200)).body.ok,
    true,
  );
});

test("in-stock siblings that would keep selling as ordinary items are named and refused", async (t) => {
  const f = fixture(t);
  await seed(f.d);
  const { body } = await f.admin(declare("21", { cap: 5 })).expect(200);
  assert.equal(body.ok, true, "the declaration itself is per variant");
  assert.equal(body.rule.next, "siblings");
  assert.deepEqual(body.rule.siblings, [
    { id: "23", title: "Tee 23", stock: 2 },
  ]);
  assert.equal(body.rule.moreSiblings, false);
  // The engine refuses checkout protection for the product meanwhile, for
  // the declared variant and for every sibling.
  for (const id of ["21", "22", "23"]) {
    saveDraft(f.d, shop, item(f.d, id), { date, revision: 0, name: "Spring" });
    assert.throws(
      () =>
        checkOffer(f.d, shop, item(f.d, id), {
          action: "protect",
          id,
          revision: 1,
          date,
          capacity: true,
          channels: true,
        }),
      /ineligible/,
      id,
    );
  }
  // Declaring the sibling too clears the way: the whole product is presold.
  await f.admin(declare("23")).expect(200);
  const rules = view(f).rules;
  assert.deepEqual(
    rules.map((row) => [row.id, row.next, row.siblings.length]),
    [
      ["21", "protect", 0],
      ["23", "protect", 0],
    ],
  );
  assert.ok(
    checkOffer(f.d, shop, item(f.d, "21"), {
      action: "protect",
      id: "21",
      revision: 1,
      date,
      capacity: true,
      channels: true,
    }).fingerprint,
  );
});

test("the open step follows the variant: policy, stock, protection, publication, live", async (t) => {
  const f = fixture(t);
  await seed(f.d, { 23: { stock: 0 } });
  await f.admin(declare("21")).expect(200);
  const next = () => view(f).rules.find((row) => row.id === "21").next;
  assert.equal(next(), "protect");
  f.d.run("UPDATE items SET planonly=1 WHERE shop=?", shop);
  assert.equal(next(), "publish");
  f.d.run("UPDATE items SET policy='CONTINUE' WHERE shop=? AND id='21'", shop);
  assert.equal(next(), "policy");
  f.d.run(
    "UPDATE items SET policy='DENY',stock=0 WHERE shop=? AND id='21'",
    shop,
  );
  assert.equal(next(), "empty");
  f.d.run(
    "UPDATE items SET stock=4,plan='700',has_group=1 WHERE shop=? AND id='21'",
    shop,
  );
  assert.equal(next(), null, "live: nothing left to do");
  // A limit on incoming stock never carries a step.
  await f.admin(declare("22", { source: "backorder", cap: 3 })).expect(200);
  const backorder = view(f).rules.find((row) => row.id === "22");
  assert.equal(backorder.next, null);
  assert.deepEqual(backorder.siblings, []);
});

test("more blocking siblings than are shown are counted, not listed", async (t) => {
  const f = fixture(t);
  const sizes = {};
  for (let id = 21; id <= 28; id++) sizes[id] = { stock: 3 };
  await seed(f.d, sizes);
  const { body } = await f.admin(declare("21")).expect(200);
  assert.equal(body.rule.siblings.length, 5);
  assert.equal(body.rule.moreSiblings, true);
});

test("with the flag off nothing can be declared", async (t) => {
  const f = fixture(t, { flag: "0" });
  await seed(f.d);
  // The action does not exist, so no list of declared variants can form and
  // the registry leaves the feature out of the dashboard load.
  await f.admin(declare("21", { cap: 5 })).expect(400);
  assert.equal(rule(f.d, "21"), undefined);
});

test("the dashboard load lists the declared variants for the main checks", async (t) => {
  const f = fixture(t);
  await seed(f.d);
  await f.admin(declare("21", { cap: 5 })).expect(200);
  await f.admin(declare("22", { source: "backorder", cap: 3 })).expect(200);
  const loaded = view(f);
  assert.deepEqual(loaded.presold, ["21"], "stock sources only");
  assert.equal(loaded.rules[0].next, "siblings");
});
