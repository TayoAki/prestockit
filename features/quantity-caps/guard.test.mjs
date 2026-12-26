// The checkout validation Function in extensions/prestockit-cap-guard.
import test from "node:test";
import assert from "node:assert/strict";
import { cartValidationsGenerateRun as run } from "../../extensions/prestockit-cap-guard/src/cart_validations_generate_run.js";
import { guardValue } from "./engine.js";

const plan = "gid://shopify/SellingPlan/700";
function line(quantity, value, options = {}) {
  return {
    quantity,
    sellingPlanAllocation:
      options.plan === null
        ? null
        : { sellingPlan: { id: options.plan ?? plan } },
    merchandise: {
      __typename: "ProductVariant",
      id: "gid://shopify/ProductVariant/" + (options.id ?? "11"),
      title: options.title ?? "Large",
      product: { title: "Tee" },
      metafield: value === undefined ? null : { value },
    },
  };
}
const cart = (lines, language = "EN") => ({
  localization: { language: { isoCode: language } },
  cart: { lines },
});
const errors = (input) => run(input).operations[0].validationAdd.errors;
const rule = (left, max = null) =>
  JSON.stringify({ v: 1, plan: "700", left, max });

test("a cart within the limit passes with an empty error list", () => {
  assert.deepEqual(run(cart([line(2, rule(2))])), {
    operations: [{ validationAdd: { errors: [] } }],
  });
  assert.deepEqual(errors(cart([])), []);
  assert.deepEqual(errors({}), []);
});

test("more than what is left is refused, summed across lines of one variant", () => {
  assert.deepEqual(errors(cart([line(3, rule(2))])), [
    {
      message: "Only 2 units of Tee · Large are left for preorder.",
      target: "$.cart",
    },
  ]);
  assert.equal(errors(cart([line(1, rule(2)), line(2, rule(2))])).length, 1);
  assert.equal(
    errors(cart([line(1, rule(0))]))[0].message,
    "Tee · Large is no longer available for preorder.",
  );
  assert.equal(
    errors(cart([line(2, rule(1), { title: "Default Title" })]))[0].message,
    "Only 1 unit of Tee is left for preorder.",
  );
});

test("the per-order limit applies with or without a cap", () => {
  assert.equal(
    errors(cart([line(3, rule(null, 2))]))[0].message,
    "You can preorder up to 2 units of Tee · Large per order.",
  );
  assert.deepEqual(errors(cart([line(2, rule(10, 2))])), []);
  assert.equal(errors(cart([line(3, rule(10, 2))])).length, 1);
});

test("each capped variant is judged on its own", () => {
  const found = errors(
    cart([line(1, rule(1)), line(5, rule(1), { id: "12", title: "Small" })]),
  );
  assert.equal(found.length, 1);
  assert.match(found[0].message, /Small/);
});

test("ordinary sales of the same variant, and other plans, are never limited", () => {
  assert.deepEqual(errors(cart([line(50, rule(0), { plan: null })])), []);
  assert.deepEqual(
    errors(
      cart([line(50, rule(0), { plan: "gid://shopify/SellingPlan/701" })]),
    ),
    [],
  );
  assert.deepEqual(
    errors(
      cart([
        {
          quantity: 9,
          merchandise: { __typename: "CustomProduct" },
        },
      ]),
    ),
    [],
  );
});

test("unreadable or switched-off data never blocks a checkout", () => {
  for (const value of [
    undefined,
    "",
    "{",
    "null",
    "[]",
    JSON.stringify({ v: 1 }),
    JSON.stringify({ v: 2, plan: "700", left: 0, max: null }),
    JSON.stringify({ v: 1, plan: 700, left: 0, max: null }),
    JSON.stringify({ v: 1, plan: "700", left: -1, max: "2" }),
    JSON.stringify({ v: 1, plan: "700", left: 0.5, max: null }),
    "x".repeat(500),
  ])
    assert.deepEqual(errors(cart([line(99, value)])), [], String(value));
});

test("messages ship in English, French and Spanish", () => {
  const message = (language) =>
    errors(cart([line(3, rule(2))], language))[0].message;
  assert.match(message("FR"), /Il ne reste que 2 unités/);
  assert.match(message("ES"), /Solo quedan 2 unidades/);
  assert.match(message("fr-CA"), /Il ne reste/);
  assert.match(message("DE"), /Only 2 units/);
  for (const language of ["FR", "ES"]) {
    assert.ok(errors(cart([line(1, rule(0))], language))[0].message);
    assert.ok(errors(cart([line(3, rule(null, 1))], language))[0].message);
    assert.ok(errors(cart([line(2, rule(1))], language))[0].message);
  }
});

test("the server writes exactly what the Function reads", () => {
  const live = { plan: "700" };
  const value = guardValue({ cap: 5, hold_back: 1, per_order: 2 }, live, 3);
  assert.deepEqual(JSON.parse(value), { v: 1, plan: "700", left: 1, max: 2 });
  assert.equal(errors(cart([line(2, value)])).length, 1);
  assert.deepEqual(errors(cart([line(1, value)])), []);
  // Oversold: never a negative number.
  assert.equal(
    JSON.parse(guardValue({ cap: 5, hold_back: 0, per_order: null }, live, 9))
      .left,
    0,
  );
  // No live offer, or nothing to limit: the guard is off.
  assert.equal(
    guardValue({ cap: 5, hold_back: 0, per_order: null }, { plan: null }, 9),
    '{"v":1}',
  );
  assert.equal(
    guardValue({ cap: null, hold_back: 0, per_order: null }, live, 0),
    '{"v":1}',
  );
});
