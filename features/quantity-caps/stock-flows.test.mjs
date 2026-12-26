// Presale from stock through the other ways an offer is started or finished:
// the family editor, the batch import, a timed launch, the recovery of a
// publication whose acknowledgment was lost, and the storefront routes. Each
// stays exactly as strict as before for a variant that was not declared.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { fixture, shop } from "./fake-shopify.mjs";
import {
  catalog,
  create,
  planContents,
  publish,
  recoveryOwner,
  stockSourceIds,
  sync,
} from "../../shop.js";
import { maxStockSources } from "./engine.js";
import {
  batchDrafts,
  reconcileKnownOffers,
  saveDraft,
  saveFamilyDraft,
} from "../../campaigns.js";
import { launchAction, launchTimezone } from "../../launches.js";

const date = "2099-03-14";
const product = "gid://shopify/Product/8";
const group = "gid://shopify/SellingPlanGroup/900";
const plan = "gid://shopify/SellingPlan/900";
// Variant 21 holds stock and denies overselling. Variant 22 is sold out and
// continues selling. Shopify's side is kept in `nodes`, so a later catalog
// read shows what a publication changed.
function catalogNodes(stock = 5) {
  return ["21", "22"].map((id) => ({
    id: "gid://shopify/ProductVariant/" + id,
    displayName: "Tee " + id,
    sku: "size-" + id,
    price: "15.00",
    inventoryItem: { tracked: true },
    inventoryPolicy: id === "21" ? "DENY" : "CONTINUE",
    sellableOnlineQuantity: id === "21" ? stock : 0,
    sellingPlanGroups: { nodes: [] },
    product: {
      id: product,
      handle: "tee",
      variantsCount: { count: 2 },
      requiresSellingPlan: true,
      onlineStoreUrl: "https://" + shop + "/products/tee",
    },
  }));
}
function shopify(nodes) {
  return async (query) => {
    if (query === catalog)
      return {
        shop: { currencyCode: "USD" },
        productVariants: { pageInfo: { hasNextPage: false }, nodes },
      };
    if (query === launchTimezone)
      return { shop: { ianaTimezone: "America/New_York" } };
    if (query === create) {
      nodes[0].sellingPlanGroups.nodes = [{ id: group }];
      return {
        sellingPlanGroupCreate: {
          userErrors: [],
          sellingPlanGroup: {
            id: group,
            sellingPlans: { nodes: [{ id: plan }] },
          },
        },
      };
    }
    if (query === recoveryOwner)
      return {
        sellingPlanGroups: {
          nodes: [{ id: group }],
          pageInfo: { hasNextPage: false },
        },
      };
    if (query === planContents)
      return {
        sellingPlanGroup: {
          id: group,
          products: { nodes: [] },
          productVariants: { nodes: [{ id: nodes[0].id }] },
          sellingPlans: {
            nodes: [
              {
                id: plan,
                category: "PRE_ORDER",
                billingPolicy: {
                  remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
                  checkoutCharge: {
                    type: "PERCENTAGE",
                    value: { percentage: 100 },
                  },
                },
                deliveryPolicy: { fulfillmentExactTime: date + "T12:00:00Z" },
              },
            ],
          },
        },
      };
    throw Error("Unexpected request");
  };
}
async function seed(t, options = {}) {
  const f = fixture(t, options);
  const nodes = catalogNodes(options.stock);
  const g = shopify(nodes);
  await sync(f.d, shop, g);
  f.d.run(
    "INSERT OR IGNORE INTO protections SELECT shop,id FROM items WHERE shop=?",
    shop,
  );
  if (options.declare !== false)
    f.d.run(
      "INSERT INTO quantity_caps_rules(shop,id,source,started,updated) VALUES(?,'21','stock',0,0)",
      shop,
    );
  return { ...f, g, nodes };
}
const item = (d, id) =>
  d.one("select * from items where shop=? and id=?", shop, id);
const family = {
  action: "saveFamilyDraft",
  id: "21",
  product,
  name: "Spring",
  lines: [
    { id: "21", date, revision: 0 },
    { id: "22", date, revision: 0 },
  ],
};
const batch = {
  action: "batchDrafts",
  name: "Spring",
  rows: [
    { id: "21", sku: "size-21", date },
    { id: "22", sku: "size-22", date },
  ],
};
const refusals = (d) =>
  batchDrafts(d, shop, "owner", batch, "secret").rows.map((row) =>
    Boolean(row.reason),
  );

test("the family editor and the batch import refuse a stocked family with the flag off", async (t) => {
  const { d } = await seed(t, { flag: "0" });
  assert.throws(() => saveFamilyDraft(d, shop, family), /ineligible/);
  assert.deepEqual(refusals(d), [true, true]);
});

test("the family editor and the batch import refuse an undeclared stocked variant", async (t) => {
  const { d } = await seed(t, { declare: false });
  assert.throws(() => saveFamilyDraft(d, shop, family), /ineligible/);
  assert.deepEqual(refusals(d), [true, true]);
});

test("a declared variant and its sold-out sibling can be drafted together, in the editor and by import", async (t) => {
  const { d } = await seed(t);
  assert.deepEqual(refusals(d), [false, false]);
  saveFamilyDraft(d, shop, family);
  assert.deepEqual(
    d
      .all("SELECT id,revision FROM draft_history ORDER BY id")
      .map((row) => ({ ...row })),
    [
      { id: "21", revision: 1 },
      { id: "22", revision: 1 },
    ],
  );
  // A live presale from stock (DENY) does not block a draft for its sibling.
  await publish(d, shop, shopify(catalogNodes()), item(d, "21"), date);
  d.run("UPDATE catalog_meta SET group_ref=? WHERE id='21'", group);
  saveFamilyDraft(d, shop, {
    ...family,
    id: "22",
    lines: [{ id: "22", date, revision: 1 }],
  });
  // Without the declaration that live offer is an inconsistency again.
  d.run("DELETE FROM quantity_caps_rules");
  assert.throws(
    () =>
      saveFamilyDraft(d, shop, {
        ...family,
        id: "22",
        lines: [{ id: "22", date, revision: 2 }],
      }),
    /ineligible/,
  );
});

const launchEnv = (env) => ({ ...env, LAUNCH_SCHEDULER: "1" });
const preview = {
  action: "launch",
  id: "21",
  revision: 1,
  start: Date.now() + 3600000,
  mode: "preview",
};

test("a timed launch accepts a declared stock variant and nothing else that holds stock", async (t) => {
  const { d, g, env } = await seed(t);
  saveDraft(d, shop, item(d, "21"), { date, revision: 0, name: "Spring" });
  const run = () =>
    launchAction(d, shop, "owner", "current", launchEnv(env), g, preview);
  const info = await run();
  assert.equal(info.eta, date);
  assert.ok(info.proof);
  // Out of stock, or overselling, it no longer meets the terms of a presale
  // from stock.
  d.run("DELETE FROM quantity_caps_rules");
  await assert.rejects(run(), /draft_conflict/);
});

test("a timed launch refuses a stocked variant with the flag off", async (t) => {
  const { d, g, env } = await seed(t, { flag: "0" });
  saveDraft(d, shop, item(d, "21"), { date, revision: 0, name: "Spring" });
  await assert.rejects(
    launchAction(d, shop, "owner", "current", launchEnv(env), g, preview),
    /draft_conflict/,
  );
});

// A publication whose acknowledgment never arrived: Shopify has the plan,
// the receipt is still pending. Only a fresh catalog read, a verified
// placement and an ownership check may finish it.
async function lostAcknowledgment(t, options) {
  const f = await seed(t, options);
  const { d, g } = f;
  saveDraft(d, shop, item(d, "21"), { date, revision: 0, name: "Spring" });
  // The declaration is what makes publish() accept the variant, so the flag
  // off case starts from the rows such a publication leaves behind.
  if (options?.flag === "0")
    f.d.run("UPDATE items SET stock=0,policy='CONTINUE' WHERE id='21'");
  await publish(d, shop, g, item(d, "21"), date);
  if (options?.flag === "0")
    f.d.run("UPDATE items SET stock=5,policy='DENY' WHERE id='21'");
  d.run(
    "INSERT INTO offer_changes VALUES(?,'21',1,'publish','pending',?,'900')",
    shop,
    // Not before the draft it publishes, and not after the catalog read below.
    d.one("SELECT saved FROM draft_history WHERE id='21'").saved,
  );
  const meta = d.one("SELECT template,handle FROM catalog_meta WHERE id='21'");
  d.run(
    `INSERT INTO placement_attempts(shop,id,surface,nonce,generation,product,template,handle,url)
     SELECT i.shop,i.id,'live','nonce',t.generation,i.product_gid,?,?,i.url
     FROM items i JOIN installations t USING(shop) WHERE i.id='21'`,
    meta.template,
    meta.handle,
  );
  d.run(
    `INSERT INTO placement_checks(shop,id,theme,template,product,surface,checked,outcome)
     VALUES(?,'21','123',?,?,'live',?,'verified')`,
    shop,
    meta.template,
    product,
    Date.now(),
  );
  await sync(d, shop, g);
  return f;
}
const receipt = (d) => d.one("SELECT phase FROM offer_changes").phase;

test("a stock offer whose acknowledgment was lost is finished by reconciliation", async (t) => {
  const { d, g } = await lostAcknowledgment(t);
  assert.equal(item(d, "21").policy, "DENY");
  assert.equal(item(d, "21").stock, 5);
  assert.equal(receipt(d), "pending");
  assert.equal(await reconcileKnownOffers(d, shop, g), 1);
  assert.equal(receipt(d), "verified");
  assert.equal(await reconcileKnownOffers(d, shop, g), 0);
});

test("a stock offer that ran out of stock is not finished by reconciliation", async (t) => {
  const { d, g, nodes } = await lostAcknowledgment(t);
  nodes[0].sellableOnlineQuantity = 0;
  await sync(d, shop, g);
  assert.equal(await reconcileKnownOffers(d, shop, g), 0);
  assert.equal(receipt(d), "pending");
});

test("with the flag off reconciliation still requires a sold-out, continuing variant", async (t) => {
  const { d, g } = await lostAcknowledgment(t, { flag: "0" });
  assert.equal(await reconcileKnownOffers(d, shop, g), 0);
  assert.equal(receipt(d), "pending");
});

// The storefront. /proxy/cart and /proxy/status are what the theme block
// asks before it offers the preorder.
const storefront = (app, path, body) =>
  request(app)
    .post("/proxy/" + path + "?shop=" + shop + "&signature=good")
    .send(body);
async function liveStockOffer(t, options) {
  const f = await seed(t, options);
  const { d } = f;
  // The rows a published presale from stock leaves behind.
  d.run(
    "UPDATE items SET plan='900',groupid=?,eta=?,has_group=1 WHERE id='21'",
    group,
    date,
  );
  d.run("UPDATE catalog_meta SET group_ref=? WHERE id='21'", group);
  d.run("INSERT OR IGNORE INTO plans(shop,plan) VALUES(?,'900')", shop);
  return f;
}

test("the cart check offers a live presale from stock, and stops when the stock is gone", async (t) => {
  const { app, d } = await liveStockOffer(t);
  const mode = async () =>
    (
      await storefront(app, "cart", { version: 2, variants: ["21"] }).expect(
        200,
      )
    ).body.variants[0].mode;
  assert.equal(await mode(), "preorder");
  d.run("UPDATE items SET stock=0 WHERE id='21'");
  assert.notEqual(await mode(), "preorder");
});

// /proxy/status lets publicPlans decide for a declared stock variant with a
// live offer, instead of answering "blocked" for every managed variant that
// has stock (the change described in DESIGN.md, "Integrator requests").
test("the product status offers a live presale from stock", async (t) => {
  const { app } = await liveStockOffer(t);
  const { body } = await storefront(app, "status", {
    id: "21",
    version: 2,
  }).expect(200);
  assert.equal(body.mode, "preorder");
  assert.equal(body.eta, date);
});

test("the product status keeps a stocked variant blocked with the flag off, and once a declared one runs out", async (t) => {
  const off = await liveStockOffer(t, { flag: "0" });
  await storefront(off.app, "status", { id: "21", version: 2 }).expect(200, {
    mode: "blocked",
    mail: false,
  });
  const on = await liveStockOffer(t);
  on.d.run("UPDATE items SET stock=0 WHERE id='21'");
  const { body } = await storefront(on.app, "status", {
    id: "21",
    version: 2,
  }).expect(200);
  assert.equal(body.mode, "blocked");
});

// publicPlans (campaigns.js) binds every declared stock variant three times
// in one statement, and SQLite accepts 32,766 bound values. The feature
// keeps the list inside that: the save action refuses a declaration past
// maxStockSources, and the resolver never hands over more.
test("the storefront keeps answering for a shop with the largest number of declared stock variants, and beyond", async (t) => {
  const { app, d, admin } = await liveStockOffer(t);
  const declare = (id) =>
    d.run(
      "INSERT INTO quantity_caps_rules(shop,id,source,started,updated) VALUES(?,?,'stock',0,0)",
      shop,
      id,
    );
  d.atomic(() => {
    // Variant 21 is declared already. Fill up to the limit with IDs that
    // sort after it.
    for (let n = 1; n < maxStockSources; n++) declare(String(5000000 + n));
  });
  assert.equal(stockSourceIds(d, shop).length, maxStockSources);
  const status = async () =>
    (await storefront(app, "status", { id: "21", version: 2 }).expect(200)).body
      .mode;
  assert.equal(await status(), "preorder");
  const cart = await storefront(app, "cart", {
    version: 2,
    variants: ["21"],
  }).expect(200);
  assert.equal(cart.body.variants[0].mode, "preorder");

  // One more is refused with a reason the panel explains, and stores nothing.
  d.run(
    `INSERT INTO items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
     VALUES(?,?,?,?,3,'DENY',1,1,0,?)`,
    shop,
    "31",
    "Cap",
    "https://" + shop + "/products/cap",
    "gid://shopify/Product/31",
  );
  const { body } = await admin({
    action: "quantityCapsSave",
    id: "31",
    cap: null,
    perOrder: null,
    holdBack: 0,
    source: "stock",
  }).expect(200);
  assert.deepEqual(body, { ok: false, reason: "too_many_stock" });
  assert.equal(
    d.one("SELECT count(*) n FROM quantity_caps_rules WHERE id='31'").n,
    0,
  );
  // A declared variant can still be edited at the limit.
  const edit = await admin({
    action: "quantityCapsSave",
    id: "21",
    cap: 4,
    perOrder: null,
    holdBack: 0,
    source: "stock",
  }).expect(200);
  assert.equal(edit.body.ok, true);

  // Rows beyond the limit (written by an older version, or by hand) cannot
  // break the statement: the storefront still answers. A variant that falls
  // outside the list is treated as undeclared, so it is not offered. It is
  // never offered without its stock check.
  d.atomic(() => {
    // These sort before "21".
    for (let n = 0; n < maxStockSources; n++) declare(String(1000000 + n));
  });
  assert.equal(stockSourceIds(d, shop).length, maxStockSources);
  assert.equal(stockSourceIds(d, shop).includes("21"), false);
  assert.equal(await status(), "blocked");
  const hidden = await storefront(app, "cart", {
    version: 2,
    variants: ["21"],
  }).expect(200);
  assert.notEqual(hidden.body.variants[0].mode, "preorder");
});
