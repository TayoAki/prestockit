import test from "node:test";
import assert from "node:assert/strict";
import { entitlement } from "./billing.js";

const env = {
  PARTNER_ID: "123",
  PARTNER_TOKEN: "fixture",
  APP_ID: "456",
  APP_HANDLE: "prestockit",
  BETA_PLAN: "free",
};
const shop = {
  id: "gid://shopify/Shop/11",
  myshopifyDomain: "qa.myshopify.com",
};
const valid = {
  shop,
  items: [
    { handle: "free", price: { active: true, amount: "0.0", currency: "USD" } },
  ],
  cancelAtEndOfCycle: true,
  currentBillingCycle: {
    startTime: "2020-03-01T12:00:00Z",
    endTime: "2099-03-31T12:00:00Z",
  },
};

function check(activeSubscription, options = {}) {
  return entitlement(
    { ...env, ...options },
    shop.myshopifyDomain,
    async () => ({ shop }),
    async (_, { body }) => {
      const { query } = JSON.parse(body);
      assert.match(query, /currentBillingCycle\s*\{\s*startTime\s+endTime/);
      return Response.json({ data: { activeSubscription } });
    },
  );
}

test("PS-01-05 plan cycle dates come from the shop-bound subscription only", async () => {
  const renewal = await check(valid);
  assert.equal(renewal.allowed, true);
  assert.equal(
    renewal.started,
    Date.parse(valid.currentBillingCycle.startTime),
  );
  assert.equal(renewal.ends, Date.parse(valid.currentBillingCycle.endTime));
  assert.equal(
    (await check({ ...valid, cancelAtEndOfCycle: false })).ends,
    undefined,
  );
  const trial = await check({ ...valid, currentBillingCycle: null });
  assert.equal(trial.started, undefined);
  assert.equal(trial.ends, undefined);
  assert.equal((await check(null)).allowed, false);
  for (const sub of [
    { ...valid, shop: { ...shop, id: "other" } },
    { ...valid, items: [...valid.items, ...valid.items] },
    {
      ...valid,
      currentBillingCycle: {
        startTime: "2099-01-01T12:00:00Z",
        endTime: "2099-01-31T12:00:00Z",
      },
    },
    {
      ...valid,
      items: [
        { ...valid.items[0], price: { ...valid.items[0].price, amount: [0] } },
      ],
    },
    { ...valid, items: [{ ...valid.items[0], handle: "shopify-test" }] },
    {
      ...valid,
      currentBillingCycle: {
        startTime: "2000-01-01T00:00:00Z",
        endTime: "2000-02-01T00:00:00Z",
      },
    },
  ]) {
    const result = await check(sub);
    assert.equal(result.allowed, false);
    assert.equal(result.url, undefined);
    assert.equal(result.started, undefined);
    assert.equal(result.ends, undefined);
  }
});

test("PS-15-07 missing billing state is never presented as a new subscription", async () => {
  await assert.rejects(check(undefined), /Billing error/);
  await assert.rejects(
    check(null, { APP_HANDLE: ".." }),
    /Billing configuration/,
  );
  await assert.rejects(
    check(null, { APP_HANDLE: "other/plan" }),
    /Billing configuration/,
  );
});

test("without the plan tiers only the plan's current price is verified", async () => {
  // Partner API, Price.active: "False if the product has been updated to a
  // different price". With FEATURE_PLANS unset the check is what it was
  // before the tiers existed: the price must say it is the current one. The
  // tiered branch accepts an earlier price (features/plans/entitlement.test.mjs).
  const priced = (price) => ({
    ...valid,
    items: [{ handle: "free", price: { ...valid.items[0].price, ...price } }],
  });
  assert.equal((await check(priced({ active: true }))).allowed, true);
  for (const active of [false, undefined, null, "true", 1])
    assert.equal((await check(priced({ active }))).allowed, false);
  // Every other check still decides: a paid amount or another handle.
  assert.equal(
    (await check(priced({ active: false, amount: "5.0" }))).allowed,
    false,
  );
  assert.equal(
    (
      await check({
        ...valid,
        items: [{ ...valid.items[0], handle: "other" }],
      })
    ).allowed,
    false,
  );
});
