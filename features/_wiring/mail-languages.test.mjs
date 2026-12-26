// l10n -> mail-admin.html: with FEATURE_I18N on, the email design editor
// offers the 24 languages the server accepts. Without it, the three.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { locales } from "../i18n/t.js";

const source = readFileSync(
  new URL("../../mail-admin.html", import.meta.url),
  "utf8",
);
function mount(t) {
  const { window: w } = new JSDOM(source, {
    url: "https://example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const calls = [];
  w.mailAction = async (body) => {
    calls.push(JSON.parse(JSON.stringify(body)));
    return {};
  };
  const state = (features) => ({
    shop: "demo.myshopify.com",
    canManagePlan: true,
    canViewAlerts: true,
    mailTemplates: true,
    notifications: {
      jobs: [],
      signups: [],
      variants: [],
      window: {},
      pages: {},
    },
    features,
  });
  const options = () =>
    [...w.document.getElementById("mailDesignLocale").options].map(
      (option) => option.value,
    );
  return { w, calls, state, options };
}

test("the design editor offers every language the i18n feature lists", (t) => {
  const { w, state, options } = mount(t);
  const render = (features) => {
    try {
      w.renderMail(state(features));
    } catch {
      // Drawing the mail history needs a full server view. The language
      // list is set before that.
    }
  };
  render(undefined);
  assert.deepEqual(options(), ["en", "es", "fr"]);
  render({ i18n: { locales } });
  assert.deepEqual(options().sort(), [...locales].sort());
  const select = w.document.getElementById("mailDesignLocale");
  const german = [...select.options].find((option) => option.value === "de");
  assert.equal(german.textContent, "German");
  // Rendering again does not duplicate anything.
  render({ i18n: { locales } });
  assert.equal(options().length, locales.length);
  // The feature is switched off again: back to three, and a selection that
  // is no longer offered falls back to English.
  select.value = "de";
  render({ i18n: true });
  assert.deepEqual(options(), ["en", "es", "fr"]);
  assert.equal(select.value, "en");
  // Anything that is not a language code is ignored.
  render({ i18n: { locales: ["en", "<script>", 7, "pt-BR"] } });
  assert.deepEqual(options(), ["en", "es", "fr", "pt-BR"]);
});
