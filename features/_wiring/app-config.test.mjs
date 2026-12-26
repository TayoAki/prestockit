// The owner-facing configuration documents name everything the feature
// modules need: every webhook topic, every flag.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadFeatures } from "../../registry.js";

const read = (path) =>
  readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const loaded = await loadFeatures(new URL("..", import.meta.url));

test("shopify.app.example.toml names every webhook topic a feature handles, with the feature", () => {
  const toml = read("shopify.app.example.toml");
  const lines = toml.split("\n");
  for (const { name, feature } of loaded)
    for (const topic of Object.keys(feature.webhooks ?? {})) {
      const at = lines.findIndex((line) =>
        new RegExp('^#?\\s*"' + topic.replace("/", "\\/") + '",').test(line),
      );
      assert.ok(at > 0, topic + " is not listed");
      // The comment directly above or beside the topic names the feature.
      let note = lines[at];
      for (let i = at - 1; i >= 0 && /^\s*#?\s*#/.test(lines[i]); i--)
        note = lines[i] + note;
      assert.ok(note.includes(name), topic + " does not name " + name);
    }
  // Everything requested by default is justified for review.
  const scopes = /^scopes = "([^"]+)"/m.exec(toml)[1].split(",");
  const notes = read("docs/review-notes.md");
  for (const scope of scopes)
    assert.ok(notes.includes("**" + scope + ".**"), scope);
  // Scopes of switched-off features are listed, not requested.
  for (const scope of [
    "write_customers",
    "write_payment_mandate",
    "read_payment_mandate",
    "read_customer_payment_methods",
    "write_merchant_managed_fulfillment_orders",
    "read_locales",
    "read_translations",
    "read_publications",
    "write_draft_orders",
    "read_draft_orders",
    "read_payment_terms",
    "read_markets",
    "read_themes",
    "read_validations",
  ]) {
    assert.ok(!scopes.includes(scope), scope + " is requested by default");
    assert.ok(toml.includes(scope), scope + " is not listed");
  }
  // Each scope of a switched-off feature is listed with the feature that
  // needs it, and the scopes a feature cannot work without are in the
  // "every feature switched on" line.
  const table = toml.slice(
    toml.indexOf("# Scopes for feature modules that are OFF by default"),
    toml.indexOf("# No extra scope:"),
  );
  const rowOf = (scope, feature) =>
    table
      .split("\n")
      .some(
        (line) =>
          new RegExp("^#\\s+" + scope + "\\b").test(line) &&
          line.includes(feature),
      );
  for (const [scope, feature] of [
    ["read_payment_terms", "deposits (FEATURE_DEPOSITS)"],
    ["read_customer_payment_methods", "deposits (FEATURE_DEPOSITS)"],
    ["read_customers", "cancellation (FEATURE_CANCELLATION)"],
    ["read_customers", "signup (FEATURE_SIGNUP)"],
    ["read_customers", "channels (FEATURE_CHANNELS)"],
    ["read_markets", "markets (FEATURE_MARKETS)"],
    ["read_themes", "storefront-check (FEATURE_STOREFRONT_CHECK)"],
    ["read_validations", "quantity-caps (FEATURE_QUANTITY_CAPS)"],
    ["read_publications", "channels (FEATURE_CHANNELS)"],
    ["read_locales", "i18n (FEATURE_I18N)"],
  ])
    assert.ok(rowOf(scope, feature), scope + " does not name " + feature);
  const everything = /^# scopes = "([^"]+)"/m.exec(toml)[1].split(",");
  for (const scope of [...scopes, "read_payment_terms", "write_customers"])
    assert.ok(everything.includes(scope), scope + " missing when all is on");
  // Optional scopes are never in that line: the features work without them.
  for (const scope of ["read_markets", "read_themes", "read_validations"])
    assert.ok(!everything.includes(scope), scope);
  // The account endpoints need read_customers, which is requested.
  assert.ok(scopes.includes("read_customers"));
});

test("docs/flags.md lists every feature flag", () => {
  const flags = read("docs/flags.md");
  for (const { name, feature } of loaded) {
    assert.ok(feature.flag, name + " has a flag");
    assert.ok(flags.includes("`" + feature.flag + "`"), feature.flag);
  }
});
