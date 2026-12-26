// Shared buyer-facing server strings: emails, the withdrawal page and the
// preorder portal. One JSON table per language in ./strings/, every table
// key-for-key identical to en.json (i18n.test.mjs enforces it).
//
// This file imports nothing from the application, so mail.js and
// alert-link.js can import it without a cycle through feature-kit.js.
import { readFileSync } from "node:fs";

// The first three are the reviewed originals. The rest are machine
// translated, see docs/translations.md.
export const legacyLocales = Object.freeze(["en", "es", "fr"]);
export const locales = Object.freeze([
  ...legacyLocales,
  "de",
  "it",
  "pt-BR",
  "pt-PT",
  "nl",
  "da",
  "sv",
  "nb",
  "fi",
  "pl",
  "cs",
  "tr",
  "ja",
  "ko",
  "zh-CN",
  "zh-TW",
  "th",
  "vi",
  "hi",
  "id",
  "ro",
]);
export const machineTranslated = Object.freeze(
  locales.filter((l) => !legacyLocales.includes(l)),
);

const tables = Object.freeze(
  Object.fromEntries(
    locales.map((l) => [
      l,
      Object.freeze(
        JSON.parse(
          readFileSync(new URL("./strings/" + l + ".json", import.meta.url)),
        ),
      ),
    ]),
  ),
);
export const keys = Object.freeze(Object.keys(tables.en));

const exact = new Map(locales.map((l) => [l.toLowerCase(), l]));

// Map a BCP 47 tag ("de-AT", "pt_PT", "zh-Hant-HK", "no") to one of the
// supported languages, or undefined. `allowed` narrows the result, which is
// how the three-language behaviour is kept while the feature is off.
export function resolveLocale(input, allowed = locales) {
  if (typeof input !== "string" || input.length > 35) return;
  const parts = input.trim().toLowerCase().split(/[-_]/);
  if (!/^[a-z]{2,3}$/.test(parts[0])) return;
  const rest = parts.slice(1);
  let found = exact.get(parts.join("-"));
  if (!found) {
    const base = parts[0];
    if (base === "pt") found = rest.includes("pt") ? "pt-PT" : "pt-BR";
    else if (base === "zh")
      found =
        rest.includes("hant") ||
        rest.some((r) => ["tw", "hk", "mo"].includes(r))
          ? "zh-TW"
          : "zh-CN";
    else if (base === "no" || base === "nn") found = "nb";
    else found = exact.get(base);
  }
  return found && allowed.includes(found) ? found : undefined;
}

// t("de", "portal.refund", { amount: "€20,00" }).
// Falls back to English for an unknown language. An unknown key or a missing
// variable is a programming error and throws, so a test catches it before a
// buyer sees a raw key or a "{placeholder}". The result is plain text:
// escape it before putting it in HTML.
export function t(locale, key, vars) {
  const table = tables[resolveLocale(locale) ?? "en"];
  const text = Object.hasOwn(table, key)
    ? table[key]
    : Object.hasOwn(tables.en, key)
      ? tables.en[key]
      : undefined;
  if (text === undefined) throw Error("Unknown translation key");
  return text.replace(/\{([a-z_]+)\}/g, (_, name) => {
    if (!vars || !Object.hasOwn(vars, name) || vars[name] == null)
      throw Error("Missing translation variable");
    return String(vars[name]);
  });
}

// Pick the page language from Accept-Language. Works on an Express request.
export function negotiate(req, allowed = locales) {
  for (const tag of req.acceptsLanguages()) {
    const found = resolveLocale(tag, allowed);
    if (found) return found;
  }
  return "en";
}

// Activation. The feature flag is FEATURE_I18N. Code that has `env` checks
// it directly with enabled(env). Two built-in call sites do not receive
// `env` and their signatures belong to shared files:
//   - rememberLocale(d, ...) in mail.js: the feature registers each built
//     application's database wrapper here when its flag is on.
//   - withdrawalPage(req, res, done) in alert-link.js: it only has the
//     request, so it follows the most recently built application in this
//     process. Production builds exactly one.
export const enabled = (env) => env?.FEATURE_I18N === "1";
const active = new WeakSet();
let latest = false;
export function activate(d) {
  active.add(d);
  latest = true;
}
export function reset() {
  latest = false;
}
export const activeFor = (d) => active.has(d);
export const pageLocales = () => (latest ? locales : legacyLocales);
