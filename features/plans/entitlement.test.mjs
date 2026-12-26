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
// Fixtures follow the Partner API 2026-10 reference (read 2026-12-26):
// https://shopify.dev/docs/api/partner/2026-10/active-subscription and the
// ActiveSubscription, SubscriptionItem, Price, FlatRatePrice, TieredPrice,
// PriceTier, SubscriptionDiscount, Usage, BillingCycle and PendingUpdate
// object pages. A usage meter is its own item whose handle is the event
// handle ("the plan or event handle"), with a TieredPrice and `usage`.
const flat = (handle, amount, discount = null) => ({
  handle,
  price: { __typename: "FlatRatePrice", active: true, currency: "USD", amount },
  discount,
  usage: null,
});
const next = (handle, amount) => ({
  handle,
  price: { __typename: "FlatRatePrice", amount },
});
const meter = (handle, amountPerUnit, usage = null) => ({
  handle,
  price: {
    __typename: "TieredPrice",
    active: true,
    currency: "USD",
    tiersMode: "GRADUATED",
    // PriceTier.amount and amountPerUnit are non-null Decimals (strings).
    tiers: [{ upTo: null, amountPerUnit, amount: "0.00" }],
  },
  discount: null,
  usage,
});
const cycle = {
  startTime: "2020-03-01T12:00:00Z",
  endTime: "2099-03-31T12:00:00Z",
};
const base = {
  shop,
  billingPeriod: "EVERY_30_DAYS",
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
    pendingUpdate: {
      billingPeriod: "EVERY_30_DAYS",
      items: [next("free", "0")],
    },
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
  // Without the meter Shopify bills nothing, so no overage is offered: the
  // configured price is never shown as if it were charged.
  const plain = await check({ ...base, items: [flat("lite", "10")] });
  assert.equal(plain.allowed, true);
  assert.equal(plain.overage, undefined);
  assert.equal(plain.reported, undefined);
  // One meter only: overage for that kind only.
  const half = await check({
    ...base,
    items: [flat("lite", "10"), meter("restock_alert_overage", "0.02")],
  });
  assert.deepEqual(half.overage, { alerts: 0.02 });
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

test("overage is offered only for a meter with one flat rate", async () => {
  const shaped = (tiers) => ({
    ...meter("preorder_order_overage", "0.25"),
    price: {
      __typename: "TieredPrice",
      active: true,
      currency: "USD",
      tiersMode: "GRADUATED",
      tiers,
    },
  });
  for (const tiers of [
    // Graduated: two prices.
    [
      { upTo: 100, amountPerUnit: "0.25", amount: "0.00" },
      { upTo: null, amountPerUnit: "0.10", amount: "0.00" },
    ],
    // Included units: the first tier is free.
    [
      { upTo: 50, amountPerUnit: "0.00", amount: "0.00" },
      { upTo: null, amountPerUnit: "0.25", amount: "0.00" },
    ],
    // A bounded single tier, a fixed amount, a free or malformed unit price.
    [{ upTo: 100, amountPerUnit: "0.25", amount: "0.00" }],
    [{ upTo: null, amountPerUnit: "0.25", amount: "5.00" }],
    [{ upTo: null, amountPerUnit: "0.00", amount: "0.00" }],
    [{ upTo: null, amountPerUnit: "-1", amount: "0.00" }],
    [{ amountPerUnit: "0.25", amount: "0.00" }],
    [],
    null,
  ]) {
    const plan = await check({
      ...base,
      items: [
        flat("lite", "10"),
        shaped(tiers),
        meter("restock_alert_overage", "0.02"),
      ],
    });
    // The plan itself still verifies. Only the unprovable kind is left out.
    assert.equal(plan.allowed, true, JSON.stringify(tiers));
    assert.deepEqual(plan.overage, { alerts: 0.02 }, JSON.stringify(tiers));
  }
});

test("a subscriber still on a plan's earlier price keeps the plan, at the price they pay", async () => {
  // Partner API, Price.active: "False if the product has been updated to a
  // different price". The owner raised Lite from 10 to 12; this shop still
  // pays 10 and must not be told "New preorders are disabled".
  const old = flat("lite", "10");
  old.price.active = false;
  const kept = await check({ ...base, items: [old] });
  assert.equal(kept.allowed, true);
  assert.equal(kept.tier, "lite");
  assert.equal(kept.price, 10);
  assert.equal(kept.charge.plan, 10);
  const oldMeter = meter("preorder_order_overage", "0.25");
  oldMeter.price.active = false;
  const metered = await check({ ...base, items: [old, oldMeter] });
  assert.equal(metered.allowed, true);
  assert.deepEqual(metered.overage, { orders: 0.25 });
  // Still fail-closed for an answer that does not say, and for a plan that
  // is wrong in any other way.
  for (const active of [undefined, null, "true", 1, 0]) {
    const item = flat("lite", "10");
    item.price.active = active;
    assert.equal(
      (await check({ ...base, items: [item] })).allowed,
      false,
      String(active),
    );
  }
  for (const item of [flat("gold", "99"), flat("free", "5")]) {
    item.price.active = false;
    assert.equal((await check({ ...base, items: [item] })).allowed, false);
  }
  const euro = flat("lite", "10");
  euro.price.active = false;
  euro.price.currency = "EUR";
  assert.equal((await check({ ...base, items: [euro] })).allowed, false);
});

test("the scheduled plan is read past a usage meter listed first", async () => {
  const first = await check({
    ...base,
    pendingUpdate: {
      billingPeriod: "EVERY_30_DAYS",
      items: [{ handle: "preorder_order_overage" }, next("lite", "10")],
    },
    items: [flat("pro", "29")],
  });
  assert.equal(first.pending, "lite");
  const none = await check({
    ...base,
    pendingUpdate: {
      billingPeriod: "EVERY_30_DAYS",
      items: [{ handle: "preorder_order_overage" }],
    },
    items: [flat("pro", "29")],
  });
  assert.equal(none.pending, "unknown");
  assert.equal(
    (await check({ ...base, pendingUpdate: {}, items: [flat("pro", "29")] }))
      .pending,
    "unknown",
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
    {
      ...base,
      items: [{ ...lite, price: { ...lite.price, active: undefined } }],
    },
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

test("the tiered query asks for everything the next charge depends on", () => {
  for (const field of [
    "billingPeriod",
    "discount{amount percentage originalDiscountCycles remainingDiscountCycles discountEndsAt}",
    "pendingUpdate{billingPeriod items{handle price{__typename ... on FlatRatePrice{amount}}}}",
  ])
    assert.ok(tieredSubscription.includes(field), field);
});

test("the plan part of the next charge is the list price only when nothing changes it", async () => {
  const charge = async (patch, item = flat("pro", "29")) =>
    (await check({ ...base, items: [item], ...patch })).charge;
  const end = cycle.endTime;
  assert.deepEqual(await charge({}), { plan: 29 });
  assert.equal(
    (await check({ ...base, items: [flat("pro", "29")] })).billingPeriod,
    "EVERY_30_DAYS",
  );
  // The list price stays in `price`: only `charge` carries the discount.
  const discounted = await check({
    ...base,
    items: [
      flat("pro", "29", {
        amount: "9.00",
        percentage: null,
        originalDiscountCycles: null,
        remainingDiscountCycles: null,
        discountEndsAt: null,
      }),
    ],
  });
  assert.equal(discounted.price, 29);
  assert.deepEqual(discounted.charge, { plan: 20, discounted: true });

  const off = (patch) =>
    flat("pro", "29", {
      amount: null,
      percentage: null,
      originalDiscountCycles: 3,
      remainingDiscountCycles: 3,
      discountEndsAt: null,
      ...patch,
    });
  const known = [
    // A percentage, as a fraction or as a percentage.
    [off({ percentage: 0.2 }), { plan: 23.2, discounted: true }],
    [off({ percentage: 20 }), { plan: 23.2, discounted: true }],
    [off({ percentage: 100 }), { plan: 0, discounted: true }],
    // A fixed amount never makes the charge negative.
    [off({ amount: "40" }), { plan: 0, discounted: true }],
    // Used up, or ending before the charge: the list price.
    [off({ amount: "9", remainingDiscountCycles: 0 }), { plan: 29 }],
    [
      off({
        amount: "9",
        remainingDiscountCycles: 1,
        discountEndsAt: "2099-03-30T00:00:00Z",
      }),
      { plan: 29 },
    ],
    // Ending after the charge: discounted, whatever the cycle count says.
    [
      off({
        amount: "9",
        remainingDiscountCycles: 1,
        discountEndsAt: "2099-04-30T12:00:00Z",
      }),
      { plan: 20, discounted: true },
    ],
  ];
  for (const [item, expected] of known)
    assert.deepEqual(await charge({}, item), expected, JSON.stringify(item));

  const unknown = [
    // One cycle left: the reference does not say if that is this one.
    off({ amount: "9", remainingDiscountCycles: 1 }),
    off({ amount: "9", discountEndsAt: end }),
    off({ amount: "9", remainingDiscountCycles: null }),
    off({ amount: "9", remainingDiscountCycles: -1 }),
    off({ amount: "9", discountEndsAt: "soon" }),
    // Neither or both kinds of discount, or a value of unknown scale.
    off({}),
    off({ amount: "9", percentage: 0.2 }),
    off({ percentage: 1 }),
    off({ percentage: 150 }),
    off({ percentage: -5 }),
    off({ percentage: "20" }),
    off({ amount: "nine" }),
    // A fraction of a cent: Shopify's rounding is not documented.
    off({ percentage: 0.333 }),
    // The field is missing altogether.
    { ...flat("pro", "29"), discount: undefined },
    flat("pro", "29", "half"),
  ];
  for (const item of unknown)
    assert.deepEqual(
      await charge({}, item),
      { plan: null, reason: "discount" },
      JSON.stringify(item),
    );

  // A scheduled change: the new plan's own price.
  assert.deepEqual(
    await charge({
      pendingUpdate: {
        billingPeriod: "EVERY_30_DAYS",
        items: [next("lite", "10"), { handle: "preorder_order_overage" }],
      },
    }),
    { plan: 10, pending: "lite" },
  );
  assert.deepEqual(
    await charge({
      pendingUpdate: {
        billingPeriod: "EVERY_30_DAYS",
        items: [next("free", "0")],
      },
    }),
    { plan: 0, pending: "free" },
  );
  for (const pendingUpdate of [
    { billingPeriod: "EVERY_30_DAYS", items: [{ handle: "lite" }] },
    { billingPeriod: "EVERY_30_DAYS", items: [next("mystery", "10")] },
    { billingPeriod: "EVERY_30_DAYS", items: [next("lite", "ten")] },
    {
      billingPeriod: "EVERY_30_DAYS",
      items: [next("lite", "10"), next("pro", "29")],
    },
    { billingPeriod: "ANNUAL", items: [next("lite", "100")] },
    { items: [next("lite", "10")] },
    { billingPeriod: "EVERY_30_DAYS" },
  ])
    assert.deepEqual(
      await charge({ pendingUpdate }),
      { plan: null, reason: "pending" },
      JSON.stringify(pendingUpdate),
    );
  // Shopify does not say whether a discount follows a plan change.
  assert.deepEqual(
    await charge(
      {
        pendingUpdate: {
          billingPeriod: "EVERY_30_DAYS",
          items: [next("lite", "10")],
        },
      },
      off({ amount: "9" }),
    ),
    { plan: null, reason: "discount" },
  );

  // A plan not billed every 30 days is not charged at each cycle end.
  for (const billingPeriod of ["ANNUAL", undefined, null])
    assert.deepEqual(await charge({ billingPeriod }), {
      plan: null,
      reason: "period",
    });
  const yearly = await check({
    ...base,
    billingPeriod: "ANNUAL",
    items: [flat("pro", "290")],
  });
  assert.equal(yearly.allowed, true);
  assert.equal(yearly.price, 290);
  assert.equal(yearly.billingPeriod, "ANNUAL");

  // During a trial the first charge falls at the trial's end, and a discount
  // with one cycle left covers it.
  const trial = {
    currentBillingCycle: null,
    trialEndsAt: "2099-01-15T00:00:00Z",
  };
  assert.deepEqual(await charge(trial), { plan: 29 });
  assert.deepEqual(
    await charge(trial, off({ amount: "9", remainingDiscountCycles: 1 })),
    { plan: 20, discounted: true },
  );
  assert.deepEqual(
    await charge(
      trial,
      off({ amount: "9", discountEndsAt: "2099-01-10T00:00:00Z" }),
    ),
    { plan: 29 },
  );
});

test("both queries select only fields the Partner API 2026-10 reference documents", () => {
  // Field names per type, copied from the 2026-10 reference pages.
  const documented = new Set([
    // ActiveSubscription
    "activeSubscription",
    "app",
    "billingPeriod",
    "cancelAtEndOfCycle",
    "currentBillingCycle",
    "items",
    "legacySubscriptionId",
    "pendingUpdate",
    "shop",
    "trialEndsAt",
    // BillingCycle
    "startTime",
    "endTime",
    // ShopReference
    "id",
    "myshopifyDomain",
    // SubscriptionItem
    "description",
    "discount",
    "handle",
    "price",
    "usage",
    // Price, FlatRatePrice, TieredPrice, PriceTier
    "__typename",
    "active",
    "currency",
    "amount",
    "tiersMode",
    "tiers",
    "upTo",
    "amountPerUnit",
    // SubscriptionDiscount
    "percentage",
    "originalDiscountCycles",
    "remainingDiscountCycles",
    "discountEndsAt",
    // Usage, Money
    "quantity",
    "cost",
    "currencyCode",
  ]);
  for (const query of [subscription, tieredSubscription]) {
    assert.match(query, /^query \w+\(\$appId:ID!,\$shopId:ID!\)/);
    assert.match(query, /activeSubscription\(appId:\$appId,shopId:\$shopId\)/);
    assert.doesNotMatch(query, /mutation/);
    const body = query
      .slice(query.indexOf("{"))
      .replace(/\(appId:\$appId,shopId:\$shopId\)/, "")
      .replace(/\.\.\. on (FlatRatePrice|TieredPrice)/g, "");
    for (const [name] of body.matchAll(/[A-Za-z_]+/g))
      assert.ok(documented.has(name), "undocumented field: " + name);
  }
  // `active` and `currency` are on the Price interface. `amount` is only on
  // FlatRatePrice and `tiers` only on TieredPrice, so both need a fragment.
  assert.match(
    tieredSubscription,
    /price\{__typename active currency \.\.\. on FlatRatePrice\{amount\} \.\.\. on TieredPrice\{tiersMode tiers\{upTo amountPerUnit amount\}\}\}/,
  );
});

test("the reference's own example response verifies, and a trial is a null cycle with trialEndsAt", async () => {
  // The example from the 2026-10 "Active subscription" page, with only the
  // shop made to match and the cycle moved around today. `description` and
  // `legacySubscriptionId` are not requested by billing.js.
  const now = Date.now();
  const day = 86400000;
  const example = {
    shop,
    billingPeriod: "EVERY_30_DAYS",
    cancelAtEndOfCycle: false,
    trialEndsAt: null,
    currentBillingCycle: {
      startTime: new Date(now - 10 * day).toISOString().replace(".000", ""),
      endTime: new Date(now + 20 * day).toISOString().replace(".000", ""),
    },
    items: [
      {
        handle: "pro_plan",
        price: {
          __typename: "FlatRatePrice",
          active: true,
          currency: "USD",
          amount: "29.00",
        },
        discount: null,
        usage: null,
      },
    ],
    pendingUpdate: null,
  };
  const options = {
    PLAN_TIERS: JSON.stringify({ pro: { handle: "pro_plan" } }),
  };
  const result = await check(example, options);
  assert.equal(result.allowed, true);
  assert.equal(result.tier, "pro");
  assert.equal(result.price, 29);
  assert.equal(result.trial, undefined);
  assert.deepEqual(result.charge, { plan: 29 });
  assert.equal(result.cycle.end - result.cycle.start, 30 * day);
  // "While a subscription is in its trial period, currentBillingCycle is
  // null and trialEndsAt is set to the end of the trial."
  const ends = new Date(now + 14 * day).toISOString();
  const trial = await check(
    { ...example, currentBillingCycle: null, trialEndsAt: ends },
    options,
  );
  assert.equal(trial.allowed, true);
  assert.deepEqual(trial.trial, { ends: Date.parse(ends) });
  assert.equal(trial.cycle, undefined);
  // No contract: null, which is "choose a plan", never an error.
  const none = await check(null, options);
  assert.equal(none.allowed, false);
  assert.match(none.mode, /Plan required/);
});
