// The built-in "publish" action and the two features that reach into it:
//   - channels: a first publication needs a fresh, confirmed channel check;
//   - deposits: the one-step publish accepts deposit terms, refuses the ones
//     that cannot be sold, and a lost response is reconciled with its terms.
// With either flag off the action is what it was before the features existed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";
import { create, publish, recoverPlan, sync } from "../../shop.js";
import { saveDraft } from "../../campaigns.js";
import {
  context,
  memory,
  remoteOrders,
  remotePlan,
  seed,
} from "../deposits/fixture.mjs";
import deposits from "../deposits/index.js";
import { collectDue } from "../deposits/collect.js";
import { reconcilePlans } from "../deposits/apply.js";
import {
  forgetTerms,
  pendingTerms,
  publishedWithTerms,
  recoveredWithTerms,
  rememberTerms,
  requestedTerms,
} from "./deposit-publish.js";

const shop = "publish-gates.myshopify.com";
const dest = "https://" + shop;
const date = "2099-03-14";
const all = await loadFeatures(new URL("..", import.meta.url));
const only = (...names) => all.filter(({ name }) => names.includes(name));
const activation = {
  action: "publish",
  id: "11",
  capacity: true,
  channels: true,
  revision: 1,
  date,
};
const deposit = {
  deposit: { type: "percentage", value: 20 },
  balance: { mode: "fulfillment" },
  discount: null,
};
const promotion = {
  deposit: { type: "full" },
  balance: null,
  discount: { type: "percentage", value: 10 },
};
const catalog = async () => ({
  shop: { currencyCode: "USD" },
  productVariants: {
    pageInfo: { hasNextPage: false },
    nodes: ["11", "12"].map((id) => ({
      id: "gid://shopify/ProductVariant/" + id,
      displayName: "Tee " + id,
      sku: "size-" + id,
      price: "15.00",
      inventoryItem: { tracked: true },
      inventoryPolicy: "CONTINUE",
      sellableOnlineQuantity: 0,
      sellingPlanGroups: { nodes: [] },
      product: {
        id: "gid://shopify/Product/8",
        handle: "tee",
        variantsCount: { count: 2 },
        requiresSellingPlan: true,
        onlineStoreUrl: dest + "/products/tee",
      },
    })),
  },
});

// One built app, an owner session and a catalog with a saved draft for
// variant 11. Shopify answers the catalog read and, when a plan is given,
// the Partner API answers with that subscription. Any write would throw.
async function fixture(t, flags, names, plan) {
  const env = {
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "fixture",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 1).toString("base64"),
    ...(plan
      ? {
          BETA_PLAN: "free",
          PARTNER_ID: "1",
          PARTNER_TOKEN: "fixture",
          APP_ID: "2",
          APP_HANDLE: "prestockit",
        }
      : {}),
    ...flags,
  };
  const claims = {
    dest,
    iss: dest + "/admin",
    sub: "1",
    exp: Math.floor(Date.now() / 1000) + 120,
    aud: "client",
  };
  const { app, d } = build(
    env,
    () => ({
      session: { decodeSessionToken: async () => claims },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "online",
            onlineAccessInfo: {
              associated_user: { id: 1, account_owner: true },
              associated_user_scope:
                "write_products,read_inventory,write_purchase_options",
            },
          },
        }),
      },
    }),
    { features: only(...names) },
  );
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "test",
      expires: Date.now() + 600000,
    }),
  );
  await sync(d, shop, catalog);
  d.run("INSERT INTO protections SELECT shop,id FROM items WHERE shop=?", shop);
  const item = () =>
    d.one("select * from items where shop=? and id='11'", shop);
  saveDraft(d, shop, item(), {
    action: "saveDraft",
    name: "Spring",
    id: "11",
    revision: 0,
    date,
  });
  const writes = [];
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async (url, options) => {
    const { query } = JSON.parse(options.body);
    if (new URL(url).hostname === "partners.shopify.com")
      return Response.json({
        data: {
          activeSubscription: {
            shop: { id: "gid://shopify/Shop/11", myshopifyDomain: shop },
            billingPeriod: "EVERY_30_DAYS",
            cancelAtEndOfCycle: false,
            trialEndsAt: null,
            pendingUpdate: null,
            currentBillingCycle: null,
            items: [
              {
                handle: plan,
                price: {
                  __typename: "FlatRatePrice",
                  active: true,
                  currency: "USD",
                  amount: plan === "free" ? "0" : "10",
                },
                discount: null,
                usage: null,
              },
            ],
          },
        },
      });
    if (query.startsWith("query Store"))
      return Response.json({
        data: { shop: { id: "gid://shopify/Shop/11" } },
      });
    if (/productVariants/.test(query))
      return Response.json({ data: await catalog() });
    writes.push(query);
    throw Error("No Shopify write expected");
  };
  const post = (payload) =>
    request(app).post("/admin").set("Authorization", "Bearer QA").send(payload);
  const scoped = (payload) =>
    request(app)
      .post("/admin/plans")
      .set("Authorization", "Bearer QA")
      .send({ ...payload, resource: "gid://shopify/ProductVariant/11" });
  const check = (result, checked = Date.now(), ack = null) =>
    d.run(
      `INSERT INTO channels_checks(shop,id,checked,result,ack) VALUES(?,?,?,?,?)
       ON CONFLICT(shop,id) DO UPDATE SET checked=excluded.checked,result=excluded.result,ack=excluded.ack`,
      shop,
      "11",
      checked,
      JSON.stringify(result),
      ack,
    );
  const changes = () => d.all("select * from offer_changes").length;
  return { d, post, scoped, check, writes, changes, item };
}
const clean = { warnings: [], phase: "before", attention: false, digest: "a" };

test("channels: publishing is refused until the product's channel check is fresh and confirmed", async (t) => {
  const f = await fixture(t, { FEATURE_CHANNELS: "1" }, ["channels"]);
  const refused = async () => {
    const response = await f.post(activation).expect(409);
    assert.equal(response.body.error, "channels_check_required");
  };
  // Never checked.
  await refused();
  // A warning that was not confirmed, a confirmation of other warnings, a
  // check older than a day, one made while an offer was live, a variant
  // Shopify did not have, and a result that cannot be read.
  const warned = { ...clean, attention: true, warnings: [{ code: "pos" }] };
  f.check(warned);
  await refused();
  f.check(warned, Date.now(), "another-digest");
  await refused();
  f.check(clean, Date.now() - 86400000 - 1000);
  await refused();
  f.check({ ...clean, phase: "live" });
  await refused();
  f.check({ ...clean, missing: true });
  await refused();
  f.d.run("update channels_checks set result='{' where shop=?", shop);
  await refused();
  // Nothing was claimed, written or sent to Shopify by a refused request.
  assert.equal(f.changes(), 0);
  assert.equal(f.d.all("select * from pending_plans").length, 0);
  assert.equal(f.d.all("select * from placement_attempts").length, 0);
  assert.deepEqual(f.writes, []);
  // A clean check, or confirmed warnings, lets the request through to the
  // offer guard, which then asks for its own placement evidence.
  for (const [result, ack] of [
    [clean, null],
    [warned, "a"],
  ]) {
    f.check(result, Date.now(), ack);
    const passed = await f.post(activation);
    assert.notEqual(passed.body.error, "channels_check_required");
    assert.equal(passed.body.error, "placement_unavailable");
  }
  // The check belongs to the first publication only: protecting a product
  // is not gated, and neither is the scoped endpoint's own refusal order.
  f.d.run("delete from channels_checks");
  const protect = await f.post({ ...activation, action: "protect" });
  assert.notEqual(protect.body.error, "channels_check_required");
});

test("channels: with the flag off, or without the feature, publishing never asks for a check", async (t) => {
  for (const [flags, names] of [
    [{ FEATURE_CHANNELS: "0" }, ["channels"]],
    [{}, ["channels"]],
    [{ FEATURE_CHANNELS: "1" }, []],
  ]) {
    const f = await fixture(t, flags, names);
    const response = await f.post(activation);
    assert.equal(response.body.error, "placement_unavailable");
  }
});

test("deposits: with the flag off, deposit terms on publish are an unsupported term, as before", async (t) => {
  for (const [flags, names] of [
    [{}, ["deposits"]],
    [{ FEATURE_DEPOSITS: "0", DEPOSITS_STOREFRONT: "1" }, ["deposits"]],
    [{ FEATURE_DEPOSITS: "1" }, []],
  ]) {
    const f = await fixture(t, flags, names);
    const response = await f.post({ ...activation, terms: deposit });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "unsupported_terms");
    assert.equal(f.changes(), 0);
    assert.deepEqual(f.writes, []);
  }
});

test("deposits: the publish action accepts terms that can be sold and refuses the rest before any write", async (t) => {
  const on = { FEATURE_DEPOSITS: "1" };
  const f = await fixture(t, on, ["deposits"]);
  const refused = async (terms, error, status = 409) => {
    const response = await f.post({ ...activation, terms });
    assert.equal(response.status, status, JSON.stringify(terms));
    if (error) assert.equal(response.body.error, error);
  };
  // Malformed terms.
  await refused({ deposit: { type: "half" } }, null, 400);
  await refused("20%", null, 400);
  await refused({ ...deposit, extra: 1 }, null, 400);
  // A deposit while the storefront cannot sell one.
  await refused(deposit, "storefront_unsupported");
  // Terms the deposits panel also refuses.
  await refused({ ...promotion, discount: null }, "nothing_to_apply");
  await refused(
    { ...promotion, discount: { type: "fixed", value: "15.00" } },
    "discount_too_high",
  );
  // The scoped endpoint and the other offer actions never accept the key.
  const scoped = await f.scoped({ ...activation, terms: promotion });
  assert.equal(scoped.status, 400);
  assert.equal(scoped.body.error, "unsupported_terms");
  const protect = await f.post({
    ...activation,
    action: "protect",
    terms: promotion,
  });
  assert.equal(protect.body.error, "unsupported_terms");
  // The other unsupported keys are still refused with the flag on.
  for (const extra of [{ mode: "deferred" }, { bps: 2500 }, { cap: 1 }]) {
    const response = await f.post({ ...activation, ...extra });
    assert.equal(response.body.error, "unsupported_terms");
    const withTerms = await f.post({
      ...activation,
      ...extra,
      terms: promotion,
    });
    assert.equal(withTerms.body.error, "unsupported_terms");
  }
  assert.equal(f.changes(), 0);
  assert.equal(f.d.all("select * from deposits_publish").length, 0);
  assert.deepEqual(f.writes, []);
  // A promotion on a pay-in-full plan reaches the offer guard.
  const passed = await f.post({ ...activation, terms: promotion });
  assert.equal(passed.body.error, "placement_unavailable");
  // And so does a deposit once the storefront can sell it.
  const ready = await fixture(t, { ...on, DEPOSITS_STOREFRONT: "1" }, [
    "deposits",
  ]);
  assert.equal(
    (await ready.post({ ...activation, terms: deposit })).body.error,
    "placement_unavailable",
  );
  assert.equal(
    (
      await ready.post({
        ...activation,
        terms: { ...deposit, deposit: { type: "fixed", value: "15.00" } },
      })
    ).body.error,
    "deposit_too_high",
  );
});

test("deposits: a deposit on publish needs the same plan tier as applying one later", async (t) => {
  const flags = {
    FEATURE_DEPOSITS: "1",
    DEPOSITS_STOREFRONT: "1",
    FEATURE_PLANS: "1",
  };
  const free = await fixture(t, flags, ["deposits", "plans"], "free");
  const refused = await free.post({ ...activation, terms: deposit });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, {
    error: "plan_required",
    capability: "deposits",
    tier: "lite",
  });
  // A promotion without a deposit is Free.
  assert.equal(
    (await free.post({ ...activation, terms: promotion })).body.error,
    "placement_unavailable",
  );
  const lite = await fixture(t, flags, ["deposits", "plans"], "lite");
  assert.equal(
    (await lite.post({ ...activation, terms: deposit })).body.error,
    "placement_unavailable",
  );
  // Without the plans flag nothing is gated by tier.
  const untiered = await fixture(
    t,
    { ...flags, FEATURE_PLANS: "0" },
    ["deposits", "plans"],
    "free",
  );
  assert.equal(
    (await untiered.post({ ...activation, terms: deposit })).body.error,
    "placement_unavailable",
  );
});

test("deposits: server.js hands the terms to publish(), records them after it, and recovers with them", () => {
  const server = readFileSync(
    new URL("../../server.js", import.meta.url),
    "utf8",
  );
  assert.match(
    server,
    /rememberTerms\(d, shop, item\.id, deposit\.terms\);\s+try \{\s+await publish\(d, shop, g, item, date, true, deposit\);/,
  );
  assert.match(
    server,
    /publishedWithTerms\(d, shop, item\.id, deposit\.terms\)/,
  );
  // Every recovery of an uncertain write goes through the stored terms.
  assert.equal((server.match(/\brecoverPlan\(/g) ?? []).length, 1);
  assert.equal((server.match(/\brecoverPending\(/g) ?? []).length, 2);
});

test("deposits: a published plan with terms is recorded active and the stored terms are dropped", async () => {
  const d = memory();
  const eta = "2099-03-14";
  const item = seed(d, { eta });
  d.run("update items set plan=null,groupid=null,eta=null,has_group=0");
  const remote = remotePlan({ eta });
  const { terms, offer } = requestedTerms({ ...activation, terms: deposit });
  assert.deepEqual(offer, activation);
  rememberTerms(d, shop0, "10", terms.terms);
  assert.deepEqual(pendingTerms(d, shop0, "10").terms, terms.terms);
  await publish(d, shop0, remote.g, item(), eta, true, terms);
  publishedWithTerms(d, shop0, "10", terms.terms);
  const row = d.one("select * from deposits_plans");
  assert.equal(row.state, "active");
  assert.deepEqual(JSON.parse(row.terms), terms.terms);
  assert.equal(row.plan, item().plan);
  assert.equal(pendingTerms(d, shop0, "10"), null);
  // Without the feature's tables nothing is stored and nothing throws.
  const { database } = await import("../../db.js");
  const bare = database(":memory:");
  assert.equal(pendingTerms(bare, shop0, "10"), null);
  forgetTerms(bare, shop0, "10");
});

test("deposits: a lost publish response is recovered with the terms it was sent with, then confirmed by reading Shopify", async () => {
  const d = memory();
  const eta = "2099-03-14";
  const item = seed(d, { eta });
  d.run("update items set plan=null,groupid=null,eta=null,has_group=0");
  const remote = remotePlan({ eta });
  let code;
  // Shopify stores the plan, then the response is lost.
  const lossy = async (query, variables) => {
    const answer = await remote.g(query, variables);
    if (query === create) {
      code = variables.input.merchantCode;
      throw Error("Connection reset");
    }
    return answer;
  };
  const { terms } = requestedTerms({ ...activation, terms: deposit });
  rememberTerms(d, shop0, "10", terms.terms);
  await assert.rejects(
    publish(d, shop0, lossy, item(), eta, true, terms),
    /Connection reset/,
  );
  const pending = d.one("select * from pending_plans");
  assert.ok(pending);
  assert.equal(item().plan, null);
  // The worker has no request: the stored terms are all it has.
  const stored = pendingTerms(d, shop0, "10");
  assert.deepEqual(stored.terms, terms.terms);
  // The publish was guarded: an offer change is pending for this revision.
  d.run(
    "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,?,1,'Spring',?,0,'f')",
    shop0,
    "10",
    eta,
  );
  d.run(
    "insert into offer_changes values(?,?,1,'publish','pending',0,NULL)",
    shop0,
    "10",
  );
  const group = { ...remote.group(), merchantCode: code };
  const g = async (query, variables) => {
    if (/sellingPlanGroup\(/.test(query)) return remote.g(query, variables);
    return {
      productVariant: {
        sellingPlanGroups: { nodes: [group], pageInfo: { hasNextPage: false } },
      },
      sellingPlanGroups: { nodes: [group], pageInfo: { hasNextPage: false } },
    };
  };
  // Without the terms the strict pay-in-full check refuses the plan.
  await assert.rejects(recoverPlan(d, shop0, g, pending));
  assert.equal(item().plan, null);
  // With them it is recorded, and the deposits feature confirms the terms.
  assert.equal(await recoverPlan(d, shop0, g, pending, stored), true);
  recoveredWithTerms(d, shop0, "10", stored.terms);
  assert.equal(item().plan, "42");
  assert.equal(pendingTerms(d, shop0, "10"), null);
  assert.equal(d.one("select state from deposits_plans").state, "intended");
  await reconcilePlans({ d, shop: shop0, now: Date.now() }, remote.g);
  const row = d.one("select * from deposits_plans");
  assert.equal(row.state, "active");
  assert.deepEqual(JSON.parse(row.terms), terms.terms);
  // Terms Shopify does not carry are flagged, never trusted.
  d.run(
    "update deposits_plans set state='intended',terms=NULL,wanted=?",
    JSON.stringify({ ...deposit, deposit: { type: "percentage", value: 50 } }),
  );
  await reconcilePlans({ d, shop: shop0, now: Date.now() }, remote.g);
  assert.equal(d.one("select state from deposits_plans").state, "mismatch");
});
const shop0 = "demo.myshopify.com";

test("deposits: an order placed while a publish with terms is unrecorded is kept and scheduled once the plan is recovered", async () => {
  const d = memory();
  const eta = "2099-03-14";
  const item = seed(d, { eta });
  // The publish reached Shopify (plan 42 is on sale there) and its answer
  // was lost: no plan on the item and no deposits_plans row yet.
  d.run("update items set plan=null,groupid=null,eta=null,has_group=0");
  const remote = remoteOrders();
  const ctx = context(d, remote.g);
  const later = (minutes) => ({ ...ctx, now: ctx.now + minutes * 60000 });
  const hook = (id) =>
    deposits.webhooks["orders/create"](ctx, {
      id,
      financial_status: "partially_paid",
    });
  const order = (id) =>
    d.one("select state,next from deposits_orders where order_id=?", id);
  remote.place(8100);
  remote.place(8101, { lines: [{ plan: null, quantity: 1 }] });
  // A shop with no deposit plan and no publish in flight records nothing.
  hook(8100);
  assert.equal(order("8100"), undefined);
  const { terms } = requestedTerms({ ...activation, terms: deposit });
  rememberTerms(d, shop0, "10", terms.terms);
  hook(8100);
  hook(8101);
  assert.equal(order("8100").state, "new");
  // The worker cannot identify the plan yet: the order waits. An order
  // without any selling plan is dropped as before.
  await collectDue(ctx, remote.g);
  assert.equal(order("8100").state, "new");
  assert.ok(order("8100").next > ctx.now);
  assert.equal(order("8101"), undefined);
  await collectDue(later(11), remote.g);
  assert.equal(order("8100").state, "new");
  // The worker recovers the plan with its stored terms. Until Shopify's
  // terms are confirmed the order still waits.
  d.run(
    "update items set plan='42',groupid='gid://shopify/SellingPlanGroup/54',eta=?,has_group=1",
    eta,
  );
  recoveredWithTerms(d, shop0, "10", terms.terms);
  assert.equal(pendingTerms(d, shop0, "10"), null);
  await collectDue(later(22), remote.g);
  assert.equal(order("8100").state, "new");
  // Confirmed (reconcilePlans, tested above): the balance is scheduled.
  d.run("update deposits_plans set state='active',terms=wanted,wanted=NULL");
  await collectDue(later(33), remote.g);
  assert.equal(order("8100").state, "scheduled");
  assert.equal(
    d.one("select plan from deposits_orders where order_id='8100'").plan,
    "42",
  );

  // A publish that Shopify refused: its terms are dropped and the order,
  // which no plan of this shop covers, is dropped on the next pass.
  const e = memory();
  seed(e, { eta });
  e.run("update items set plan=null,groupid=null,eta=null,has_group=0");
  const other = remoteOrders();
  const ectx = context(e, other.g);
  other.place(8200);
  rememberTerms(e, shop0, "10", terms.terms);
  deposits.webhooks["orders/create"](ectx, {
    id: 8200,
    financial_status: "partially_paid",
  });
  await collectDue(ectx, other.g);
  assert.equal(e.one("select count(*) n from deposits_orders").n, 1);
  forgetTerms(e, shop0, "10");
  await collectDue({ ...ectx, now: ectx.now + 11 * 60000 }, other.g);
  assert.equal(e.one("select count(*) n from deposits_orders").n, 0);
});
