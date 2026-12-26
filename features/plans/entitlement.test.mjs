import test from "node:test";
import assert from "node:assert/strict";
import {
  entitlement,
  subscription,
  tieredSubscription,
} from "../../billing.js";
import { tierAllows } from "./tiers.js";

const env = {
  PARTNER_ID: "123",
  PARTNER_TOKEN: "fixture",
  APP_ID: "456",
  APP_HANDLE: "prestockit",
  BETA_PLAN: "free",
  FEATURE_PLANS: "1",
};
const shop = {
  id: "gid://shopify/Shop/11",
  myshopifyDomain: "qa.myshopify.com",
};
const flat = (handle, amount) => ({
  handle,
  price: { __typename: "FlatRatePrice", active: true, currency: "USD", amount },
  usage: null,
});
const meter = (handle, amountPerUnit, usage = null) => ({
  handle,
  price: {
    __typename: "TieredPrice",
    active: true,
    currency: "USD",
    tiersMode: "GRADUATED",
    tiers: [{ upTo: null, amountPerUnit, amount: null }],
  },
  usage,
});
const cycle = {
  startTime: "2020-03-01T12:00:00Z",
  endTime: "2099-03-31T12:00:00Z",
};
const base = {
  shop,
  cancelAtEndOfCycle: false,
  trialEndsAt: null,
  pendingUpdate: null,
  currentBillingCycle: cycle,
};
function check(activeSubscription, options = {}, seen = []) {
  return entitlement(
    { ...env, ...options },
    shop.myshopifyDomain,
    async () => ({ shop }),
    async (url, { body }) => {
      seen.push({ url, ...JSON.parse(body) });
      return Response.json({ data: { activeSubscription } });
    },
  );
}

test("each paid handle verifies its tier, limits and the price Shopify reports", async () => {
  for (const [handle, amount, tier, orders, alerts] of [
    ["free", "0.0", "free", 25, 100],
    ["lite", "10.00", "lite", 100, 1000],
    ["pro", "29.0", "pro", 400, 3000],
    ["unlimited", "69", "unlimited", null, null],
  ]) {
    const result = await check({ ...base, items: [flat(handle, amount)] });
    assert.equal(result.allowed, true);
    assert.equal(result.ending, false);
    assert.equal(result.tier, tier);
    assert.deepEqual(result.limits, { orders, alerts });
    assert.equal(result.price, Number(amount));
    assert.deepEqual(result.cycle, {
      start: Date.parse(cycle.startTime),
      end: Date.parse(cycle.endTime),
    });
    assert.equal(result.started, Date.parse(cycle.startTime));
    assert.equal(result.ends, undefined);
    assert.match(result.mode, /plan verified$/);
    assert.equal(
      result.url,
      "https://admin.shopify.com/store/qa/charges/prestockit/pricing_plans",
    );
    assert.equal(tierAllows(result, tier), true);
  }
  // A discounted or private price is reported as it is, never assumed.
  const custom = await check({ ...base, items: [flat("pro", "19.50")] });
  assert.equal(custom.price, 19.5);
  assert.equal(custom.tier, "pro");
});

test("the tiered query is only sent with the flag on, and the original query is unchanged without it", async () => {
  const seen = [];
  await check({ ...base, items: [flat("lite", "10")] }, {}, seen);
  assert.equal(seen[0].query, tieredSubscription);
  assert.match(seen[0].query, /trialEndsAt/);
  assert.match(seen[0].query, /currentBillingCycle\s*\{\s*startTime\s+endTime/);
  assert.match(seen[0].url, /^https:\/\/partners\.shopify\.com\/123\/api\//);
  const legacy = await check(
    { ...base, items: [flat("lite", "10")] },
    { FEATURE_PLANS: "0" },
    seen,
  );
  assert.equal(seen[1].query, subscription);
  // Without the flag only the single $0 handle is recognised.
  assert.equal(legacy.allowed, false);
  assert.equal(legacy.tier, undefined);
  const free = await check(
    { ...base, items: [flat("free", "0")] },
    { FEATURE_PLANS: undefined },
  );
  assert.equal(free.allowed, true);
  assert.equal(free.tier, "free");
  assert.deepEqual(free.limits, { orders: 25, alerts: 100 });
  assert.equal(free.price, undefined);
  assert.equal(free.mode, "Free plan verified");
});

test("a trial, a scheduled change and a scheduled cancellation are reported, not acted on", async () => {
  const trial = await check({
    ...base,
    currentBillingCycle: null,
    trialEndsAt: "2099-01-15T00:00:00Z",
    items: [flat("lite", "10")],
  });
  assert.equal(trial.allowed, true);
  assert.deepEqual(trial.trial, { ends: Date.parse("2099-01-15T00:00:00Z") });
  assert.equal(trial.cycle, undefined);
  assert.equal(trial.started, undefined);
  assert.equal(trial.mode, "Lite plan trial verified");
  const past = await check({
    ...base,
    trialEndsAt: "2001-01-15T00:00:00Z",
    items: [flat("lite", "10")],
  });
  assert.equal(past.trial, undefined);
  const downgrade = await check({
    ...base,
    pendingUpdate: { items: [{ handle: "free" }] },
    items: [flat("pro", "29")],
  });
  assert.equal(downgrade.tier, "pro");
  assert.equal(downgrade.pending, "free");
  const odd = await check({
    ...base,
    pendingUpdate: { items: [{ handle: "mystery" }] },
    items: [flat("pro", "29")],
  });
  assert.equal(odd.pending, "unknown");
  const ending = await check({
    ...base,
    cancelAtEndOfCycle: true,
    items: [flat("lite", "10")],
  });
  assert.equal(ending.allowed, true);
  assert.equal(ending.ending, true);
  assert.equal(ending.ends, Date.parse(cycle.endTime));
  assert.match(ending.mode, /ends after this billing cycle/);
});

test("overage prices come from the subscription's meters, with billed usage as Shopify reports it", async () => {
  const plain = await check({ ...base, items: [flat("lite", "10")] });
  assert.deepEqual(plain.overage, { orders: 0.2, alerts: 0.01 });
  assert.equal(plain.reported, undefined);
  const metered = await check({
    ...base,
    items: [
      flat("lite", "10"),
      meter("preorder_order_overage", "0.25", {
        quantity: 4,
        cost: { amount: "1.00", currencyCode: "USD" },
      }),
      meter("restock_alert_overage", "0.02"),
    ],
  });
  assert.equal(metered.allowed, true);
  assert.deepEqual(metered.overage, { orders: 0.25, alerts: 0.02 });
  assert.deepEqual(metered.reported, { orders: { quantity: 4, cost: 1 } });
  for (const tier of ["free", "unlimited"])
    assert.equal(
      (
        await check({
          ...base,
          items: [flat(tier, tier === "free" ? "0" : "69")],
        })
      ).overage,
      undefined,
    );
});

test("anything that does not verify is refused without a plan link", async () => {
  const lite = flat("lite", "10");
  for (const sub of [
    { ...base, items: [] },
    { ...base, items: [lite, lite] },
    { ...base, items: [lite, flat("pro", "29")] },
    { ...base, items: [flat("gold", "99")] },
    { ...base, items: [flat("free", "5")] },
    { ...base, items: [flat("lite", [10])] },
    { ...base, items: [flat("lite", "-1")] },
    { ...base, items: [{ ...lite, price: { ...lite.price, active: false } }] },
    {
      ...base,
      items: [{ ...lite, price: { ...lite.price, currency: "EUR" } }],
    },
    {
      ...base,
      items: [{ ...lite, price: { ...lite.price, __typename: "TieredPrice" } }],
    },
    { ...base, items: [meter("preorder_order_overage", "0.2")] },
    {
      ...base,
      items: [
        lite,
        meter("preorder_order_overage", "0.2"),
        meter("preorder_order_overage", "0.2"),
      ],
    },
    { ...base, items: [lite, meter("unknown_meter", "0.2")] },
    { ...base, items: [lite, flat("preorder_order_overage", "1")] },
    { ...base, shop: { ...shop, id: "other" }, items: [lite] },
    {
      ...base,
      shop: { ...shop, myshopifyDomain: "x.myshopify.com" },
      items: [lite],
    },
    {
      ...base,
      items: [lite],
      currentBillingCycle: {
        startTime: "2000-01-01T00:00:00Z",
        endTime: "2000-02-01T00:00:00Z",
      },
    },
    {
      ...base,
      items: [lite],
      currentBillingCycle: {
        startTime: "2099-01-01T00:00:00Z",
        endTime: "2099-02-01T00:00:00Z",
      },
    },
    { ...base, items: null },
  ]) {
    const result = await check(sub);
    assert.equal(result.allowed, false, JSON.stringify(sub.items));
    assert.equal(result.url, undefined);
    assert.equal(result.tier, undefined);
    assert.equal(result.limits, undefined);
    assert.equal(tierAllows(result, "free"), false);
  }
  const none = await check(null);
  assert.equal(none.allowed, false);
  assert.match(none.mode, /Plan required/);
  assert.match(none.url, /pricing_plans$/);
});

test("missing state and bad configuration throw instead of granting a tier", async () => {
  await assert.rejects(check(undefined), /Billing error/);
  await assert.rejects(
    check(null, { PLAN_TIERS: "not json" }),
    /Billing configuration/,
  );
  await assert.rejects(
    check(null, { BETA_PLAN: "test", BETA_TIER: "gold" }),
    /Billing configuration/,
  );
  await assert.rejects(
    entitlement(
      { ...env },
      shop.myshopifyDomain,
      async () => ({ shop }),
      async () => Response.json({}, { status: 500 }),
    ),
    /Billing unavailable/,
  );
  await assert.rejects(
    entitlement({ NODE_ENV: "production" }, shop.myshopifyDomain),
    /Missing billing plan/,
  );
});

test("configured handles, prices and the beta tier are honoured", async () => {
  const options = {
    PLAN_TIERS: JSON.stringify({
      lite: { handle: "starter", orders: 150 },
      meters: { orders: "extra_orders" },
    }),
  };
  const starter = await check(
    { ...base, items: [flat("starter", "12")] },
    options,
  );
  assert.equal(starter.tier, "lite");
  assert.deepEqual(starter.limits, { orders: 150, alerts: 1000 });
  assert.equal(
    (await check({ ...base, items: [flat("lite", "10")] }, options)).allowed,
    false,
  );
  const beta = { BETA_PLAN: "test", BETA_TIER: "pro" };
  const pilot = await check({ ...base, items: [flat("test", "0")] }, beta);
  assert.equal(pilot.tier, "pro");
  assert.equal(pilot.price, 0);
  const legacy = await check(
    { ...base, items: [flat("test", "0")] },
    { ...beta, FEATURE_PLANS: "0" },
  );
  assert.equal(legacy.tier, "pro");
  assert.deepEqual(legacy.limits, { orders: 400, alerts: 3000 });
  assert.equal(legacy.mode, "Free beta verified");
  // A handle named "free" is always the free tier.
  assert.equal(
    (await check({ ...base, items: [flat("free", "0")] }, { BETA_TIER: "pro" }))
      .tier,
    "free",
  );
  const dev = await entitlement({}, shop.myshopifyDomain);
  assert.deepEqual(dev, {
    allowed: true,
    mode: "Unmetered development",
    tier: "unlimited",
    limits: { orders: null, alerts: null },
  });
});
