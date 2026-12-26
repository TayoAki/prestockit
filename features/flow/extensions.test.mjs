// The extension files and the server must agree on handles, names and field
// keys: Shopify routes by them and rejects a payload with a missing field.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { actions, triggers } from "./definitions.js";

const root = new URL("../../extensions/", import.meta.url);
// Just enough TOML for these files: one [[extensions]] table and a list of
// [[settings.fields]] tables with string or boolean values.
function read(directory) {
  const extension = {};
  const fields = [];
  let target = extension;
  for (const line of readFileSync(
    new URL(directory + "/shopify.extension.toml", root),
    "utf8",
  ).split("\n")) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    if (text === "[[extensions]]" || text === "[settings]") continue;
    if (text === "[[settings.fields]]") {
      fields.push((target = {}));
      continue;
    }
    const match = /^([a-z_]+) = (.+)$/.exec(text);
    assert.ok(match, directory + ": " + text);
    target[match[1]] = JSON.parse(match[2]);
  }
  return { ...extension, fields };
}
const found = Object.fromEntries(
  readdirSync(root)
    .filter((name) => name.startsWith("flow-"))
    .map((name) => [name, read(name)]),
);
test("Flow action and trigger descriptions fit Shopify's release limit", () => {
  for (const [name, extension] of Object.entries(found)) {
    if (name === "flow-lifecycle") continue;
    assert.ok(extension.description?.length <= 140, name);
  }
});

const sample = {
  productId: "7",
  variantId: "42",
  variantTitle: "Blue mug",
  waiting: 3,
  email: "buyer@example.test",
  productUrl: "https://demo.test/p",
  removeUrl: "https://app.test/forget/x",
  language: "en",
  orderId: "1001",
  units: 2,
  wholeOrder: true,
  previousDate: "2027-03-01",
  newDate: "2027-04-01",
  cap: 10,
};
const reference = {
  product_reference: "product_id",
  order_reference: "order_id",
  customer_reference: "customer_id",
};
const kinds = {
  single_line_text_field: "string",
  email: "string",
  url: "string",
  number_decimal: "number",
  boolean: "boolean",
};

test("every trigger has an extension whose fields equal the payload it sends", () => {
  const handles = new Set();
  for (const [topic, definition] of Object.entries(triggers)) {
    const extension = found["flow-trigger-" + definition.handle];
    assert.ok(extension, topic);
    assert.equal(extension.type, "flow_trigger");
    assert.equal(extension.handle, definition.handle);
    assert.equal(extension.name, definition.name);
    assert.ok(extension.description.length > 20);
    assert.match(definition.handle, /^[a-z0-9-]+$/);
    assert.ok(!handles.has(definition.handle));
    handles.add(definition.handle);
    const input = Object.fromEntries(
      Object.keys(definition.schema.shape).map((key) => [key, sample[key]]),
    );
    const payload = definition.fields(definition.schema.parse(input));
    // Shopify requires every declared field, under exactly this key.
    assert.deepEqual(
      Object.keys(payload).sort(),
      extension.fields.map((f) => reference[f.type] ?? f.key).sort(),
      topic,
    );
    for (const field of extension.fields) {
      if (reference[field.type]) {
        assert.equal(field.key, undefined);
        assert.equal(typeof payload[reference[field.type]], "number");
        continue;
      }
      // Custom trigger keys may contain only letters and spaces.
      assert.match(field.key, /^[A-Za-z][A-Za-z ]*$/);
      assert.equal(typeof payload[field.key], kinds[field.type], field.key);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 50000);
  }
  // Only the delivery trigger may carry a buyer address.
  for (const [name, extension] of Object.entries(found))
    if (extension.type === "flow_trigger")
      assert.equal(
        extension.fields.some((f) => f.type === "email"),
        name === "flow-trigger-restock-alert-delivery",
      );
});

test("every action has an extension pointing at the signed endpoint", () => {
  for (const [handle, schema] of Object.entries(actions)) {
    const extension = found["flow-action-" + handle];
    assert.ok(extension, handle);
    assert.equal(extension.type, "flow_action");
    assert.equal(extension.handle, handle);
    assert.equal(extension.runtime_url, "/f/flow/action");
    assert.deepEqual(
      extension.fields.map((f) => f.key).sort(),
      Object.keys(schema.shape).sort(),
    );
    for (const field of extension.fields) {
      // A field is required in Flow exactly when the action needs it.
      assert.equal(
        field.required,
        !schema.shape[field.key].safeParse(undefined).success,
      );
      assert.ok(field.name && field.description);
    }
  }
});

test("the lifecycle callback and no stray Flow extension exist", () => {
  assert.equal(found["flow-lifecycle"].type, "flow_trigger_lifecycle_callback");
  assert.equal(found["flow-lifecycle"].url, "/f/flow/lifecycle");
  assert.equal(
    Object.keys(found).length,
    Object.keys(triggers).length + Object.keys(actions).length + 1,
  );
  for (const name of Object.keys(found))
    assert.ok(existsSync(new URL(name + "/shopify.extension.toml", root)));
});

// Rules read from shopify.dev (Flow triggers reference, actions reference
// and "Track lifecycle events"), so `shopify app deploy` does not refuse a
// file for its spelling.
test("extension files follow Shopify's documented naming rules", () => {
  const references = new Set([
    "customer_reference",
    "order_reference",
    "product_reference",
  ]);
  const triggerTypes = new Set([
    "boolean",
    "email",
    "single_line_text_field",
    "number_decimal",
    "url",
  ]);
  const actionTypes = new Set([
    ...triggerTypes,
    "multi_line_text_field",
    "number_integer",
  ]);
  for (const [name, extension] of Object.entries(found)) {
    // "Must only contain alphanumeric characters and hyphens."
    assert.match(extension.handle, /^[a-z0-9]+(-[a-z0-9]+)*$/, name);
    assert.ok(extension.name, name);
    if (extension.type === "flow_trigger_lifecycle_callback") continue;
    assert.ok(extension.description, name);
    for (const field of extension.fields) {
      if (references.has(field.type)) {
        // A reference field takes no key: its payload key is fixed.
        assert.equal(field.key, undefined, name);
        continue;
      }
      if (extension.type === "flow_trigger") {
        assert.ok(triggerTypes.has(field.type), name + " " + field.type);
        // "Should only contain alphabetic values or spaces."
        assert.match(field.key, /^[A-Za-z]+( [A-Za-z]+)*$/, name);
        // Trigger fields have no name or required property.
        assert.equal(field.name, undefined, name);
        assert.equal(field.required, undefined, name);
      } else {
        assert.ok(actionTypes.has(field.type), name + " " + field.type);
        assert.match(field.key, /^[a-z]+$/, name);
      }
    }
    // A relative URL starts with exactly one slash.
    if (extension.type === "flow_action")
      assert.match(extension.runtime_url, /^\/[^/]/, name);
  }
  assert.match(found["flow-lifecycle"].url, /^\/[^/]/);
});
