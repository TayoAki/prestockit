import assert from "node:assert/strict";
import test from "node:test";
import { cartValidationsGenerateRun } from "./src/index.js";
import { cases, stress } from "./wasm-cases.mjs";

test("cap decisions agree with the checkout scenarios, including carts too large for the JS runtime budget", () => {
  for (const { name, input, expected } of [...cases, ...stress])
    assert.deepEqual(cartValidationsGenerateRun(input), expected, name);
});
test("split quantities use only the capped plan, including other sales of the same variant", () => {
  const source = cases[0].input.cart.lines[0];
  const other = {
    ...source,
    quantity: 500,
    sellingPlanAllocation: {
      sellingPlan: { id: "gid://shopify/SellingPlan/102" },
    },
  };
  for (const left of [null, 0, 1, 4, 17])
    for (const max of [null, 1, 2, 16]) {
      const item = {
        ...source.merchandise,
        metafield: { value: JSON.stringify({ v: 1, plan: "101", left, max }) },
      };
      const valid = { ...source, merchandise: item };
      for (let count = 1; count < 19; count++) {
        const lines = [
          other,
          valid,
          { ...other, sellingPlanAllocation: null },
          ...Array(count - 1).fill(valid),
          other,
        ];
        const errors = cartValidationsGenerateRun({ cart: { lines } })
          .operations[0].validationAdd.errors;
        assert.equal(
          errors.length,
          Number(count > (left ?? Infinity) || count > (max ?? Infinity)),
          JSON.stringify({ left, max, count }),
        );
      }
    }
});
