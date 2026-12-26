// The one market check for every route that can create a signup or alert.
//
// Each route that stores an address or a phone number for a restock, launch
// or any-option alert calls signupGate() before it stores anything, with the
// country its own SERVER-SIDE context establishes. The country is never read
// from a buyer's request body:
//
//   Storefront routes (/proxy/subscribe, features/signup, the waitlist block
//     of features/alert-triggers, features/sms): the market path,
//     <proxy>/f/markets/c/<country>/..., which Liquid prints from
//     localization.country and features/markets turns into req.marketContext
//     before it hands the request on. storefrontCountry(req) reads it.
//   Text alerts also pass the country of the phone number, which the server
//     derives from the number itself.
//   Shopify POS: the country the merchant saved for in-person signups.
//   Public API, Flow action, waitlist import: the country the merchant's own
//     authenticated system states for the signup (an API field, an action
//     field, a file column). These callers hold the merchant's credentials.
//
// The rule, in order:
//   1. Flag off, or tables missing: allowed. Nothing changes.
//   2. No signup restriction configured for the shop (every market takes
//      signups and so do "other countries"): allowed, whatever the country.
//   3. A known country: the decision of its market, or of "other countries".
//   4. No country: refused. A shop that restricts signups by market accepts
//      no signup whose country it cannot establish, on any route.
//
// The storefront country is the buyer's storefront context. A buyer can
// change it with the store's country selector, and a crafted request can
// claim another one. That limit is Shopify's, and README.md states it.
import { recipientDigest } from "../../alerts.js";
import { countriesOf, countryCode, decide, marketFor } from "./rules.js";

const fallback = { unknown_signup: 1, pos_country: null };

function rows(d, env, shop) {
  if (env?.FEATURE_MARKETS !== "1") return null;
  try {
    const settings =
      d.one(
        "select unknown_preorder,unknown_signup,unknown_alerts,pos_country from markets_settings where shop=?",
        shop,
      ) ?? fallback;
    const markets = d.all(
      "select * from markets_markets where shop=? order by key",
      shop,
    );
    return { settings, markets };
  } catch {
    // A build without the feature's tables behaves as with the flag off.
    return null;
  }
}

// Whether the shop restricts signups anywhere. Only then can a signup be
// refused, and only then is a signup without a country refused.
export function signupRestricted(d, env, shop) {
  const found = rows(d, env, shop);
  if (!found) return false;
  return (
    found.settings.unknown_signup !== 1 ||
    found.markets.some(
      (market) => market.signup !== 1 && countriesOf(market).length > 0,
    )
  );
}

// countries: one country, or several that must ALL take signups (a text
// alert: the storefront country and the country of the number). Entries that
// are null or undefined are "not established" and are ignored unless none
// is left.
// Returns { ok: true, market } where market is { key, country } to record
// with the signup (undefined when nothing is known or the flag is off), or
// { ok: false, reason: "market_closed" | "market_unknown" }.
export function signupGate(d, env, shop, countries) {
  const found = rows(d, env, shop);
  if (!found) return { ok: true };
  const codes = (Array.isArray(countries) ? countries : [countries])
    .filter((value) => value !== null && value !== undefined)
    .map(countryCode);
  const restricted =
    found.settings.unknown_signup !== 1 ||
    found.markets.some(
      (market) => market.signup !== 1 && countriesOf(market).length > 0,
    );
  // A value that is not a country code is not a country.
  const known = codes.filter(Boolean);
  if (!known.length || known.length !== codes.length)
    return restricted ? { ok: false, reason: "market_unknown" } : { ok: true };
  let first;
  for (const code of known) {
    const market = marketFor(found.markets, code);
    if (!decide(found.settings, market, null).signup)
      return { ok: false, reason: "market_closed" };
    first ??= { key: market?.key ?? "", country: code };
  }
  return { ok: true, market: first };
}

// The buyer's country for a storefront request: set by the market path in
// features/markets only. Undefined for a request that did not come through
// it. Never the body, never the query.
export function storefrontCountry(req) {
  const country = req?.marketContext?.country;
  return typeof country === "string" ? country : undefined;
}

// The country recorded with a stored alert (markets_signups), for a signup
// that renews it: a rejoin from the restock email.
export function recordedCountry(d, env, shop, code) {
  if (env?.FEATURE_MARKETS !== "1") return undefined;
  try {
    return (
      d.one(
        "select country from markets_signups where shop=? and code=?",
        shop,
        code,
      )?.country || undefined
    );
  } catch {
    return undefined;
  }
}

// The country a merchant saved for in-person signups (Shopify POS).
export function posCountry(d, env, shop) {
  return rows(d, env, shop)?.settings.pos_country ?? undefined;
}

// Keep the market of a signup that the gate allowed, so that the market's
// alert rule, storefront link and currency apply to it (alertPlan in
// index.js). By alert code when the caller has it, otherwise the active
// alert for this variant and address that is no older than `since`. Nothing
// is written when the gate established no market, and a failure never
// undoes the signup.
export function rememberMarket(d, env, shop, signup) {
  const { market, code, id, email, since } = signup;
  if (env?.FEATURE_MARKETS !== "1" || !market) return false;
  try {
    const found =
      code ??
      d.one(
        "select code from alerts where shop=? and id=? and recipient=? and sent is null and created>=?",
        shop,
        String(id),
        recipientDigest(env.DATA_KEY, shop, email),
        since,
      )?.code;
    if (!found) return false;
    d.run(
      `insert into markets_signups(shop,code,market,country,created) values(?,?,?,?,?)
       on conflict(shop,code) do update set market=excluded.market,country=excluded.country`,
      shop,
      found,
      market.key,
      market.country,
      since,
    );
    return true;
  } catch {
    console.error("Feature failed", "markets", "signup record");
    return false;
  }
}
