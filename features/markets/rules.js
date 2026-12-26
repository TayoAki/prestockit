// Pure market rules. No database, no network, no clock except arguments.
// index.js loads rows and calls these. The checkout function in
// extensions/prestockit-market-guard evaluates the document built here.

export const languages = ["en", "fr", "es"];
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

// ISO 3166-1 alpha-2, as Liquid's localization.country.iso_code prints it.
export function countryCode(value) {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

export function countriesOf(market) {
  try {
    const list = JSON.parse(market.countries);
    return Array.isArray(list) ? list.filter((c) => countryCode(c) === c) : [];
  } catch {
    return [];
  }
}

// A country belongs to at most one market (enforced when a market is
// saved). Markets are passed in key order, so the answer is stable even if
// an import ever produced an overlap.
export function marketFor(markets, country) {
  const code = countryCode(country);
  if (!code) return null;
  return markets.find((market) => countriesOf(market).includes(code)) ?? null;
}

export function validDate(value) {
  if (typeof value !== "string" || !datePattern.test(value)) return false;
  const time = Date.parse(value + "T12:00Z");
  return (
    Number.isFinite(time) && new Date(time).toISOString().startsWith(value)
  );
}

export function addDays(date, days) {
  return new Date(Date.parse(date + "T12:00Z") + days * 86400000)
    .toISOString()
    .slice(0, 10);
}

// The market date can only be later than the date of the selling plan. The
// plan is what Shopify schedules fulfillment from, so a market can never
// promise an earlier shipment than the plan itself.
export function shipDate(base, market, offer) {
  if (!validDate(base)) return base;
  if (offer?.eta && validDate(offer.eta) && offer.eta > base) return offer.eta;
  const days = market?.delay_days;
  if (Number.isInteger(days) && days > 0 && days <= 365)
    return addDays(base, days);
  return base;
}

// One decision for one buyer context. `market` is null for a country that
// belongs to no configured market: the shop-wide defaults apply.
export function decide(settings, market, offer) {
  const preorder =
    offer?.preorder === 0 || offer?.preorder === 1
      ? offer.preorder === 1
      : market
        ? market.preorder === 1
        : settings.unknown_preorder === 1;
  return {
    key: market?.key ?? null,
    preorder,
    signup: market ? market.signup === 1 : settings.unknown_signup === 1,
    alerts: market ? market.alerts === 1 : settings.unknown_alerts === 1,
    language: languages.includes(market?.language) ? market.language : null,
  };
}

// Buyer wording per storefront language. A market with a fixed language
// shows that language's wording whatever the storefront language is.
export function notes(market) {
  if (!market) return null;
  const all = {
    en: market.note_en || "",
    fr: market.note_fr || "",
    es: market.note_es || "",
  };
  const fixed = languages.includes(market.language) ? market.language : null;
  const out = {};
  for (const language of languages) {
    const text = (fixed ? all[fixed] : all[language]) || all.en;
    if (text) out[language] = text;
  }
  return Object.keys(out).length ? out : null;
}

// Storefront link for one market: the market's own root (a domain or a
// subfolder such as https://example.com/en-ca) followed by the product path.
// Without a market root the shop's own link is kept and the buyer's country
// is passed as Shopify's `country` storefront parameter. A market with a
// currency adds it as the `currency` parameter in both cases.
export function marketLink(productUrl, variant, market, country) {
  let product;
  try {
    product = new URL(productUrl);
  } catch {
    return null;
  }
  if (product.protocol !== "https:" || product.username || product.password)
    return null;
  let link = product;
  if (market?.url) {
    try {
      const root = new URL(market.url);
      if (root.protocol === "https:" && !root.username && !root.password)
        link = new URL(
          root.origin + root.pathname.replace(/\/+$/, "") + product.pathname,
        );
    } catch {
      link = product;
    }
  }
  if (variant) link.searchParams.set("variant", variant);
  // The market's currency travels in the link as Shopify's `currency`
  // storefront parameter.
  if (/^[A-Z]{3}$/.test(market?.currency ?? ""))
    link.searchParams.set("currency", market.currency);
  const code = countryCode(country);
  if (link.origin === product.origin && link.pathname === product.pathname) {
    if (code) link.searchParams.set("country", code);
  }
  return link.href;
}

// What the checkout function reads. Shopify Functions do not return a
// metafield whose value exceeds 10,000 bytes, and a function that reads no
// document blocks nothing, so the document is kept small and its size is
// checked here:
//   { v: 2, deny: [{ c, p }], allow: [{ c, p }] }
// `c` is a run of two-letter country codes ("CADE"), `p` a list of selling
// plan IDs (see packPlans). A plan appears in at most one group.
// - `deny`: the plans in `p` must not be bought in the countries in `c`.
// - `allow`: used instead when the shop refuses preorders for countries in
//   no market. The plans in `p` may be bought only in the countries in `c`.
// Plans that every country may buy are left out.
//   rows: [{ id, plan }] for variants with a published preorder plan
//   offers: [{ market, id, preorder, eta }]
// Returns null when the document would not fit. Nothing larger may ever be
// published: the function would read nothing and stop enforcing.
export const guardBytes = 9500; // Shopify's limit is 10,000. Some headroom.

// Sorted plan IDs as base 36 numbers separated by commas: the first one in
// full, every later one as the difference from the one before.
export function packPlans(ids) {
  const sorted = [...new Set(ids.map(String))]
    .map(BigInt)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let last = 0n;
  return sorted
    .map((id) => {
      const text = (id - last).toString(36);
      last = id;
      return text;
    })
    .join(",");
}
function packed(text, id) {
  if (typeof text !== "string" || !text) return false;
  let sum = 0;
  for (const part of text.split(",")) {
    sum += parseInt(part, 36);
    if (sum === id) return true;
    if (!(sum < id)) return false;
  }
  return false;
}
function listed(run, code) {
  if (typeof run !== "string") return false;
  for (let at = 0; at + 2 <= run.length; at += 2)
    if (run.slice(at, at + 2) === code) return true;
  return false;
}

export function guardDoc(settings, markets, offers, rows) {
  const empty = { v: 2, deny: [], allow: [] };
  if (settings.guard !== 1) return empty;
  const byMarket = new Map();
  for (const offer of offers) {
    if (offer.preorder !== 0 && offer.preorder !== 1) continue;
    const map = byMarket.get(offer.market) ?? new Map();
    map.set(offer.id, offer.preorder === 1);
    byMarket.set(offer.market, map);
  }
  const restDenied = settings.unknown_preorder !== 1;
  const groups = new Map();
  for (const row of rows) {
    // IDs above 15 digits could not be compared exactly by the function.
    if (!/^\d{1,15}$/.test(String(row.plan ?? ""))) continue;
    const denied = new Set();
    const allowed = new Set();
    for (const market of markets) {
      const override = byMarket.get(market.key)?.get(row.id);
      const open = override ?? market.preorder === 1;
      for (const code of countriesOf(market))
        (open ? allowed : denied).add(code);
    }
    if (!denied.size && !restDenied) continue;
    // With "other countries" refused, the plan is allowed only where a
    // market explicitly allows it, which also covers every closed market.
    const run = [...(restDenied ? allowed : denied)].sort().join("");
    const group = groups.get(run) ?? [];
    group.push(String(row.plan));
    groups.set(run, group);
  }
  const list = [...groups]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([c, plans]) => ({ c, p: packPlans(plans) }));
  const doc = restDenied
    ? { v: 2, deny: [], allow: list }
    : { v: 2, deny: list, allow: [] };
  return guardSize(doc) > guardBytes ? null : doc;
}
export function guardSize(doc) {
  return new TextEncoder().encode(JSON.stringify(doc)).length;
}

// The checkout decision, shared by the function extension and its tests.
// `countries` are the buyer context country and every delivery country.
export function guardBlocks(doc, plan, countries) {
  if (!doc || doc.v !== 2) return false;
  const text = String(plan ?? "")
    .split("/")
    .pop();
  if (!/^\d{1,15}$/.test(text)) return false;
  const id = Number(text);
  const codes = countries.map(countryCode).filter(Boolean);
  for (const group of Array.isArray(doc.deny) ? doc.deny : [])
    if (packed(group?.p, id) && codes.some((code) => listed(group.c, code)))
      return true;
  for (const group of Array.isArray(doc.allow) ? doc.allow : [])
    if (packed(group?.p, id) && codes.some((code) => !listed(group.c, code)))
      return true;
  return false;
}

// Key order does not matter when comparing what Shopify stored with what
// was sent.
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
export function sameDoc(text, wanted) {
  try {
    return canonical(JSON.parse(text)) === canonical(JSON.parse(wanted));
  } catch {
    return false;
  }
}
