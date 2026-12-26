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

// Null-prototype tables: "constructor" or "__proto__" is never a language
// or a key.
const bare = (entries) =>
  Object.freeze(
    Object.assign(Object.create(null), Object.fromEntries(entries)),
  );
const tables = bare(
  locales.map((l) => [
    l,
    bare(
      Object.entries(
        JSON.parse(
          readFileSync(new URL("./strings/" + l + ".json", import.meta.url)),
        ),
      ),
    ),
  ]),
);
export const keys = Object.freeze(Object.keys(tables.en));

const exact = new Map(locales.map((l) => [l.toLowerCase(), l]));
// Deprecated ISO 639 codes that browsers, Java and older Shopify themes
// still send, mapped to the current code before anything else looks at them.
const aliases = new Map([
  ["iw", "he"],
  ["in", "id"],
  ["ji", "yi"],
  ["no", "nb"],
  ["nn", "nb"],
]);

// Map a BCP 47 tag ("de-AT", "pt_PT", "zh-Hant-HK", "no") to one of the
// supported languages, or undefined. `allowed` narrows the result, which is
// how the three-language behaviour is kept while the feature is off.
// The result is always one of our own codes, never a piece of the input, so
// it is safe in a file name, an HTML attribute or a database column.
export function resolveLocale(input, allowed = locales) {
  if (typeof input !== "string" || input.length > 35) return;
  const parts = input.trim().toLowerCase().split(/[-_]/);
  if (!/^[a-z]{2,3}$/.test(parts[0])) return;
  const rest = parts.slice(1);
  if (!rest.every((r) => /^[a-z0-9]{1,8}$/.test(r))) return;
  const base = aliases.get(parts[0]) ?? parts[0];
  let found = exact.get([base, ...rest].join("-"));
  if (!found) {
    if (base === "pt") found = rest.includes("pt") ? "pt-PT" : "pt-BR";
    else if (base === "zh")
      // An explicit script wins over the region: zh-Hans-HK is Simplified.
      found = rest.includes("hans")
        ? "zh-CN"
        : rest.includes("hant") ||
            rest.some((r) => ["tw", "hk", "mo"].includes(r))
          ? "zh-TW"
          : "zh-CN";
    else found = exact.get(base);
  }
  return found && Array.isArray(allowed) && allowed.includes(found)
    ? found
    : undefined;
}

// Text direction of a language tag: "rtl" or "ltr". None of the 24 shipped
// languages is right-to-left today. The answer is still computed, so a page
// that prints dir(locale) is already correct on the day Arabic or Hebrew is
// added (strings.test.mjs fails until every page does).
const rtlLanguages = new Set([
  "ar",
  "he",
  "fa",
  "ur",
  "ps",
  "sd",
  "ug",
  "yi",
  "dv",
  "ckb",
]);
const rtlScripts = new Set(["arab", "hebr", "thaa", "syrc", "nkoo", "adlm"]);
export function dir(locale) {
  if (typeof locale !== "string" || locale.length > 35) return "ltr";
  const [first, ...rest] = locale.trim().toLowerCase().split(/[-_]/);
  const base = aliases.get(first) ?? first;
  if (rest.some((r) => r === "latn" || r === "cyrl")) return "ltr";
  return rtlLanguages.has(base) || rest.some((r) => rtlScripts.has(r))
    ? "rtl"
    : "ltr";
}
// lang and dir for the <html> element or a mail container, from one of our
// own codes: pageAttributes("de") gives 'lang="de" dir="ltr"'.
export function pageAttributes(locale) {
  const lang = resolveLocale(locale) ?? "en";
  return 'lang="' + lang + '" dir="' + dir(lang) + '"';
}

export const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
// Bidirectional control characters. A value that carries one (a product
// title with a right-to-left override, for example) could visually reorder
// the sentence around it, so tText and tHtml remove them from values.
const bidiControls = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const rtlCharacter = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
const FSI = "\u2068",
  PDI = "\u2069";

function template(locale, key) {
  const table = tables[resolveLocale(locale) ?? "en"];
  const text =
    typeof key !== "string"
      ? undefined
      : Object.hasOwn(table, key)
        ? table[key]
        : Object.hasOwn(tables.en, key)
          ? tables.en[key]
          : undefined;
  if (typeof text !== "string") throw Error("Unknown translation key");
  return text;
}
// One pass over the template, so a value that itself contains "{name}" is
// never expanded again.
function fill(text, vars, literal, value) {
  let out = "",
    last = 0;
  for (const match of text.matchAll(/\{([a-z_]+)\}/g)) {
    const name = match[1];
    if (
      vars === null ||
      typeof vars !== "object" ||
      !Object.hasOwn(vars, name) ||
      !["string", "number", "bigint"].includes(typeof vars[name])
    )
      throw Error("Missing translation variable");
    out += literal(text.slice(last, match.index)) + value(String(vars[name]));
    last = match.index + match[0].length;
  }
  return out + literal(text.slice(last));
}
const same = (s) => s;

// t("de", "portal.refund", { amount: "€20,00" }).
// Falls back to English for an unknown language, and for a key that a
// language file lacks. A key that English lacks, or a missing variable, is a
// programming error and throws, so a test catches it before a buyer sees a
// raw key or a "{placeholder}". A variable must be a string, a number or a
// bigint. The result is plain text: escape it before putting it in HTML, or
// use tHtml.
export function t(locale, key, vars) {
  return fill(template(locale, key), vars, same, same);
}

// The same sentence for a plain-text mail body or subject. Values lose any
// bidirectional control characters, and a value whose direction differs
// from the sentence (a Hebrew product title in an English mail, any value in
// a right-to-left language) is wrapped in FSI…PDI isolates so it cannot
// reorder the words around it. Values in the common case are untouched.
export function tText(locale, key, vars) {
  const rtl = dir(resolveLocale(locale) ?? "en") === "rtl";
  return fill(template(locale, key), vars, same, (raw) => {
    const value = raw.replace(bidiControls, "");
    return rtl || rtlCharacter.test(value) ? FSI + value + PDI : value;
  });
}

// The same sentence as an HTML fragment: the copy and every value are
// escaped, and each value sits in <bdi> so an order number, a date, an
// email address or a product title keeps its own direction inside the
// sentence. Do not escape the result again.
export function tHtml(locale, key, vars) {
  return fill(
    template(locale, key),
    vars,
    escapeHtml,
    (raw) => "<bdi>" + escapeHtml(raw.replace(bidiControls, "")) + "</bdi>",
  );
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
//     application's database wrapper here when its flag is on, so this one
//     is exact per application.
//   - withdrawalPage(req, res, done) in alert-link.js: it only has the
//     request and calls pageLocales() without an argument, which follows
//     the most recently built application in this process. Production
//     builds exactly one. pageLocales(env) is exact for any number of
//     applications: a caller that has `env` should pass it (the change to
//     alert-link.js and server.js is listed in docs/verification/i18n.md).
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
// Always one of the two frozen lists, so a caller may compare by identity.
export const pageLocales = (env) =>
  (env !== null && typeof env === "object" ? enabled(env) : latest)
    ? locales
    : legacyLocales;
