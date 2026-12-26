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
  ]) {
    assert.ok(!scopes.includes(scope), scope + " is requested by default");
    assert.ok(toml.includes(scope), scope + " is not listed");
  }
});

test("docs/flags.md lists every feature flag", () => {
  const flags = read("docs/flags.md");
  for (const { name, feature } of loaded) {
    assert.ok(feature.flag, name + " has a flag");
    assert.ok(flags.includes("`" + feature.flag + "`"), feature.flag);
  }
});
