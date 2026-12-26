// Which language a buyer notification is written in (FEATURE_I18N).
//
// One order of precedence for every notification the app sends to a buyer:
//   1. the language recorded with the signup or the consent,
//   2. the order's customerLocale,
//   3. the customer's locale,
//   4. the shop's primary language,
//   5. English.
// A tag the app has no copy for ("el", "sw") is skipped, so the next source
// decides. Regional tags fall back by language family first ("de-AT" is
// German, "pt" is Brazilian Portuguese, "zh-HK" is Traditional Chinese, "nn"
// is Bokmål): that is resolveLocale in t.js.
//
// Only a language code is ever stored: the shop's primary language, and the
// language chosen for one notification so that a retry carries the identical
// message. The second is kept under a keyed hash of the notification's own
// record key (never an order, an address or a name) and for 30 days.
//
// Nothing here throws, and every function is safe when this feature's
// tables are missing (an application built without the feature), so the
// built-in mail paths and the other features can call it directly. Callers
// check enabled(env) first: with the flag off they keep their own behaviour.
//
// Shopify fields (Admin GraphQL 2026-10), from the reference, not from a
// store. docs/verification/i18n.md, part E, has the store checks.
//   Order.customerLocale: String    "The customer's language and region
//     preference at the time of purchase. For example, "en" ..., "fr-CA"",
//     read_orders
//     https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order
//   Customer.locale: String!        read_customers, and protected customer
//     data access for the Customer object
//     https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Customer
//   shopLocales { locale primary }  read_locales or read_markets_home
//     https://shopify.dev/docs/api/admin-graphql/2026-10/queries/shopLocales
import { createHash, createHmac } from "node:crypto";
import { enabled, legacyLocales, locales, resolveLocale } from "./t.js";

export { enabled, legacyLocales, locales };

const hour = 3600000;
const day = 24 * hour;
export const noticeLifetime = 30 * day;

export function migrateBuyer(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS i18n_shop_language(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      -- One of our own codes, or '' when the shop's primary language is not
      -- one of them or could not be read.
      locale TEXT NOT NULL,fetched INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS i18n_notice_language(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      tag TEXT NOT NULL,locale TEXT NOT NULL,created INTEGER NOT NULL,
      PRIMARY KEY(shop,tag));
    CREATE INDEX IF NOT EXISTS i18n_notice_language_age
      ON i18n_notice_language(shop,created);`);
}

// The first candidate the app has copy for. A candidate may be one tag
// ("de-AT") or an Accept-Language list ("el, de;q=0.8").
export function pick(allowed, ...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length > 400) continue;
    for (const part of candidate.split(",")) {
      const found = resolveLocale(part.split(";")[0].trim(), allowed);
      if (found) return found;
    }
  }
}

// The shop's primary language as last read from Shopify, or undefined.
export function shopLanguage(d, shop, allowed = locales) {
  try {
    return pick(
      allowed,
      d.one("SELECT locale FROM i18n_shop_language WHERE shop=?", shop)?.locale,
    );
  } catch {
    // The table does not exist in this application.
  }
}

// Synchronous: for a notification whose sources are already at hand.
export function buyerLanguage(
  d,
  shop,
  { recorded, order, customer } = {},
  allowed = locales,
) {
  return (
    pick(allowed, recorded, order, customer) ??
    shopLanguage(d, shop, allowed) ??
    "en"
  );
}

const orderQuery = `query I18nOrderLanguage($id:ID!){order(id:$id){customerLocale}}`;
const customerQuery = `query I18nCustomerLanguage($id:ID!){order(id:$id){customer{locale}}}`;
export const shopQuery = `query I18nShopLanguage{shopLocales{locale primary}}`;

const gid = (id) =>
  /^\d{1,20}$/.test(String(id ?? ""))
    ? "gid://shopify/Order/" + id
    : /^gid:\/\/shopify\/Order\/\d{1,20}$/.test(String(id ?? ""))
      ? String(id)
      : null;

function noticeTag(env, shop, scope, ref) {
  const input = JSON.stringify(["i18n-notice-v1", shop, scope, String(ref)]);
  return typeof env?.DATA_KEY === "string" && env.DATA_KEY
    ? createHmac("sha256", env.DATA_KEY).update(input).digest("hex")
    : createHash("sha256").update(input).digest("hex");
}

// The language of one order notification. Asynchronous, because the
// customer's locale is read from Shopify only when nothing before it
// decided. With `scope` and `ref` (the notification's own record key) the
// answer is stored, so every retry of that notification gets the same one.
//
//   recorded     a language stored with a signup or consent, if any
//   orderLocale  Order.customerLocale when the caller already read it. Left
//                undefined, it is read here
//   g, orderId   a GraphQL reader and the order, for the two reads above
//
// A failed read is treated as "no answer": a notification is never held
// back for its language.
export async function noticeLanguage(d, env, shop, options = {}) {
  const { scope, ref, recorded, g, now = Date.now() } = options;
  const allowed = options.allowed ?? locales;
  const tag =
    typeof scope === "string" && ref != null
      ? noticeTag(env, shop, scope, ref)
      : null;
  if (tag)
    try {
      const stored = pick(
        allowed,
        d.one(
          "SELECT locale FROM i18n_notice_language WHERE shop=? AND tag=?",
          shop,
          tag,
        )?.locale,
      );
      if (stored) return stored;
    } catch {
      // No table: nothing is remembered in this application.
    }
  let found = pick(allowed, recorded, options.orderLocale);
  const id = gid(options.orderId);
  if (!found && typeof g === "function" && id) {
    if (options.orderLocale === undefined)
      try {
        found = pick(
          allowed,
          (await g(orderQuery, { id }))?.order?.customerLocale,
        );
      } catch {
        // Unreadable: the next source decides.
      }
    if (!found)
      try {
        found = pick(
          allowed,
          (await g(customerQuery, { id }))?.order?.customer?.locale,
        );
      } catch {
        // No customer access, a guest order, or a failed read.
      }
  }
  found ??= shopLanguage(d, shop, allowed) ?? "en";
  if (tag)
    try {
      d.run(
        `INSERT OR IGNORE INTO i18n_notice_language(shop,tag,locale,created)
         SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM stores WHERE shop=?)`,
        shop,
        tag,
        found,
        now,
        shop,
      );
      // Another pass may have decided in between: its answer stands.
      return (
        pick(
          allowed,
          d.one(
            "SELECT locale FROM i18n_notice_language WHERE shop=? AND tag=?",
            shop,
            tag,
          )?.locale,
        ) ?? found
      );
    } catch {
      // No table.
    }
  return found;
}

// Worker step: read the shop's primary language, at most once an hour.
// Without read_locales the read fails and the shop has no primary language
// here, so notifications fall through to English.
export async function refreshShopLanguage(d, shop, g, now = Date.now()) {
  const row = d.one(
    "SELECT fetched FROM i18n_shop_language WHERE shop=?",
    shop,
  );
  if (row && now - row.fetched < hour) return "fresh";
  let locale = "";
  let state = "read";
  try {
    const primary = (await g(shopQuery))?.shopLocales?.find?.(
      (entry) => entry?.primary === true,
    )?.locale;
    locale = pick(locales, primary) ?? "";
  } catch {
    state = "unavailable";
  }
  d.run(
    `INSERT INTO i18n_shop_language(shop,locale,fetched)
     SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM stores WHERE shop=?)
     ON CONFLICT(shop) DO UPDATE SET fetched=excluded.fetched,
       locale=CASE WHEN ?='read' THEN excluded.locale ELSE i18n_shop_language.locale END`,
    shop,
    locale,
    now,
    shop,
    state,
  );
  return state;
}

// Retention: a remembered notification language outlives every retry window
// in the app (the longest is about a day) and is then deleted.
export function expireNotices(d, shop, now) {
  return (
    d.run(
      `DELETE FROM i18n_notice_language WHERE shop=? AND rowid IN (
         SELECT rowid FROM i18n_notice_language WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - noticeLifetime,
    ).changes === 500
  );
}
export function eraseBuyerLanguages(d, shop) {
  for (const table of ["i18n_shop_language", "i18n_notice_language"])
    d.run("DELETE FROM " + table + " WHERE shop=?", shop);
}
