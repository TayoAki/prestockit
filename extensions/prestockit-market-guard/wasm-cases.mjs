// Synthetic response shapes for src/cart_validations_generate_run.graphql.
const messages = {
  EN: "This preorder isn't offered for your country or delivery country. Remove it to continue.",
  FR: "Cette précommande n’est pas proposée pour votre pays ou votre pays de livraison. Retirez-la pour continuer.",
  ES: "Esta preventa no se ofrece en tu país o país de entrega. Quítala para continuar.",
};
function sample(
  name,
  {
    country = "US",
    delivery = [],
    language = "EN",
    plans = [101],
    doc = { v: 2, deny: [{ c: "CA", p: "2t" }], allow: [] },
  } = {},
  refused = false,
) {
  return {
    name,
    input: {
      localization: {
        country: { isoCode: country },
        language: { isoCode: language },
      },
      shop: { metafield: doc ? { jsonValue: doc } : null },
      cart: {
        lines: plans.map((id) => ({
          sellingPlanAllocation: id
            ? { sellingPlan: { id: "gid://shopify/SellingPlan/" + id } }
            : null,
        })),
        deliveryGroups: delivery.map((countryCode) => ({
          deliveryAddress: countryCode ? { countryCode } : null,
        })),
      },
    },
    expected: {
      operations: refused
        ? [
            {
              validationAdd: {
                errors: [{ message: messages[language], target: "$.cart" }],
              },
            },
          ]
        : [],
    },
  };
}
const deny = (p) => ({ v: 2, allow: [], deny: [{ c: "CA", p }] });
const allow = { v: 2, allow: [{ c: "USDE", p: "2t,3,2,8" }], deny: [] };
const crowded = Array.from({ length: 200 }, (_, i) => 2112345678901 + i);
const dense = deny("2t" + ",1".repeat(4650));
export const cases = [
  sample("open country"),
  sample("blocked origin", { country: "CA", language: "ES" }, true),
  sample(
    "second delivery blocked",
    { delivery: [null, "FR", "CA"], language: "FR" },
    true,
  ),
  sample("unrelated plans", { country: "CA", plans: [null, 115] }),
  sample("missing rules", { country: "CA", doc: null }),
  sample("malformed plan token", { country: "CA", doc: deny("2t!") }),
  sample("country boundary", {
    country: "AD",
    doc: { v: 2, deny: [{ c: "CADE", p: "2t" }], allow: [] },
  }),
  sample("allow list accepts both countries", { delivery: ["DE"], doc: allow }),
  sample(
    "irregular deltas match a later cart line",
    { delivery: ["CA"], plans: [450, 106, 5, 106, 4], doc: allow },
    true,
  ),
  sample("irregular deltas skip absent plans", {
    delivery: ["CA"],
    plans: [105, 103],
    doc: allow,
  }),
  sample("constant step gap", {
    country: "CA",
    doc: deny("2t,3,3"),
    plans: [102],
  }),
  sample(
    "constant step end",
    { country: "CA", doc: deny("2t,3,3"), plans: [107] },
    true,
  ),
  sample("dense document, 200 unrelated plans", {
    country: "CA",
    doc: dense,
    plans: crowded,
  }),
  sample(
    "dense document, final plan matches",
    { country: "CA", doc: dense, plans: [...crowded.slice(1), 4751] },
    true,
  ),
];
export const stress = [
  sample("irregular 9KB document, 200 unrelated plans", {
    country: "CA",
    doc: deny("2t" + ",1,2".repeat(2300)),
    plans: crowded,
  }),
];
