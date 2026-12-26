// Optional server-side display only. A Storefront API allocation cannot
// establish the app owner, the preorder category or the fixed dispatch date.
const query = `#graphql
  query PreStockItDisplay($variantId: ID!, $country: CountryCode!)
  @inContext(country: $country) {
    shop { id }
    localization { country { isoCode } }
    variant: node(id: $variantId) {
      __typename
      ... on ProductVariant {
        id
        availableForSale
        currentlyNotInStock
        requiresComponents
        product { id availableForSale requiresSellingPlan }
        price { amount currencyCode }
        sellingPlanAllocations(first: 2) {
          pageInfo { hasNextPage hasPreviousPage }
          nodes {
            checkoutChargeAmount { amount currencyCode }
            remainingBalanceChargeAmount { amount currencyCode }
            sellingPlan {
              id
              recurringDeliveries
              billingPolicy { __typename }
              deliveryPolicy { __typename }
              checkoutCharge {
                type
                value {
                  __typename
                  ... on SellingPlanCheckoutChargePercentageValue { percentage }
                }
              }
            }
          }
        }
      }
    }
  }
`;
const context = ["shopId", "productId", "variantId", "country", "currencyCode"];
const fields = [
  ...context,
  "shopDomain",
  "mode",
  "sellingPlanId",
  "expectedShipDate",
  "verifiedAt",
  "expiresAt",
];
const matches = (a, b, keys) => keys.every((k) => a[k] === b[k]);
const code = (s, re) => typeof s === "string" && re.test(s);
function authorized(client, selected, b, now) {
  const day = b.expectedShipDate;
  const dispatch = Date.parse(day + "T12:00Z");
  return (
    matches(selected, b, context) &&
    code(
      b.shopDomain,
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/,
    ) &&
    client.apiUrl === "https://" + b.shopDomain + "/api/2026-10/graphql.json" &&
    code(b.shopId, /^gid:\/\/shopify\/Shop\/[1-9]\d{0,23}$/) &&
    code(b.productId, /^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/) &&
    code(b.variantId, /^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,23}$/) &&
    code(b.sellingPlanId, /^gid:\/\/shopify\/SellingPlan\/[1-9]\d{0,23}$/) &&
    code(b.country, /^[A-Z]{2}$/) &&
    client.locale?.country === b.country &&
    code(b.currencyCode, /^[A-Z]{3}$/) &&
    b.mode === "preorder" &&
    Number.isSafeInteger(b.verifiedAt) &&
    Number.isSafeInteger(b.expiresAt) &&
    b.verifiedAt <= now &&
    b.expiresAt > now &&
    b.expiresAt - b.verifiedAt <= 30000 &&
    code(day, /^\d{4}-\d\d-\d\d$/) &&
    dispatch >= b.expiresAt &&
    new Date(dispatch).toISOString().slice(0, 10) === day
  );
}
// Shopify Decimal is serialized as a string. Never round a residual balance
// or compare two checkout amounts with binary floating point.
function amount(money, currency) {
  if (
    money?.currencyCode !== currency ||
    !code(money.amount, /^(?:0|[1-9]\d{0,29})(?:\.\d{1,30})?$/)
  )
    return;
  return money.amount.includes(".")
    ? money.amount.replace(/0+$/, "").replace(/\.$/, "")
    : money.amount;
}
function checkedCharge(data, b) {
  const v = data?.variant;
  const plans = v?.sellingPlanAllocations;
  if (
    data?.shop?.id !== b.shopId ||
    data?.localization?.country?.isoCode !== b.country ||
    v?.__typename !== "ProductVariant" ||
    v.id !== b.variantId ||
    v.product?.id !== b.productId ||
    v.product.requiresSellingPlan !== true ||
    v.product.availableForSale !== true ||
    v.availableForSale !== true ||
    v.currentlyNotInStock !== true ||
    v.requiresComponents !== false ||
    !Array.isArray(plans?.nodes) ||
    plans.nodes.length !== 1 ||
    plans.pageInfo?.hasNextPage !== false ||
    plans.pageInfo.hasPreviousPage !== false
  )
    return;
  const [allocation] = plans.nodes;
  const plan = allocation?.sellingPlan;
  const charge = plan?.checkoutCharge;
  const price = amount(v.price, b.currencyCode);
  if (
    plan?.id !== b.sellingPlanId ||
    plan.recurringDeliveries !== false ||
    plan.deliveryPolicy !== null ||
    plan.billingPolicy !== null ||
    charge?.type !== "PERCENTAGE" ||
    charge.value?.__typename !== "SellingPlanCheckoutChargePercentageValue" ||
    charge.value.percentage !== 100 ||
    !price ||
    price === "0" ||
    amount(allocation.checkoutChargeAmount, b.currencyCode) !== price ||
    amount(allocation.remainingBalanceChargeAmount, b.currencyCode) !== "0"
  )
    return;
  return {
    amount: allocation.checkoutChargeAmount.amount,
    currencyCode: b.currencyCode,
  };
}

/** The binding must come from trusted, current PreStockIt verification for
 * this installation. Never pass request parameters as the binding. */
export async function readHeadlessPreorder(client, selected, verified) {
  if (typeof document !== "undefined" || !verified) return null;
  try {
    const start = Date.now();
    const b = Object.fromEntries(fields.map((key) => [key, verified[key]]));
    if (!authorized(client, selected, b, start)) return null;
    const signal = AbortSignal.timeout(Math.min(8500, b.expiresAt - start));
    // Hydrogen 2026-10 only caches queries that explicitly set a strategy.
    const { data, errors, headers } = await client.graphql(query, {
      variables: { variantId: b.variantId, country: b.country },
      signal,
    });
    if (
      signal.aborted ||
      errors !== undefined ||
      headers.get("x-shopify-api-version") !== "2026-10" ||
      ![null, "0"].includes(headers.get("age"))
    )
      return null;
    const checkoutCharge = checkedCharge(data, b);
    const now = Date.now();
    if (
      !checkoutCharge ||
      now < start ||
      !matches(verified, b, fields) ||
      !authorized(client, selected, b, now)
    )
      return null;
    return {
      mode: "preorder",
      productId: b.productId,
      variantId: b.variantId,
      country: b.country,
      checkoutCharge,
      expectedShipDate: b.expectedShipDate,
      expiresAt: b.expiresAt,
    };
  } catch {
    return null;
  }
}
