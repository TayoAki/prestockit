// Checkout rule: a preorder selling plan cannot be bought from, or shipped
// to, a country whose market the merchant closed for that offer.
//
// The rules are the JSON document PreStockIt publishes to the shop
// metafield $app:markets / guard (features/markets/rules.js, guardDoc):
//   { v: 2, deny: [{ c: "CADE", p: "<plans>" }], allow: [{ c, p }] }
// `c` is a run of two-letter country codes. `p` lists selling plan IDs in
// ascending order as base 36 numbers separated by commas: the first in
// full, each later one as the difference from the one before. Plans in a
// `deny` group cannot be bought in its countries. Plans in an `allow` group
// can be bought only in its countries.
// Only selling plans listed in the document are ever examined, so plans of
// other apps are never blocked. A missing or malformed document blocks
// nothing. Functions do not return a metafield above 10,000 bytes, so the
// server never publishes a larger document. This file must stay
// self-contained: it is compiled to Wasm.
// features/markets/markets.test.mjs checks it against the server's rules.

const messages = {
  en: "This preorder isn't offered for your country or delivery country. Remove it to continue.",
  fr: "Cette précommande n’est pas proposée pour votre pays ou votre pays de livraison. Retirez-la pour continuer.",
  es: "Esta preventa no se ofrece en tu país o país de entrega. Quítala para continuar.",
};

function code(value) {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(upper) ? upper : null;
}

// A market's consecutive plans often come from a single Shopify operation.
// Recognize a constant step without allocating one string for every ID.
// For irregular deltas, advance through each packed group and sorted cart
// once rather than decoding the entire group again per cart line.
function unpack(token) {
  const value = parseInt(token, 36);
  // Reject a partial parse of a malformed or truncated plan ID.
  return Number.isSafeInteger(value) &&
    value > 0 &&
    value.toString(36) === token
    ? value
    : null;
}
function intersects(text, plans) {
  if (typeof text !== "string" || !text) return false;
  const last = plans[plans.length - 1];
  const comma = text.indexOf(",");
  const first = unpack(comma < 0 ? text : text.slice(0, comma));
  if (!(first > 0) || first > last) return false;
  if (comma < 0) return plans.includes(first);
  const next = text.indexOf(",", comma + 1);
  if (next !== -1) {
    const stride = text.slice(comma, next);
    const repeats = (text.length - comma) / stride.length;
    if (
      Number.isInteger(repeats) &&
      stride.repeat(repeats) === text.slice(comma)
    ) {
      const step = unpack(stride.slice(1));
      if (!(step > 0)) return false;
      const end = first + step * repeats;
      if (end < plans[0]) return false;
      for (let i = 0; i < plans.length; i++) {
        const id = plans[i];
        if (id > end) break;
        if (id >= first && (id - first) % step === 0) return true;
      }
      return false;
    }
  }
  let plan = 0,
    total = first,
    offset = comma;
  while (total <= last) {
    while (plans[plan] < total) plan++;
    if (plans[plan] === total) return true;
    if (offset < 0) return false;
    const start = offset + 1;
    offset = text.indexOf(",", start);
    const delta = unpack(
      offset < 0 ? text.slice(start) : text.slice(start, offset),
    );
    if (!(delta > 0)) return false;
    total += delta;
  }
  return false;
}
function listed(run, country) {
  // A match spanning a country boundary must not count.
  let at = run.indexOf(country);
  while (at >= 0 && at % 2 === 1) at = run.indexOf(country, at + 1);
  return at >= 0;
}
function blocked(doc, plans, countries) {
  if (!doc || doc.v !== 2 || !plans.length || !countries.length) return false;
  plans.sort((a, b) => a - b);
  for (const mode of ["deny", "allow"]) {
    const list = doc[mode];
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (typeof group?.c !== "string") continue;
      if (
        countries.some(
          (country) => listed(group.c, country) === (mode === "deny"),
        ) &&
        intersects(group.p, plans)
      )
        return true;
    }
  }
  return false;
}
const numeric = /^\d{1,15}$/;
function planId(value) {
  if (typeof value !== "string") return null;
  const token = value.slice(value.lastIndexOf("/") + 1);
  return numeric.test(token) ? Number(token) : null;
}
export function blocks(doc, plan, countries) {
  const id = planId(String(plan ?? ""));
  return id !== null && blocked(doc, [id], countries.map(code).filter(Boolean));
}
export function cartValidationsGenerateRun(input) {
  const doc = input?.shop?.metafield?.jsonValue;
  if (!doc || doc.v !== 2) return { operations: [] };
  // Sorting once lets every applicable country group scan the cart in
  // ascending order. Duplicate IDs cannot change the outcome.
  const lines = input?.cart?.lines ?? [],
    plans = [];
  for (let i = 0; i < lines.length; i++) {
    const id = planId(lines[i]?.sellingPlanAllocation?.sellingPlan?.id);
    if (id !== null) plans.push(id);
  }
  const countries = new Set([code(input?.localization?.country?.isoCode)]);
  for (const group of input?.cart?.deliveryGroups ?? [])
    countries.add(code(group?.deliveryAddress?.countryCode));
  countries.delete(null);
  if (!blocked(doc, plans, [...countries])) return { operations: [] };
  const language = String(input?.localization?.language?.isoCode ?? "")
    .slice(0, 2)
    .toLowerCase();
  return {
    operations: [
      {
        validationAdd: {
          errors: [
            { message: messages[language] ?? messages.en, target: "$.cart" },
          ],
        },
      },
    ],
  };
}
