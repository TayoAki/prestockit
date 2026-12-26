// Checkout rule: a preorder selling plan cannot be bought from, or shipped
// to, a country whose market the merchant closed for that offer.
//
// The rules are the JSON document PreStockIt publishes to the shop
// metafield $app:markets / guard (features/markets/guard.js):
//   { v: 1, sets: [["CA","DE"]], plans: { "<selling plan id>": <set> },
//     rest: { "<selling plan id>": <set of allowed countries> } }
// Only selling plans listed in the document are ever examined, so plans of
// other apps are never blocked. A missing or malformed document blocks
// nothing. This file must stay self-contained: it is compiled to Wasm.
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

export function blocks(doc, plan, countries) {
  if (!doc || doc.v !== 1 || !Array.isArray(doc.sets)) return false;
  const id = String(plan ?? "")
    .split("/")
    .pop();
  if (!/^\d+$/.test(id)) return false;
  const codes = countries.map(code).filter(Boolean);
  const denied = doc.sets[doc.plans?.[id]];
  if (Array.isArray(denied) && codes.some((c) => denied.includes(c)))
    return true;
  const allowed = doc.sets[doc.rest?.[id]];
  if (Array.isArray(allowed) && codes.some((c) => !allowed.includes(c)))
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
  const refused = (input?.cart?.lines ?? []).some((line) =>
    blocks(doc, line?.sellingPlanAllocation?.sellingPlan?.id, countries),
  );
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
