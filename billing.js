import {
  TIERS,
  TIER_ORDER,
  fromUnits,
  tiersFor,
  toUnits,
} from "./features/plans/tiers.js";

export const identity = "query Store { shop { id } }";
export const subscription = `query Subscription($appId:ID!,$shopId:ID!){
 activeSubscription(appId:$appId,shopId:$shopId){
 cancelAtEndOfCycle
 currentBillingCycle{startTime endTime}
 shop{id myshopifyDomain}
 items{handle price{active ... on FlatRatePrice{amount currency}}}
 }
}`;
// Sent only with FEATURE_PLANS=1, so an unknown field here can never lock out
// a shop that is still on the single free plan.
// https://shopify.dev/docs/api/partner/2026-10/active-subscription
export const tieredSubscription = `query TieredSubscription($appId:ID!,$shopId:ID!){
 activeSubscription(appId:$appId,shopId:$shopId){
 billingPeriod
 cancelAtEndOfCycle
 trialEndsAt
 currentBillingCycle{startTime endTime}
 shop{id myshopifyDomain}
 pendingUpdate{billingPeriod items{handle price{__typename ... on FlatRatePrice{amount}}}}
 items{handle
  price{__typename active currency ... on FlatRatePrice{amount} ... on TieredPrice{tiersMode tiers{upTo amountPerUnit amount}}}
  discount{amount percentage originalDiscountCycles remainingDiscountCycles discountEndsAt}
  usage{quantity cost{amount currencyCode}}}
 }
}`;

const names = {
  free: "Free",
  lite: "Lite",
  pro: "Pro",
  unlimited: "Unlimited",
};
const MONTHLY = "EVERY_30_DAYS";
const limitsOf = (plan) => ({ orders: plan.orders, alerts: plan.alerts });
const decimal = (value) =>
  ["string", "number"].includes(typeof value) &&
  /^\d+(\.\d+)?$/.test(String(value));

// The plan part of the next charge, or no amount when Shopify's answer does
// not prove one. `at` is when that charge falls due: the end of the current
// billing cycle, or the end of the trial. Returns { plan, discounted?,
// pending?, reason? }. plan is USD, or null with reason "period" (not billed
// every 30 days, so the plan is not charged at each cycle end), "pending" (a
// scheduled change whose price is not a verified flat USD amount) or
// "discount" (a discount whose effect on that charge cannot be proven).
// A wrong amount is worse than none, so every doubt yields null.
export function planCharge(sub, plan, tierOf, at) {
  const unknown = (reason) => ({ plan: null, reason });
  if (sub.billingPeriod !== MONTHLY) return unknown("period");
  if (!Number.isFinite(at)) return unknown("period");
  const discount = plan.discount;
  if (sub.pendingUpdate != null) {
    const update = sub.pendingUpdate;
    if (update.billingPeriod !== MONTHLY || !Array.isArray(update.items))
      return unknown("pending");
    const plans = update.items.filter((item) => tierOf(item?.handle));
    const price = plans[0]?.price;
    if (
      plans.length !== 1 ||
      price?.__typename !== "FlatRatePrice" ||
      !decimal(price.amount)
    )
      return unknown("pending");
    // Shopify does not say whether a discount follows a plan change.
    if (discount !== null) return unknown("discount");
    return { plan: Number(price.amount), pending: tierOf(plans[0].handle) };
  }
  const list = Number(plan.price.amount);
  if (discount === null) return { plan: list };
  if (typeof discount !== "object") return unknown("discount");
  const remaining = discount.remainingDiscountCycles;
  const original = discount.originalDiscountCycles;
  const ends =
    discount.discountEndsAt == null
      ? null
      : Date.parse(discount.discountEndsAt);
  if (
    (remaining != null && !(Number.isInteger(remaining) && remaining >= 0)) ||
    (original != null && !Number.isInteger(original)) ||
    Number.isNaN(ends)
  )
    return unknown("discount");
  // Does the discount still apply to the charge at `at`? The reference does
  // not say whether the remaining cycles include the current one, so exactly
  // one remaining cycle proves nothing during a cycle.
  let applies;
  if (remaining === 0) applies = false;
  else if (ends != null) {
    if (ends === at) return unknown("discount");
    applies = ends > at;
  } else if (remaining == null) {
    // Blank cycle counts mean an indefinite discount.
    if (original != null) return unknown("discount");
    applies = true;
  } else if (remaining >= 2 || sub.currentBillingCycle == null) applies = true;
  else return unknown("discount");
  if (!applies) return { plan: list };
  const fixed = discount.amount;
  const percent = discount.percentage;
  let units;
  if (fixed != null && percent == null && decimal(fixed))
    units = toUnits(list) - toUnits(Number(fixed));
  else if (fixed == null && typeof percent === "number" && percent > 0) {
    // A fraction (0.2) or a percentage (20). Exactly 1 could be either.
    const fraction =
      percent < 1
        ? percent
        : percent > 1 && percent <= 100
          ? percent / 100
          : null;
    if (fraction == null) return unknown("discount");
    units = toUnits(list) * (1 - fraction);
    // Shopify's rounding of a fractional cent is not documented.
    if (Math.abs(units - Math.round(units / 100) * 100) > 1e-6)
      return unknown("discount");
    units = Math.round(units);
  } else return unknown("discount");
  return { plan: fromUnits(Math.max(0, units)), discounted: true };
}

// The verified plan of one shop. Fail-closed: a thrown error or
// allowed:false both mean "do not enable new preorders". It never creates,
// changes or cancels a subscription. Only the merchant does that, in Shopify.
//
// Always: allowed, mode. When a subscription is verified: ending, url, tier
// ("free" | "lite" | "pro" | "unlimited"), limits { orders, alerts } (null
// means no limit), started (cycle start), ends (only when ending).
// With FEATURE_PLANS=1 also: price (USD per period, as Shopify reports it),
// cycle { start, end }, trial { ends }, pending (tier scheduled for the next
// cycle), overage { orders, alerts } (USD per unit), reported (usage that
// Shopify has billed in this cycle, per meter), sms ({ unit, reported }: the
// flat price per text message segment, when the subscription carries that
// meter, and what Shopify has billed on it), billingPeriod (as Shopify
// names it) and charge (see planCharge: the plan part of the next charge
// after discounts and scheduled changes, or no amount when unproven).
export async function entitlement(env, shop, g, fetcher = fetch) {
  if (!env.BETA_PLAN && env.NODE_ENV === "production")
    throw Error("Missing billing plan");
  if (!env.BETA_PLAN)
    return {
      allowed: true,
      mode: "Unmetered development",
      tier: "unlimited",
      limits: limitsOf(TIERS.unlimited),
    };
  const { PARTNER_ID, PARTNER_TOKEN, APP_ID, APP_HANDLE, BETA_PLAN } = env;
  if (
    !/^\d+$/.test(PARTNER_ID) ||
    !/^\d+$/.test(APP_ID) ||
    !PARTNER_TOKEN ||
    !APP_HANDLE ||
    !/^[a-z0-9][a-z0-9-]*$/.test(APP_HANDLE) ||
    !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)
  )
    throw Error("Billing configuration");
  const tiered = env.FEATURE_PLANS === "1";
  // The tier a beta handle maps to. A plain "free" handle is always free.
  const betaTier =
    BETA_PLAN === "free" || env.BETA_TIER === undefined
      ? "free"
      : env.BETA_TIER;
  if (!TIER_ORDER.includes(betaTier)) throw Error("Billing configuration");
  const config = tiered ? tiersFor(env) : { tiers: TIERS };
  const {
    shop: { id: shopId },
  } = await g(identity, {});
  if (typeof shopId !== "string" || !shopId) throw Error("Billing identity");
  const response = await fetcher(
    "https://partners.shopify.com/" + PARTNER_ID + "/api/2026-10/graphql.json",
    {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": PARTNER_TOKEN,
      },
      body: JSON.stringify({
        query: tiered ? tieredSubscription : subscription,
        variables: { shopId, appId: "gid://shopify/App/" + APP_ID },
      }),
    },
  );
  if (!response.ok) throw Error("Billing unavailable");
  const { data, errors } = await response.json();
  if (errors || data?.activeSubscription === undefined)
    throw Error("Billing error");
  const sub = data.activeSubscription;
  const now = Date.now();
  const cycle = sub?.currentBillingCycle;
  const started = Date.parse(cycle?.startTime);
  const ends = Date.parse(cycle?.endTime);
  const bound =
    (cycle == null || (started <= now && ends > now)) &&
    Array.isArray(sub?.items) &&
    sub?.shop?.id === shopId &&
    sub.shop.myshopifyDomain === shop;
  const url =
    "https://admin.shopify.com/store/" +
    shop.split(".")[0] +
    "/charges/" +
    encodeURIComponent(APP_HANDLE) +
    "/pricing_plans";
  if (!tiered) {
    const item = sub?.items?.[0];
    const allowed = Boolean(
      bound &&
      sub.items.length === 1 &&
      item?.handle === BETA_PLAN &&
      // Without FEATURE_PLANS this check is what it was before the plan
      // tiers existed: the price must be the plan's current one. The tiered
      // branch below accepts an earlier price (active false) as well.
      item.price?.active === true &&
      item.price.currency === "USD" &&
      ["string", "number"].includes(typeof item.price.amount) &&
      /^0(\.0+)?$/.test(item.price.amount),
    );
    // A mismatched or expired subscription is not proof of a fresh install.
    if (sub !== null && !allowed)
      return {
        allowed: false,
        ending: false,
        mode: "Could not verify a matching free plan. New preorders are disabled.",
      };
    const ending = allowed && sub.cancelAtEndOfCycle === true;
    const plan = BETA_PLAN === "free" ? "Free plan" : "Free beta plan";
    return {
      allowed,
      ending,
      ...(allowed && cycle ? { started, ...(ending ? { ends } : {}) } : {}),
      ...(allowed ? { tier: betaTier, limits: limitsOf(TIERS[betaTier]) } : {}),
      mode: ending
        ? "Your free plan ends after this billing cycle. Select it again to keep access."
        : allowed
          ? BETA_PLAN === "free"
            ? "Free plan verified"
            : "Free beta verified"
          : plan + " required",
      url,
    };
  }

  // Tiered plans. Exactly one flat-rate plan item decides the tier. Any other
  // item must be one of our usage meters. Everything else is refused.
  if (sub === null)
    return {
      allowed: false,
      ending: false,
      mode: "Plan required. Choose a plan to enable new preorders.",
      url,
    };
  const refused = {
    allowed: false,
    ending: false,
    mode: "Could not verify a matching plan. New preorders are disabled.",
  };
  if (!bound || !sub.items.length) return refused;
  const tierOf = (itemHandle) =>
    itemHandle === BETA_PLAN
      ? "free"
      : (["lite", "pro", "unlimited"].find(
          (name) => config.tiers[name].handle === itemHandle,
        ) ?? null);
  const meterOf = (itemHandle) =>
    Object.keys(config.meters).find(
      (kind) => config.meters[kind] === itemHandle,
    ) ?? null;
  let plan, tier;
  const meters = {};
  for (const item of sub.items) {
    const price = item?.price;
    // Price.active is false for a subscriber who is still on a plan's
    // earlier price (Partner API: "False if the product has been updated to
    // a different price"). That merchant is paying and keeps their tier. The
    // field must still be a boolean, so an answer without it is refused, and
    // the item's own amount stays the price reported and charged.
    if (typeof price?.active !== "boolean" || price.currency !== "USD")
      return refused;
    const kind = meterOf(item.handle);
    if (kind) {
      if (meters[kind] || price.__typename !== "TieredPrice") return refused;
      meters[kind] = item;
      continue;
    }
    const match = tierOf(item.handle);
    if (!match || plan || !decimal(price.amount)) return refused;
    if (price.__typename !== undefined && price.__typename !== "FlatRatePrice")
      return refused;
    // The free handle must really be free. A paid handle reports its own
    // price, which is the amount Shopify charges.
    if (match === "free" && !/^0(\.0+)?$/.test(String(price.amount)))
      return refused;
    plan = item;
    tier = match;
  }
  if (!plan) return refused;
  const granted = tier === "free" ? betaTier : tier;
  const settings = config.tiers[granted];
  const ending = sub.cancelAtEndOfCycle === true;
  const trialEnds = Date.parse(sub.trialEndsAt);
  const trial = trialEnds > now ? { ends: trialEnds } : undefined;
  // The scheduled plan is the first pending item that is a plan. A pending
  // update may list a usage meter first (planCharge reads it the same way).
  const pendingItems = sub.pendingUpdate?.items;
  const pendingHandle = Array.isArray(pendingItems)
    ? pendingItems.find((item) => tierOf(item?.handle))?.handle
    : undefined;
  const pending =
    sub.pendingUpdate == null
      ? undefined
      : pendingHandle
        ? tierOf(pendingHandle)
        : "unknown";
  // Per-unit overage price. Offered for a kind only when the subscription
  // carries that meter as one flat rate: a single tier with no upper bound,
  // no fixed amount and a positive price per unit. A graduated meter or one
  // with included units would make Shopify charge something other than the
  // unit price the merchant accepted, and without the meter Shopify bills
  // nothing. In both cases the kind is left out and the limit pauses.
  let overage, reported;
  if (settings.overage) {
    for (const kind of ["orders", "alerts"]) {
      const tiers = meters[kind]?.price?.tiers;
      const only = Array.isArray(tiers) && tiers.length === 1 ? tiers[0] : null;
      if (
        only &&
        only.upTo === null &&
        decimal(only.amount) &&
        Number(only.amount) === 0 &&
        decimal(only.amountPerUnit) &&
        Number(only.amountPerUnit) > 0
      )
        (overage ??= {})[kind] = Number(only.amountPerUnit);
      const usage = meters[kind]?.usage;
      if (
        usage &&
        Number.isFinite(Number(usage.quantity)) &&
        decimal(usage.cost?.amount) &&
        usage.cost.currencyCode === "USD"
      )
        (reported ??= {})[kind] = {
          quantity: Number(usage.quantity),
          cost: Number(usage.cost.amount),
        };
    }
  }
  // Text message segments (features/sms) have their own meter. It is not an
  // overage, so it does not depend on the tier offering one, but the same
  // rule holds: one flat rate per unit, or nothing is billed through it.
  let sms;
  {
    const tiers = meters.sms?.price?.tiers;
    const only = Array.isArray(tiers) && tiers.length === 1 ? tiers[0] : null;
    if (
      only &&
      only.upTo === null &&
      decimal(only.amount) &&
      Number(only.amount) === 0 &&
      decimal(only.amountPerUnit) &&
      Number(only.amountPerUnit) > 0
    ) {
      sms = { unit: Number(only.amountPerUnit) };
      const usage = meters.sms.usage;
      if (
        usage &&
        Number.isFinite(Number(usage.quantity)) &&
        decimal(usage.cost?.amount) &&
        usage.cost.currencyCode === "USD"
      )
        sms.reported = {
          quantity: Number(usage.quantity),
          cost: Number(usage.cost.amount),
        };
    }
  }
  const charge = planCharge(
    sub,
    plan,
    tierOf,
    trial ? trial.ends : cycle ? ends : NaN,
  );
  const label = names[granted] + " plan";
  return {
    allowed: true,
    ending,
    ...(cycle ? { started, ...(ending ? { ends } : {}) } : {}),
    tier: granted,
    limits: limitsOf(settings),
    price: Number(plan.price.amount),
    ...(cycle ? { cycle: { start: started, end: ends } } : {}),
    ...(trial ? { trial } : {}),
    ...(pending ? { pending } : {}),
    ...(overage ? { overage } : {}),
    ...(reported ? { reported } : {}),
    ...(sms ? { sms } : {}),
    ...(typeof sub.billingPeriod === "string"
      ? { billingPeriod: sub.billingPeriod }
      : {}),
    charge,
    mode: ending
      ? tier === "free"
        ? "Your free plan ends after this billing cycle. Select it again to keep access."
        : "Your " +
          label +
          " ends after this billing cycle. Select a plan again to keep access."
      : trial
        ? label + " trial verified"
        : label + " verified",
    url,
  };
}
