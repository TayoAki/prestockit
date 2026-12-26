export const identity = "query Store { shop { id } }";
export const subscription = `query Subscription($appId:ID!,$shopId:ID!){
 activeSubscription(appId:$appId,shopId:$shopId){
 cancelAtEndOfCycle
 currentBillingCycle{startTime endTime}
 shop{id myshopifyDomain}
 items{handle price{active ... on FlatRatePrice{amount currency}}}
 }
}`;
export async function entitlement(env, shop, g, fetcher = fetch) {
  if (!env.BETA_PLAN && env.NODE_ENV === "production")
    throw Error("Missing billing plan");
  if (!env.BETA_PLAN) return { allowed: true, mode: "Unmetered development" };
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
        query: subscription,
        variables: { shopId, appId: "gid://shopify/App/" + APP_ID },
      }),
    },
  );
  if (!response.ok) throw Error("Billing unavailable");
  const { data, errors } = await response.json();
  if (errors || data?.activeSubscription === undefined)
    throw Error("Billing error");
  const sub = data.activeSubscription,
    item = sub?.items?.[0];
  const cycle = sub?.currentBillingCycle;
  const started = Date.parse(cycle?.startTime);
  const ends = Date.parse(cycle?.endTime);
  const allowed = Boolean(
    (cycle == null || (started <= Date.now() && ends > Date.now())) &&
    Array.isArray(sub?.items) &&
    sub?.shop?.id === shopId &&
    sub.shop.myshopifyDomain === shop &&
    sub.items.length === 1 &&
    item?.handle === BETA_PLAN &&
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
    mode: ending
      ? "Your free plan ends after this billing cycle. Select it again to keep access."
      : allowed
        ? BETA_PLAN === "free"
          ? "Free plan verified"
          : "Free beta verified"
        : plan + " required",
    url:
      "https://admin.shopify.com/store/" +
      shop.split(".")[0] +
      "/charges/" +
      encodeURIComponent(APP_HANDLE) +
      "/pricing_plans",
  };
}
