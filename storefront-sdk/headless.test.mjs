import { test } from "node:test";
import assert from "node:assert/strict";
import { readHeadlessPreorder } from "./headless.js";

const target = {
  shopId: "gid://shopify/Shop/4",
  productId: "gid://shopify/Product/51",
  variantId: "gid://shopify/ProductVariant/900719925474099934",
  country: "CA",
  currencyCode: "CAD",
};
const shopDomain = "fixture.myshopify.com";
const plan = "gid://shopify/SellingPlan/26";
const endpoint = "https://" + shopDomain + "/api/2026-10/graphql.json";
const money = (amount) => ({ amount, currencyCode: "CAD" });
function binding() {
  const now = Date.now();
  return {
    ...target,
    shopDomain,
    mode: "preorder",
    sellingPlanId: plan,
    expectedShipDate: "2099-11-30",
    verifiedAt: now - 100,
    expiresAt: now + 24000,
  };
}
function result() {
  return {
    headers: new Headers({ "x-shopify-api-version": "2026-10" }),
    data: {
      shop: { id: target.shopId },
      localization: { country: { isoCode: "CA" } },
      variant: {
        __typename: "ProductVariant",
        id: target.variantId,
        availableForSale: true,
        currentlyNotInStock: true,
        requiresComponents: false,
        product: {
          id: target.productId,
          requiresSellingPlan: true,
          availableForSale: true,
        },
        price: money("123.40"),
        sellingPlanAllocations: {
          pageInfo: { hasNextPage: false, hasPreviousPage: false },
          nodes: [
            {
              checkoutChargeAmount: money("123.4"),
              remainingBalanceChargeAmount: money("0.00"),
              sellingPlan: {
                id: plan,
                recurringDeliveries: false,
                deliveryPolicy: null,
                billingPolicy: null,
                checkoutCharge: {
                  type: "PERCENTAGE",
                  value: {
                    __typename: "SellingPlanCheckoutChargePercentageValue",
                    percentage: 100,
                  },
                },
              },
            },
          ],
        },
      },
    },
  };
}
function setup() {
  const calls = [];
  const reply = result();
  const client = {
    apiUrl: endpoint,
    locale: { country: "CA" },
    graphql: async (...args) => {
      calls.push(args);
      return reply;
    },
  };
  const variant = reply.data.variant;
  const allocation = variant.sellingPlanAllocations.nodes[0];
  const approved = binding();
  return {
    client,
    reply,
    variant,
    allocation,
    approved,
    calls,
    run: () => readHeadlessPreorder(client, target, approved),
  };
}
test("PS-06-23 headless display uses the approved date, exact allocation and checkout charge with no cart or label query", async () => {
  const { run, approved, calls, allocation } = setup();
  allocation.sellingPlan.name = "Preorder · ships 2088-04-13";
  const display = await run();
  assert.deepEqual(display, {
    mode: "preorder",
    productId: target.productId,
    variantId: target.variantId,
    country: "CA",
    checkoutCharge: money("123.4"),
    expectedShipDate: approved.expectedShipDate,
    expiresAt: approved.expiresAt,
  });
  assert.equal(calls.length, 1);
  const [[query, opts]] = calls;
  assert.match(query, /query PreStockIt/);
  assert.match(query, /sellingPlanAllocations\(first:\s*2\)/);
  assert.doesNotMatch(query, /mutation|\bname\b|\bcart\b|customer|token/i);
  assert.ok(!query.includes(target.variantId));
  assert.deepEqual(opts.variables, {
    country: "CA",
    variantId: target.variantId,
  });
  assert.equal(opts.cache, undefined);
  assert.ok(opts.signal instanceof AbortSignal);
});
test("PS-06-23 missing, stale, cross-shop or incompatible trusted bindings do not issue a read", async () => {
  for (const patch of [
    { mode: "native" },
    { mode: undefined },
    { shopDomain: "other.myshopify.com" },
    { shopDomain: "fixture.myshopify.com/a" },
    { shopId: "gid://shopify/Shop/2" },
    { productId: "gid://shopify/Product/6" },
    { variantId: "gid://shopify/ProductVariant/4" },
    { country: "US" },
    { currencyCode: "USD" },
    { sellingPlanId: "gid://shopify/Product/1" },
    { sellingPlanId: 26 },
    { expectedShipDate: "2099-02-29" },
    { expectedShipDate: "2000-03-01" },
    { expectedShipDate: undefined },
    { verifiedAt: Date.now() + 9000 },
    { verifiedAt: NaN },
    { expiresAt: Date.now() - 10 },
    { expiresAt: Date.now() + 60000 },
  ]) {
    const { client, calls, approved } = setup();
    assert.equal(
      await readHeadlessPreorder(client, target, { ...approved, ...patch }),
      null,
    );
    assert.equal(calls.length, 0);
  }
  const { client, calls, approved } = setup();
  assert.equal(await readHeadlessPreorder(client, target, null), null);
  assert.equal(
    await readHeadlessPreorder(client, { ...target, variantId: 12 }, approved),
    null,
  );
  client.apiUrl = endpoint.replace("2026-10", "unstable");
  assert.equal(await readHeadlessPreorder(client, target, approved), null);
  assert.equal(calls.length, 0);
});
test("PS-07-04 partial responses, wrong targets, recurring or ambiguous allocations never imply preorder support", async () => {
  for (const change of [
    (x) => (x.reply.errors = [{ message: "denied" }]),
    (x) => x.reply.headers.delete("X-Shopify-API-Version"),
    (x) => x.reply.headers.set("X-Shopify-API-Version", "2027-01"),
    (x) => x.reply.headers.set("Age", "20"),
    (x) => (x.reply.data.shop.id = "gid://shopify/Shop/44"),
    (x) => (x.reply.data.localization.country.isoCode = "US"),
    (x) => (x.reply.data.variant = null),
    (x) => (x.variant.id = "gid://shopify/ProductVariant/900719925474099935"),
    (x) => (x.variant.__typename = "Product"),
    (x) => (x.variant.product.id = "gid://shopify/Product/52"),
    (x) => (x.variant.product.availableForSale = false),
    (x) => (x.variant.product.requiresSellingPlan = false),
    (x) => (x.variant.availableForSale = false),
    (x) => (x.variant.currentlyNotInStock = false),
    (x) => (x.variant.requiresComponents = true),
    (x) => (x.variant.sellingPlanAllocations.pageInfo.hasNextPage = true),
    (x) => (x.variant.sellingPlanAllocations.pageInfo.hasPreviousPage = true),
    (x) => x.variant.sellingPlanAllocations.nodes.push(x.allocation),
    (x) => (x.variant.sellingPlanAllocations.nodes = []),
    (x) => (x.allocation.sellingPlan.id = "gid://shopify/SellingPlan/27"),
    (x) => (x.allocation.sellingPlan.recurringDeliveries = true),
    (x) =>
      (x.allocation.sellingPlan.deliveryPolicy = {
        __typename: "SellingPlanRecurringDeliveryPolicy",
      }),
    (x) =>
      (x.allocation.sellingPlan.billingPolicy = {
        __typename: "SellingPlanRecurringBillingPolicy",
      }),
    (x) => (x.allocation.sellingPlan.checkoutCharge.type = "PRICE"),
    (x) =>
      (x.allocation.sellingPlan.checkoutCharge.value.__typename = "MoneyV2"),
    (x) => (x.allocation.sellingPlan.checkoutCharge.value.percentage = 50),
  ]) {
    const x = setup();
    change(x);
    assert.equal(await x.run(), null, change.toString());
  }
});
test("PS-06-23 exact money validation rejects residual debt, floats, negative values and inconsistent currencies", async () => {
  for (const change of [
    (x) => (x.allocation.remainingBalanceChargeAmount.amount = "0.00000000001"),
    (x) => (x.allocation.remainingBalanceChargeAmount.amount = "-0"),
    (x) => (x.allocation.remainingBalanceChargeAmount.currencyCode = "USD"),
    (x) => (x.allocation.checkoutChargeAmount.currencyCode = "USD"),
    (x) => (x.variant.price.currencyCode = "USD"),
    (x) => (x.variant.price.amount = "123.400000000000000001"),
    (x) => (x.allocation.checkoutChargeAmount.amount = 123.4),
    (x) => {
      x.variant.price.amount = x.allocation.checkoutChargeAmount.amount =
        "0.00";
    },
    (x) => {
      x.variant.price.amount = x.allocation.checkoutChargeAmount.amount = "1e3";
    },
    (x) => {
      x.variant.price.amount = x.allocation.checkoutChargeAmount.amount =
        "-0.01";
    },
  ]) {
    const x = setup();
    change(x);
    assert.equal(await x.run(), null, change.toString());
  }
});
test("PS-06-23 no stale result across a late response, changed binding or client failure", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = setup();
  first.client.graphql = async () => {
    now = first.approved.expiresAt;
    return first.reply;
  };
  assert.equal(await first.run(), null);
  const second = setup();
  second.client.graphql = async () => {
    second.approved.mode = "blocked";
    return second.reply;
  };
  assert.equal(await second.run(), null);
  const third = setup();
  third.client.graphql = async () => {
    throw Error("private transport detail");
  };
  assert.equal(await third.run(), null);
});

// A deposit plan as features/deposits publishes it: half today, half later.
function depositSetup(
  text = "Deposit today, balance later, balance due 2099-10-01",
) {
  const x = setup();
  x.allocation.checkoutChargeAmount = money("61.70");
  x.allocation.remainingBalanceChargeAmount = money("61.7");
  x.allocation.sellingPlan.description = text;
  x.allocation.sellingPlan.checkoutCharge.value.percentage = 50;
  return x;
}
test("a deposit plan is displayed with the deposit, the balance and the day it is charged", async () => {
  const dated = depositSetup();
  assert.deepEqual(await dated.run(), {
    mode: "preorder",
    productId: target.productId,
    variantId: target.variantId,
    country: "CA",
    checkoutCharge: money("61.70"),
    remainingBalance: { ...money("61.7"), when: "date", dueDate: "2099-10-01" },
    expectedShipDate: dated.approved.expectedShipDate,
    expiresAt: dated.approved.expiresAt,
  });
  assert.match(dated.calls[0][0], /sellingPlan \{\s*id\s*description/);
  assert.doesNotMatch(
    dated.calls[0][0],
    /mutation|\bname\b|\bcart\b|customer|token/i,
  );
  const shipping = depositSetup(
    "Deposit today, balance at shipping, balance due 2099-11-30",
  );
  assert.deepEqual((await shipping.run()).remainingBalance, {
    ...money("61.7"),
    when: "shipping",
    dueDate: "2099-11-30",
  });
  // A fixed deposit amount.
  const fixed = depositSetup();
  fixed.allocation.checkoutChargeAmount = money("20.00");
  fixed.allocation.remainingBalanceChargeAmount = money("103.40");
  fixed.allocation.sellingPlan.checkoutCharge = {
    type: "PRICE",
    value: { __typename: "MoneyV2", amount: "20.0", currencyCode: "CAD" },
  };
  const display = await fixed.run();
  assert.deepEqual(display.checkoutCharge, money("20.00"));
  assert.equal(display.remainingBalance.amount, "103.40");
  // A plan paid in full never carries a balance.
  assert.equal("remainingBalance" in (await setup().run()), false);
});
test("a deposit plan without exact amounts or a readable balance date is not displayed", async () => {
  for (const change of [
    // No date, another wording, a date that does not exist, extra text.
    (x) => (x.allocation.sellingPlan.description = null),
    (x) => (x.allocation.sellingPlan.description = undefined),
    (x) =>
      (x.allocation.sellingPlan.description =
        "Preorder price, paid in full today"),
    (x) =>
      (x.allocation.sellingPlan.description =
        "Deposit today, balance later, balance due 2099-02-30"),
    (x) =>
      (x.allocation.sellingPlan.description =
        "Deposit today, balance later, balance due 2099-10-01 or never"),
    (x) => (x.allocation.sellingPlan.description = "balance due 2099-10-01"),
    (x) =>
      (x.allocation.sellingPlan.description = [
        "Deposit today, balance later, balance due 2099-10-01",
      ]),
    (x) =>
      (x.allocation.sellingPlan.description =
        "Deposit today, balance later, balance due 2001-10-01"),
    (x) =>
      (x.allocation.sellingPlan.description =
        "Deposit today, balance at shipping, balance due 2099-10-01"),
    // The two amounts must add up to the price exactly, in one currency.
    (x) => (x.allocation.remainingBalanceChargeAmount.amount = "61.69"),
    (x) =>
      (x.allocation.remainingBalanceChargeAmount.amount =
        "61.700000000000000001"),
    (x) => (x.allocation.checkoutChargeAmount.amount = "0.00"),
    (x) => (x.allocation.checkoutChargeAmount.amount = "123.40"),
    (x) => (x.allocation.remainingBalanceChargeAmount.amount = "0"),
    (x) => (x.allocation.remainingBalanceChargeAmount.amount = 61.7),
    (x) => (x.allocation.remainingBalanceChargeAmount.currencyCode = "USD"),
    (x) => (x.allocation.checkoutChargeAmount.currencyCode = "USD"),
    // The plan's own charge rule must be a deposit Shopify can describe.
    (x) => (x.allocation.sellingPlan.checkoutCharge.value.percentage = 0),
    (x) => (x.allocation.sellingPlan.checkoutCharge.value.percentage = 49.5),
    (x) => (x.allocation.sellingPlan.checkoutCharge.value.percentage = "50"),
    (x) => (x.allocation.sellingPlan.checkoutCharge.type = "PRICE"),
    (x) => (x.allocation.sellingPlan.checkoutCharge.type = "OTHER"),
    (x) =>
      (x.allocation.sellingPlan.checkoutCharge.value.__typename = "MoneyV2"),
    (x) => (x.allocation.sellingPlan.checkoutCharge = null),
    (x) =>
      (x.allocation.sellingPlan.checkoutCharge = {
        type: "PRICE",
        value: { __typename: "MoneyV2", amount: "0.00", currencyCode: "CAD" },
      }),
    (x) =>
      (x.allocation.sellingPlan.checkoutCharge = {
        type: "PRICE",
        value: { __typename: "MoneyV2", amount: 20, currencyCode: "CAD" },
      }),
    // Everything a full-payment plan must satisfy still applies.
    (x) => (x.allocation.sellingPlan.recurringDeliveries = true),
    (x) => (x.allocation.sellingPlan.id = "gid://shopify/SellingPlan/27"),
    (x) => (x.variant.currentlyNotInStock = false),
  ]) {
    const x = depositSetup();
    change(x);
    assert.equal(await x.run(), null, change.toString());
  }
});

// Run in an isolated consumer with Hydrogen and graphql available. No store,
// credential or external transport is involved in this contract check.
if (process.env.PS_HYDROGEN_TESTS === "1") {
  test("PS-06-23 Shopify Hydrogen runs the exact operation against its published Storefront 2026-10 schema", async () => {
    const {
      createShopifyRequestContext,
      createStorefrontClient,
      defineShopifyI18n,
    } = await import("@shopify/hydrogen");
    const { buildClientSchema, graphqlSync } = await import("graphql");
    const { readFileSync } = await import("node:fs");
    const schema = buildClientSchema(
      JSON.parse(
        readFileSync(
          new URL(
            import.meta.resolve("@shopify/hydrogen/storefront.schema.json"),
          ),
          "utf8",
        ),
      ),
    );
    const requestContext = createShopifyRequestContext({
      request: new Request("https://store.example.test/item"),
      i18n: defineShopifyI18n({
        defaultLocale: { country: "CA", language: "EN" },
      }),
    });
    const calls = [];
    const realClient = createStorefrontClient({
      requestContext,
      type: "public",
      config: {
        storeDomain: shopDomain,
        apiVersion: "2026-10",
        fetch: async (url, init) => {
          const { query, variables } = JSON.parse(init.body);
          const { data, headers } = result();
          const executed = graphqlSync({
            schema,
            source: query,
            variableValues: variables,
            rootValue: {
              shop: data.shop,
              localization: data.localization,
              node: ({ id }) => (id === target.variantId ? data.variant : null),
            },
          });
          calls.push({
            url,
            variables,
            errors: executed.errors?.map((e) => e.message),
          });
          return Response.json(executed, { headers });
        },
      },
    });
    const display = await readHeadlessPreorder(realClient, target, binding());
    assert.deepEqual(calls, [
      {
        url: endpoint,
        variables: { country: "CA", variantId: target.variantId },
        errors: undefined,
      },
    ]);
    assert.deepEqual(display?.checkoutCharge, money("123.4"));
  });
}
