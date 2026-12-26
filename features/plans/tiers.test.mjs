import test from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITIES,
  TIERS,
  TIER_ORDER,
  capabilityTier,
  estimate,
  tierAllows,
  tiersFor,
} from "./tiers.js";

test("plan tiers carry the included monthly amounts and prices", () => {
  assert.deepEqual(TIER_ORDER, ["free", "lite", "pro", "unlimited"]);
  assert.deepEqual(
    TIER_ORDER.map((tier) => [
      TIERS[tier].price,
      TIERS[tier].orders,
      TIERS[tier].alerts,
    ]),
    [
      [0, 25, 100],
      [10, 100, 1000],
      [29, 400, 3000],
      [69, null, null],
    ],
  );
  assert.equal(TIERS.free.overage, null);
  assert.equal(TIERS.free.trialDays, 0);
  assert.equal(TIERS.lite.trialDays, 14);
  assert.throws(() => {
    TIERS.free.orders = 1;
  }, TypeError);
});

test("tierAllows is fail-closed and ordered", () => {
  const on = (tier) => ({ allowed: true, tier });
  assert.equal(tierAllows(on("lite"), "free"), true);
  assert.equal(tierAllows(on("lite"), "lite"), true);
  assert.equal(tierAllows(on("lite"), "pro"), false);
  assert.equal(tierAllows(on("unlimited"), "pro"), true);
  for (const refused of [
    undefined,
    null,
    {},
    { allowed: false, tier: "unlimited" },
    { allowed: "true", tier: "unlimited" },
    { allowed: true },
    { allowed: true, tier: "enterprise" },
  ])
    assert.equal(tierAllows(refused, "free"), false);
  assert.throws(() => tierAllows(on("pro"), "gold"), /Unknown plan tier/);
});

test("PLAN_TIERS overrides prices, limits, handles and meters, and a bad override stops billing", () => {
  assert.equal(tiersFor({}).tiers, TIERS);
  const { tiers, meters } = tiersFor({
    PLAN_TIERS: JSON.stringify({
      lite: { price: 12, orders: 150, handle: "starter" },
      pro: { overage: null },
      free: { alerts: 30 },
      meters: { orders: "extra_orders" },
    }),
  });
  assert.equal(tiers.lite.price, 12);
  assert.equal(tiers.lite.orders, 150);
  assert.equal(tiers.lite.handle, "starter");
  assert.equal(tiers.lite.alerts, 1000);
  assert.equal(tiers.pro.overage, null);
  assert.equal(tiers.free.alerts, 30);
  assert.equal(meters.orders, "extra_orders");
  assert.equal(meters.alerts, "restock_alert_overage");
  for (const bad of [
    "{",
    '{"gold":{}}',
    '{"lite":{"price":-1}}',
    '{"free":{"price":5}}',
    '{"lite":{"handle":"pro"}}',
    '{"lite":{"orders":1.5}}',
    '{"meters":{"orders":"restock_alert_overage"}}',
  ])
    assert.throws(() => tiersFor({ PLAN_TIERS: bad }), /Billing configuration/);
});

test("every gated capability names a real tier and all three languages", () => {
  const keys = new Set();
  for (const row of CAPABILITIES) {
    assert.ok(TIER_ORDER.includes(row.tier));
    assert.ok(!keys.has(row.key));
    keys.add(row.key);
    for (const language of ["en", "fr", "es"]) assert.ok(row[language]);
  }
  assert.equal(capabilityTier("preorders"), "free");
  // Translations and sender identity are not held back for a paid tier.
  assert.equal(capabilityTier("translations"), "free");
  assert.equal(capabilityTier("sender_identity"), "free");
  assert.equal(capabilityTier("overage"), "lite");
  assert.throws(() => capabilityTier("nope"), /Unknown capability/);
});

test("estimate gives the total monthly cost of a tier without rounding drift", () => {
  assert.deepEqual(estimate("lite", { orders: 80, alerts: 900 }), {
    price: 10,
    overage: 0,
    total: 10,
  });
  assert.deepEqual(estimate("lite", { orders: 112, alerts: 1003 }), {
    price: 10,
    overage: 2.43,
    total: 12.43,
  });
  assert.deepEqual(estimate("free", { orders: 26, alerts: 0 }), {
    price: 0,
    overage: null,
    total: null,
  });
  assert.equal(estimate("unlimited", { orders: 1e6, alerts: 1e6 }).total, 69);
});
