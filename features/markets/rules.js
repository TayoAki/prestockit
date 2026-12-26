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
// is passed as Shopify's `country` storefront parameter.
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
  const code = countryCode(country);
  if (link.origin === product.origin && link.pathname === product.pathname) {
    if (code) link.searchParams.set("country", code);
  }
  return link.href;
}

// What the checkout function reads. `plans` maps a selling plan ID to an
// index in `sets`; a set is the sorted list of countries where that plan
// must not be bought. Plans that every market may buy are left out.
//   rows: [{ id, plan }] for variants with a published preorder plan
//   offers: [{ market, id, preorder, eta }]
// A country in no market is only listed when the shop refuses preorders by
// default, in which case `rest` is true and `open` lists the countries that
// are allowed.
export const guardLimit = 5000;
export function guardDoc(settings, markets, offers, rows) {
  const empty = { v: 1, sets: [], plans: {}, rest: {} };
  if (settings.guard !== 1) return empty;
  const byMarket = new Map();
  for (const offer of offers) {
    if (offer.preorder !== 0 && offer.preorder !== 1) continue;
    const map = byMarket.get(offer.market) ?? new Map();
    map.set(offer.id, offer.preorder === 1);
    byMarket.set(offer.market, map);
  }
  const sets = [];
  const index = new Map();
  const slot = (list) => {
    const key = list.join(",");
    if (!index.has(key)) {
      index.set(key, sets.length);
      sets.push(list);
    }
    return index.get(key);
  };
  const plans = {};
  const rest = {};
  const restDenied = settings.unknown_preorder !== 1;
  let count = 0;
  for (const row of rows) {
    if (!/^\d+$/.test(String(row.plan ?? ""))) continue;
    const denied = new Set();
    const allowed = new Set();
    for (const market of markets) {
      const override = byMarket.get(market.key)?.get(row.id);
      const open = override ?? market.preorder === 1;
      for (const code of countriesOf(market))
        (open ? allowed : denied).add(code);
    }
    if (!denied.size && !restDenied) continue;
    if (++count > guardLimit) return null;
    if (denied.size) plans[row.plan] = slot([...denied].sort());
    // With "rest of world" refused, the plan is allowed only where a market
    // explicitly allows it.
    if (restDenied) rest[row.plan] = slot([...allowed].sort());
  }
  return { v: 1, sets, plans, rest };
}

// The checkout decision, shared by the function extension and its tests.
// `countries` are the buyer context country and every delivery country.
export function guardBlocks(doc, plan, countries) {
  if (!doc || doc.v !== 1 || !Array.isArray(doc.sets)) return false;
  const id = String(plan ?? "")
    .split("/")
    .pop();
  if (!/^\d+$/.test(id)) return false;
  const codes = countries.map(countryCode).filter(Boolean);
  const denied = doc.sets[doc.plans?.[id]];
  if (Array.isArray(denied) && codes.some((code) => denied.includes(code)))
    return true;
  const allowed = doc.sets[doc.rest?.[id]];
  if (Array.isArray(allowed) && codes.some((code) => !allowed.includes(code)))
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
