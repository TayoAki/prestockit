// The checkout validation Function in extensions/prestockit-cap-guard.
import test from "node:test";
import assert from "node:assert/strict";
import { cartValidationsGenerateRun as run } from "../../extensions/prestockit-cap-guard/src/cart_validations_generate_run.js";
import { readFileSync } from "node:fs";
import {
  closedValue,
  functionHandle,
  guardValue,
  key,
  namespace,
} from "./engine.js";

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

// Deliberate choice, explained in DESIGN.md ("When the Function cannot read
// its rule"): the Function fails open. The only writer of the metafield is
// this app's server, so a value the Function cannot read is our own fault or
// a newer format, and refusing would stop every checkout that holds the
// variant. The counter and the automatic pause still limit the offer.
test("a missing or malformed rule never blocks, and a damaged field disables only its own limit", () => {
  const value = (fields) => JSON.stringify({ v: 1, plan: "700", ...fields });
  // Nothing usable at all: no limit.
  for (const raw of [
    undefined,
    null,
    42,
    "",
    " ",
    "{",
    "null",
    "true",
    "7",
    '"text"',
    "[]",
    "{}",
    JSON.stringify({ v: 1 }),
    JSON.stringify({ v: "1", plan: "700", left: 0 }),
    JSON.stringify({ v: 2, plan: "700", left: 0, max: 1 }),
    JSON.stringify({ plan: "700", left: 0, max: 1 }),
    value({ plan: 700, left: 0 }),
    value({ plan: "", left: 0 }),
    value({ plan: "gid://shopify/SellingPlan/700", left: 0 }),
    value({ plan: "0700", left: 0 }),
    value({}),
    value({ left: null, max: null }),
    value({ left: "0", max: "1" }),
    value({ left: -1, max: -1 }),
    value({ left: 1.5, max: 0.5 }),
    value({ left: 1e300, max: 1e300 }),
    value({ left: {}, max: [] }),
    value({ left: 0 }) + "x",
    value({ left: 0, note: "x".repeat(400) }),
  ]) {
    const item = line(99, "placeholder");
    item.merchandise.metafield =
      raw === undefined
        ? null
        : raw === null
          ? { value: null }
          : { value: raw };
    assert.deepEqual(errors(cart([item])), [], String(raw));
  }
  // One readable limit beside a damaged one still applies.
  assert.equal(errors(cart([line(2, value({ left: 1, max: "x" }))])).length, 1);
  assert.equal(errors(cart([line(2, value({ left: -5, max: 1 }))])).length, 1);
  assert.deepEqual(errors(cart([line(1, value({ left: -5, max: 1 }))])), []);
  // Unknown extra fields are ignored.
  assert.equal(
    errors(cart([line(2, value({ left: 1, extra: true }))])).length,
    1,
  );
});

test("an input the Function does not expect yields a valid, empty result", () => {
  for (const input of [
    undefined,
    null,
    {},
    { cart: null },
    { cart: {} },
    { cart: { lines: null } },
    { cart: { lines: [null, {}, { merchandise: null }] } },
    {
      cart: {
        lines: [
          { quantity: 5, merchandise: { __typename: "CustomProduct" } },
          { quantity: 5, merchandise: { __typename: "ProductVariant" } },
        ],
      },
    },
  ])
    assert.deepEqual(run(input), {
      operations: [{ validationAdd: { errors: [] } }],
    });
  // A quantity that is not a whole number counts as nothing, and the other
  // lines of the same variant still count.
  const odd = line(1, rule(3));
  odd.quantity = 2.5;
  assert.deepEqual(errors(cart([odd, line(3, rule(3))])), []);
  assert.equal(errors(cart([odd, line(4, rule(3))])).length, 1);
});

test("one variant on several lines is judged on the sum, against both limits, once", () => {
  // Three lines of one variant: 2 + 2 + 1 against 4 left.
  const split = cart([line(2, rule(4)), line(2, rule(4)), line(1, rule(4))]);
  assert.equal(errors(split).length, 1);
  assert.match(errors(split)[0].message, /Only 4 units of Tee · Large/);
  // Exactly what is left, split over lines: allowed.
  assert.deepEqual(
    errors(cart([line(2, rule(4)), line(1, rule(4)), line(1, rule(4))])),
    [],
  );
  // The per-order limit is on the sum too.
  const each = cart([
    line(1, rule(9, 2)),
    line(1, rule(9, 2)),
    line(1, rule(9, 2)),
  ]);
  assert.match(errors(each)[0].message, /up to 2 units/);
  // A line of the same variant without the plan is not part of the sum.
  assert.deepEqual(
    errors(cart([line(2, rule(2)), line(50, rule(2), { plan: null })])),
    [],
  );
  // Zero left refuses even one unit.
  assert.match(
    errors(cart([line(1, rule(0))]))[0].message,
    /no longer available/,
  );
  // Every error targets the cart, the only target that is not a field.
  for (const error of [...errors(split), ...errors(each)]) {
    assert.deepEqual(Object.keys(error).sort(), ["message", "target"]);
    assert.equal(error.target, "$.cart");
  }
});

test("after an automatic pause the Function keeps refusing the paused plan, and only that plan", () => {
  const value = closedValue("700");
  assert.deepEqual(JSON.parse(value), {
    v: 1,
    plan: "700",
    left: 0,
    max: null,
  });
  // A cart filled before the pause still carries the plan.
  assert.match(
    errors(cart([line(1, value)]))[0].message,
    /no longer available/,
  );
  // An ordinary sale of the variant, or the next offer's plan, is free.
  assert.deepEqual(errors(cart([line(3, value, { plan: null })])), []);
  assert.deepEqual(
    errors(cart([line(3, value, { plan: "gid://shopify/SellingPlan/701" })])),
    [],
  );
});

test("the extension is configured as the current Function documentation describes", () => {
  const read = (path) =>
    readFileSync(
      new URL("../../extensions/prestockit-cap-guard/" + path, import.meta.url),
      "utf8",
    );
  const toml = read("shopify.extension.toml");
  assert.match(toml, /^api_version = "2026-10"$/m);
  assert.match(toml, /^\[\[extensions\]\]$/m);
  assert.match(toml, /^type = "function"$/m);
  assert.match(toml, new RegExp(`^handle = "${functionHandle}"$`, "m"));
  assert.match(toml, /^target = "cart\.validations\.generate\.run"$/m);
  assert.match(
    toml,
    /^input_query = "src\/cart_validations_generate_run\.graphql"$/m,
  );
  // Kebab-case of the camelCase export, as the CLI maps it.
  assert.match(toml, /^export = "cart-validations-generate-run"$/m);
  assert.equal(typeof run, "function");
  assert.equal(run.name, "cartValidationsGenerateRun");
  // The CLI writes uid itself. An empty placeholder is an error.
  assert.doesNotMatch(toml, /^\s*uid\s*=\s*""/m);
  // The CLI recognises a JavaScript function by src/index.js.
  assert.match(read("src/index.js"), /cart_validations_generate_run\.js/);
  // The input query reads the same metafield the server writes, through the
  // app-reserved namespace, and the plan of each line.
  const query = read("src/cart_validations_generate_run.graphql");
  assert.ok(
    query.includes(`metafield(namespace: "${namespace}", key: "${key}")`),
  );
  assert.match(namespace, /^\$app:/);
  assert.match(query, /sellingPlanAllocation\s*{\s*sellingPlan\s*{\s*id/);
  for (const locale of ["en.default", "fr", "es"]) {
    const text = JSON.parse(read(`locales/${locale}.json`));
    assert.ok(text.name && text.description, locale);
  }
});
