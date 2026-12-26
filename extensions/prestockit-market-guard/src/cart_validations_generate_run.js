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
function listed(run, country) {
  if (typeof run !== "string") return false;
  for (let at = 0; at + 2 <= run.length; at += 2)
    if (run.slice(at, at + 2) === country) return true;
  return false;
}

export function blocks(doc, plan, countries) {
  if (!doc || doc.v !== 2) return false;
  const text = String(plan ?? "")
    .split("/")
    .pop();
  if (!/^\d{1,15}$/.test(text)) return false;
  const id = Number(text);
  const codes = countries.map(code).filter(Boolean);
  for (const group of Array.isArray(doc.deny) ? doc.deny : [])
    if (packed(group?.p, id) && codes.some((c) => listed(group.c, c)))
      return true;
  for (const group of Array.isArray(doc.allow) ? doc.allow : [])
    if (packed(group?.p, id) && codes.some((c) => !listed(group.c, c)))
      return true;
  return false;
}

export function cartValidationsGenerateRun(input) {
  const doc = input?.shop?.metafield?.jsonValue;
  const countries = [
    input?.localization?.country?.isoCode,
    ...(input?.cart?.deliveryGroups ?? []).map(
      (group) => group?.deliveryAddress?.countryCode,
    ),
  ];
  // Each distinct plan is looked up once, however many lines carry it.
  const plans = new Set(
    (input?.cart?.lines ?? [])
      .map((line) => line?.sellingPlanAllocation?.sellingPlan?.id)
      .filter(Boolean),
  );
  const refused = [...plans].some((plan) => blocks(doc, plan, countries));
  if (!refused) return { operations: [] };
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
