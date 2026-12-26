import assert from "node:assert/strict";
import test from "node:test";
import { guardBlocks, packPlans } from "../../features/markets/rules.js";
import { cartValidationsGenerateRun } from "./src/index.js";

test("the sorted checkout scan agrees with market publishing for regular and irregular plan sequences", () => {
  const first = 7112345678012;
  const dense = Array.from({ length: 250 }, (_, i) => first + i * 32768);
  const irregular = Array.from(
    { length: 50 },
    (_, i) => first + 1 + i * (i + 52),
  );
  const list = [
    { c: "CADE", p: packPlans(dense) },
    { c: "FRUS", p: packPlans(irregular) },
  ];
  const carts = [
    [first - 4, first + 2, first + 3, first + 4],
    [first + 103, first + 1, first, first + 103],
    [dense.at(-1), first - 1, dense.at(-1)],
    [irregular.at(-1), first + 4, first - 1],
    [dense.at(-1) - 1, first - 1, dense.at(-1) + 1],
    [first - 10],
    ...irregular.flatMap((id) => [
      [id, id + 1],
      [id - 1, id + 1],
    ]),
  ];
  for (const allow of [false, true]) {
    const doc = { v: 2, deny: allow ? [] : list, allow: allow ? list : [] };
    for (const plans of carts)
      for (const countries of [
        ["AD"],
        ["CA"],
        ["DE", "US"],
        ["FR", "GB", "CA"],
        ["US", "US"],
      ]) {
        const input = {
          shop: { metafield: { jsonValue: doc } },
          localization: { country: { isoCode: countries[0] } },
          cart: {
            lines: plans.map((id) => ({
              sellingPlanAllocation: {
                sellingPlan: { id: "gid://shopify/SellingPlan/" + id },
              },
            })),
            deliveryGroups: countries
              .slice(1)
              .map((countryCode) => ({ deliveryAddress: { countryCode } })),
          },
        };
        const result = cartValidationsGenerateRun(input);
        assert.equal(
          result.operations.length !== 0,
          plans.some((id) => guardBlocks(doc, id, countries)),
          JSON.stringify({ allow, plans, countries }),
        );
      }
  }
});
