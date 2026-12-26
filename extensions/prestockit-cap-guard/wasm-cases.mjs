// Synthetic response shapes for src/cart_validations_generate_run.graphql.
const line = (
  number,
  { quantity = 1, left = 2, max = 5, plan = number, raw } = {},
) => ({
  quantity,
  sellingPlanAllocation:
    plan === null
      ? null
      : { sellingPlan: { id: "gid://shopify/SellingPlan/" + plan } },
  merchandise: {
    __typename: "ProductVariant",
    id: "gid://shopify/ProductVariant/" + (40000000000000 + number),
    title: "Blue",
    product: { title: "Mug" },
    metafield: {
      value: raw ?? JSON.stringify({ v: 1, plan: String(number), left, max }),
    },
  },
});
function sample(name, lines, errors = [], language = "EN") {
  return {
    name,
    input: {
      localization: { language: { isoCode: language } },
      cart: { lines },
    },
    expected: {
      operations: [
        {
          validationAdd: {
            errors: errors.map((message) => ({ message, target: "$.cart" })),
          },
        },
      ],
    },
  };
}
const variants = (count, opts) =>
  Array.from({ length: count }, (_, i) => line(2112345678901 + i, opts));
const two = "Only 2 units of Mug · Blue are left for preorder.";
export const cases = [
  sample("split exactly at limit", [line(101), line(101)]),
  sample(
    "same variant split above limit",
    [line(101), line(101, { quantity: 2 })],
    [two],
  ),
  sample("ignore ordinary sales and other plans", [
    line(101, { quantity: 2 }),
    line(101, { quantity: 50, plan: null }),
    line(101, { quantity: 50, plan: 999 }),
  ]),
  sample(
    "per-order cap",
    [line(101, { quantity: 3, left: null, max: 2 })],
    ["You can preorder up to 2 units of Mug · Blue per order."],
  ),
  sample(
    "stock limit takes priority after a split",
    [line(101, { quantity: 2, max: 1 }), line(101, { max: 1 })],
    [two],
  ),
  sample(
    "closed plan",
    [line(101, { left: 0 })],
    ["Mug · Blue n’est plus disponible en précommande."],
    "FR",
  ),
  sample("unreadable metafield", [line(101, { raw: "{" })]),
  sample("200 ordinary purchases", variants(200, { plan: null })),
  sample("100 distinct preorder variants", variants(100)),
  sample(
    "200 lines of one preorder",
    Array.from({ length: 200 }, () => line(101)),
    [two],
  ),
  sample(
    "200 over-limit variants",
    variants(200, { quantity: 3 }),
    Array(5).fill(two),
  ),
];
export const stress = [sample("200 distinct preorder variants", variants(200))];
