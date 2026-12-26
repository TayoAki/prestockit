// Deposit and promotion terms for a preorder selling plan: validation, the
// Shopify billing and pricing policies, and strict confirmation by reading.
//
// Shopify does not collect a deferred balance by itself: the app charges
// the saved payment method (see collect.js). "At fulfillment" is stored
// here as an exact time (EXACT_TIME) equal to the ship date, and the
// scheduler charges when the order ships or that date arrives, so the buyer
// always sees a date at checkout. Since API version 2026-01 Shopify also
// has remainingBalanceChargeTrigger ON_FULFILLMENT for pre-orders. It is
// deliberately not used yet: an order sold that way has "due on
// fulfillment" payment terms with no due date, which nothing here has been
// tested against (docs/verification/deposits.md). collect.js never charges
// an order whose payment terms are of that kind.
//
// Shapes checked against the Admin GraphQL reference 2026-10:
// SellingPlanFixedBillingPolicyInput { checkoutCharge { type PERCENTAGE |
// PRICE, value { percentage | fixedValue } }, remainingBalanceChargeTrigger,
// remainingBalanceChargeExactTime }, SellingPlanFixedPricingPolicyInput
// { adjustmentType PERCENTAGE | FIXED_AMOUNT | PRICE, adjustmentValue
// { percentage | fixedValue } }, and a pre-order plan takes one fixed
// pricing policy at most.
import { z } from "zod";

const day = /^\d{4}-\d{2}-\d{2}$/;
const decimal = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/;
const percent = (max) => z.number().int().min(1).max(max);

export const termsInput = z.strictObject({
  deposit: z.discriminatedUnion("type", [
    // Pay in full at checkout. Only useful together with a discount.
    z.strictObject({ type: z.literal("full") }),
    z.strictObject({ type: z.literal("percentage"), value: percent(99) }),
    z.strictObject({
      type: z.literal("fixed"),
      value: z.string().regex(decimal),
    }),
  ]),
  balance: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("fulfillment") }),
      z.strictObject({ mode: z.literal("date"), date: z.string().regex(day) }),
    ])
    .nullable()
    .default(null),
  discount: z
    .discriminatedUnion("type", [
      z.strictObject({ type: z.literal("percentage"), value: percent(90) }),
      z.strictObject({
        type: z.literal("fixed"),
        value: z.string().regex(decimal),
      }),
    ])
    .nullable()
    .default(null),
});
export const balanceInput = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("fulfillment") }),
  z.strictObject({ mode: z.literal("date"), date: z.string().regex(day) }),
]);

// Money as integer thousandths, so no amount ever passes through a float.
export function minor(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,3}))?\d*$/.exec(String(value ?? ""));
  if (!match) return null;
  return BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0"));
}
export function money(value) {
  const whole = value / 1000n;
  const cents = (value % 1000n) / 10n;
  return whole + "." + String(cents).padStart(2, "0");
}
// For amounts Shopify reported on an order: two decimals, or three when
// the amount has thousandths (currencies such as KWD and BHD), so nothing
// that is owed or paid is ever rounded away.
export function exact(value) {
  const rest = String(value % 1000n).padStart(3, "0");
  return value / 1000n + "." + (rest.endsWith("0") ? rest.slice(0, 2) : rest);
}
const instant = (date) => Date.parse(date + "T12:00:00Z");
function validDay(date) {
  const at = instant(date);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date
    ? at
    : null;
}

// The day the remaining balance is charged, as YYYY-MM-DD, or null.
export function balanceDay(terms, eta) {
  if (terms.deposit.type === "full") return null;
  return terms.balance.mode === "date" ? terms.balance.date : eta;
}

// What the buyer pays today and later for one unit. An estimate for the
// merchant's preview: Shopify does the real rounding at checkout.
export function amounts(terms, price) {
  const list = minor(price);
  if (list === null || list <= 0n) return null;
  let now = list;
  if (terms.discount?.type === "percentage")
    now = list - (list * BigInt(terms.discount.value)) / 100n;
  if (terms.discount?.type === "fixed")
    now = list - minor(terms.discount.value);
  let today = now;
  if (terms.deposit.type === "percentage")
    today = (now * BigInt(terms.deposit.value)) / 100n;
  if (terms.deposit.type === "fixed") today = minor(terms.deposit.value);
  return { list, price: now, saving: list - now, today, later: now - today };
}

// A refusal code, or null when the terms can be sold at this price and date.
export function refusal(terms, { price, eta, now = Date.now() }) {
  if (terms.deposit.type === "full") {
    if (!terms.discount) return "nothing_to_apply";
    if (terms.balance) return "balance_without_deposit";
  } else if (!terms.balance) return "balance_required";
  const sums = amounts(terms, price);
  if (!sums) return "price_unknown";
  if (terms.discount && (sums.price <= 0n || sums.saving <= 0n))
    return "discount_too_high";
  if (terms.deposit.type === "fixed" && (sums.today <= 0n || sums.later <= 0n))
    return "deposit_too_high";
  // Percentages of a tiny price can round to nothing.
  if (terms.deposit.type !== "full" && (sums.today <= 0n || sums.later <= 0n))
    return "deposit_too_small";
  const date = balanceDay(terms, eta);
  if (date) {
    const at = validDay(date);
    if (at === null) return "balance_date_invalid";
    if (at <= now) return "balance_date_past";
    // The ship date has its own rules. Only a separately chosen date is capped.
    if (terms.balance.mode === "date" && at > now + 730 * 86400000)
      return "balance_date_far";
  }
  return null;
}

export function billingPolicy(terms, eta) {
  if (terms.deposit.type === "full")
    return {
      fixed: {
        checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
        remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
      },
    };
  return {
    fixed: {
      checkoutCharge:
        terms.deposit.type === "percentage"
          ? { type: "PERCENTAGE", value: { percentage: terms.deposit.value } }
          : { type: "PRICE", value: { fixedValue: terms.deposit.value } },
      remainingBalanceChargeTrigger: "EXACT_TIME",
      remainingBalanceChargeExactTime: new Date(
        instant(balanceDay(terms, eta)),
      ).toISOString(),
    },
  };
}
export function pricingPolicies(terms) {
  if (!terms.discount) return [];
  return [
    {
      fixed:
        terms.discount.type === "percentage"
          ? {
              adjustmentType: "PERCENTAGE",
              adjustmentValue: { percentage: terms.discount.value },
            }
          : {
              adjustmentType: "FIXED_AMOUNT",
              adjustmentValue: { fixedValue: terms.discount.value },
            },
    },
  ];
}
// Read by the cart terms block (cart-terms.liquid), which shows the balance
// date in the buyer's language. Keep the "balance due YYYY-MM-DD" shape.
export function description(terms, eta) {
  if (terms.deposit.type === "full")
    return "Preorder price, paid in full today";
  return (
    "Deposit today, " +
    (terms.balance.mode === "fulfillment"
      ? "balance at shipping, "
      : "balance later, ") +
    "balance due " +
    balanceDay(terms, eta)
  );
}

export const planTerms = `query DepositsPlan($id:ID!){ sellingPlanGroup(id:$id){id productVariants(first:2){nodes{id}} products(first:1){nodes{id}} sellingPlans(first:2){nodes{id category billingPolicy{... on SellingPlanFixedBillingPolicy{remainingBalanceChargeTrigger remainingBalanceChargeExactTime checkoutCharge{type value{__typename ... on SellingPlanCheckoutChargePercentageValue{percentage} ... on MoneyV2{amount}}}}} pricingPolicies{__typename ... on SellingPlanFixedPricingPolicy{adjustmentType adjustmentValue{__typename ... on SellingPlanPricingPolicyPercentageValue{percentage} ... on MoneyV2{amount}}}} deliveryPolicy{... on SellingPlanFixedDeliveryPolicy{fulfillmentExactTime}}}}}}`;
export const changeTerms = `mutation DepositsTerms($id:ID!,$input:SellingPlanGroupInput!){sellingPlanGroupUpdate(id:$id,input:$input){userErrors{message} sellingPlanGroup{id}}}`;

// The same exclusivity rule as assertExclusive in shop.js: one group, one
// variant, one preorder plan, the recorded ship date.
function exclusive(group, item) {
  const plans = group?.sellingPlans?.nodes;
  if (
    !item.groupid ||
    group?.id !== item.groupid ||
    group.products.nodes.length ||
    group.productVariants.nodes.length !== 1 ||
    group.productVariants.nodes[0].id !==
      "gid://shopify/ProductVariant/" + item.id ||
    plans?.length !== 1 ||
    plans[0].id !== "gid://shopify/SellingPlan/" + item.plan ||
    plans[0].category !== "PRE_ORDER" ||
    Date.parse(plans[0].deliveryPolicy?.fulfillmentExactTime) !==
      instant(item.eta)
  )
    throw Error("Selling plan no longer matches this variant");
  return plans[0];
}
export async function readPlan(g, item) {
  const { sellingPlanGroup } = await g(planTerms, { id: item.groupid });
  return exclusive(sellingPlanGroup, item);
}

const same = (a, b) => {
  const left = minor(a);
  return left !== null && left === minor(b);
};
// True only when Shopify's plan carries exactly these terms. Anything
// unexpected (a second pricing policy, another trigger) is a mismatch.
export function matches(plan, terms, eta) {
  const fixed = plan?.billingPolicy;
  const charge = fixed?.checkoutCharge;
  const policies = plan?.pricingPolicies;
  if (!charge || !Array.isArray(policies)) return false;
  if (terms.deposit.type === "full") {
    if (
      fixed.remainingBalanceChargeTrigger !== "NO_REMAINING_BALANCE" ||
      charge.type !== "PERCENTAGE" ||
      charge.value?.percentage !== 100
    )
      return false;
  } else {
    if (
      fixed.remainingBalanceChargeTrigger !== "EXACT_TIME" ||
      Date.parse(fixed.remainingBalanceChargeExactTime) !==
        instant(balanceDay(terms, eta))
    )
      return false;
    if (terms.deposit.type === "percentage") {
      if (
        charge.type !== "PERCENTAGE" ||
        charge.value?.percentage !== terms.deposit.value
      )
        return false;
    } else if (
      charge.type !== "PRICE" ||
      !same(charge.value?.amount, terms.deposit.value)
    )
      return false;
  }
  if (!terms.discount) return policies.length === 0;
  if (policies.length !== 1) return false;
  const [policy] = policies;
  return terms.discount.type === "percentage"
    ? policy.adjustmentType === "PERCENTAGE" &&
        policy.adjustmentValue?.percentage === terms.discount.value
    : policy.adjustmentType === "FIXED_AMOUNT" &&
        same(policy.adjustmentValue?.amount, terms.discount.value);
}
export const payInFull = {
  deposit: { type: "full" },
  balance: null,
  discount: null,
};

export async function verifyTerms(g, item, terms) {
  if (!matches(await readPlan(g, item), terms, item.eta))
    throw Error("Shopify deposit terms could not be confirmed");
}

// The object shop.js publish() accepts as its optional last argument. It
// replaces only the billing terms of the request publish() builds, and
// confirms them by reading instead of the pay-in-full check.
export function publishTerms(input) {
  const terms = termsInput.parse(input);
  return {
    terms,
    shape(variables) {
      const [plan, ...rest] = variables.input.sellingPlansToCreate;
      const eta = plan.deliveryPolicy.fixed.fulfillmentExactTime.slice(0, 10);
      const policies = pricingPolicies(terms);
      return {
        ...variables,
        input: {
          ...variables.input,
          sellingPlansToCreate: [
            {
              ...plan,
              description: description(terms, eta),
              billingPolicy: billingPolicy(terms, eta),
              ...(policies.length ? { pricingPolicies: policies } : {}),
            },
            ...rest,
          ],
        },
      };
    },
    verify: (g, item) => verifyTerms(g, item, terms),
  };
}

// The lookup shop.js updateShipDate() consults (registerDepositTerms). It
// answers only for the variant's current plan, and only once Shopify has
// confirmed the deposit terms. It never throws: without an answer the
// caller keeps its strict pay-in-full check, which refuses a deposit plan.
export function confirmedTerms(d, shop, item) {
  let terms;
  try {
    const row = d.one(
      "SELECT terms FROM deposits_plans WHERE shop=? AND plan=? AND id=? AND state='active'",
      shop,
      item.plan,
      item.id,
    );
    if (!row?.terms) return null;
    terms = termsInput.parse(JSON.parse(row.terms));
  } catch {
    return null;
  }
  return {
    terms,
    verify: (g, target) => verifyTerms(g, target, terms),
    // A balance tied to the ship date moves with it in the same mutation.
    reschedule: (date) =>
      terms.balance?.mode === "fulfillment"
        ? {
            description: description(terms, date),
            billingPolicy: billingPolicy(terms, date),
          }
        : {},
  };
}
