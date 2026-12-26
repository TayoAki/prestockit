// Table-driven checks over every language: completeness, placeholders,
// interpolation safety, and every server-rendered page or mail that prints
// these strings (the withdrawal page in alert-link.js, the designed mail in
// mail.js). Shared files are exercised, never edited: what they still need
// is listed in docs/verification/i18n.md under "Shared edits".
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { withdrawalStyle } from "../../alert-link.js";
import { applyMailDesign, rememberLocale } from "../../mail.js";
import {
  dir,
  escapeHtml,
  keys,
  legacyLocales,
  locales,
  machineTranslated,
  pageAttributes,
  resolveLocale,
  t,
  tHtml,
  tText,
} from "./index.js";
import { pageLocales } from "./t.js";

const shop = "themelizard.myshopify.com";
const features = (await loadFeatures(new URL("../", import.meta.url))).filter(
  ({ name }) => name === "i18n",
);
const stringsDir = new URL("./strings/", import.meta.url);
const raw = Object.fromEntries(
  locales.map((l) => [
    l,
    readFileSync(new URL(l + ".json", stringsDir), "utf8"),
  ]),
);
const tables = Object.fromEntries(locales.map((l) => [l, JSON.parse(raw[l])]));
const english = tables.en;

// The one placeholder syntax of the server strings is {name}, filled by
// t() in t.js. No caller uses %s, ${...}, {{ }} or ICU plural forms, so any
// of those in a string is a mistake.
const placeholders = (s) => [...s.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
const sample = {
  title: "Tee",
  order: "#1001",
  date: "8 January 2099",
  amount: "€20.00",
  count: 2,
};

function fixture(flag = "1") {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_I18N: flag,
    MAIL_TEMPLATES: "1",
  };
  const api = {
    session: { decodeSessionToken: async () => ({}) },
    auth: { tokenExchange: async () => ({}) },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async () => false },
  };
  const { app, d } = build(env, () => api, { features });
  d.run("insert into stores(shop) values(?)", shop);
  return { app, d, env };
}

// ------------------------------------------------------------ the tables

test("there are 24 languages, one file each", () => {
  assert.equal(locales.length, 24);
  assert.equal(new Set(locales).size, 24);
  assert.deepEqual(
    readdirSync(stringsDir).sort(),
    locales.map((l) => l + ".json").sort(),
  );
  assert.deepEqual([...legacyLocales, ...machineTranslated], [...locales]);
  // Every code is canonical: it resolves to itself.
  for (const l of locales) assert.equal(resolveLocale(l), l);
});

for (const l of locales)
  test("strings " + l + ": complete, clean, placeholders intact", () => {
    const table = tables[l];
    // JSON.parse keeps the last of two equal keys silently.
    assert.equal(
      (raw[l].match(/^\s*"(?:[^"\\]|\\.)+"\s*:/gm) ?? []).length,
      Object.keys(table).length,
      "duplicate key",
    );
    // Every English key, no extra one, in the same order.
    assert.deepEqual(Object.keys(table), Object.keys(english));
    assert.deepEqual(Object.keys(table), [...keys]);
    for (const key of keys) {
      const text = table[key];
      const where = l + " " + key;
      assert.equal(typeof text, "string", where);
      assert.ok(text.length > 0 && text.trim() === text, where);
      assert.equal(text.normalize("NFC"), text, where + " is not NFC");
      // No markup, no entity, no control, invisible or bidi character.
      assert.doesNotMatch(text, /[<>]/, where);
      assert.doesNotMatch(text, /&(?:#\d+|#x[0-9a-f]+|[a-z]+\d*);/i, where);
      assert.doesNotMatch(
        text,
        /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\uFFFD]/,
        where,
      );
      assert.doesNotMatch(text, / {2}|\u00A0{2}|\u00A0 | \u00A0 /, where);
      // The same variables as English, each the same number of times.
      assert.deepEqual(
        placeholders(text).sort(),
        placeholders(english[key]).sort(),
        where,
      );
      // Nothing left once the placeholders are taken out: no stray or
      // unbalanced brace, no translated, spaced, capitalised or full-width
      // placeholder, and no other template syntax.
      const rest = text.replace(/\{[a-z_]+\}/g, "");
      assert.doesNotMatch(rest, /[{}｛｝]/, where);
      assert.doesNotMatch(rest, /%[sd@]|%\d\$|\$\{|\$\d|\{\{|\}\}/, where);
      // Each placeholder really is filled.
      const filled = t(l, key, sample);
      assert.doesNotMatch(filled, /[{}]/, where);
      for (const name of placeholders(english[key]))
        assert.ok(filled.includes(String(sample[name])), where);
      // A string is one line: mail.js splits bodies on line breaks.
      assert.ok(text.length <= 400, where);
    }
    // Default subjects must pass the template editor's copy rule.
    for (const key of [
      "mail.restockSubject",
      "mail.delaySubject",
      "mail.confirmSubject",
      "mail.cancelledSubject",
    ]) {
      assert.ok(table[key].length <= 120, l + " " + key);
      assert.doesNotMatch(table[key], /[\[\]]|https?:|www\.|@/i, l + " " + key);
    }
  });

test("no machine-translated sentence was left in English", () => {
  // A sentence of four words or more that is identical to English is
  // untranslated. Shorter strings may legitimately be the same word
  // (Swedish "Order {order}") and are only reported.
  const suspicious = [];
  for (const l of locales.filter((x) => x !== "en"))
    for (const key of keys) {
      if (tables[l][key] !== english[key]) continue;
      const words = english[key].split(/\s+/).length;
      assert.ok(words < 4, l + " " + key + " is untranslated");
      suspicious.push(l + " " + key);
    }
  // Reviewed and accepted. Anything new here needs a look.
  assert.deepEqual(suspicious, ["sv portal.order"]);
  // Languages that do not use the Latin script must not contain English
  // words (a half-translated sentence).
  const scripts = {
    ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
    ko: /[\uAC00-\uD7AF]/,
    "zh-CN": /[\u4E00-\u9FFF]/,
    "zh-TW": /[\u4E00-\u9FFF]/,
    th: /[\u0E00-\u0E7F]/,
    hi: /[\u0900-\u097F]/,
  };
  for (const [l, script] of Object.entries(scripts))
    for (const key of keys) {
      const text = tables[l][key].replace(/\{[a-z_]+\}/g, "");
      assert.match(text, script, l + " " + key);
      assert.doesNotMatch(text, /[A-Za-z]{4,}/, l + " " + key);
    }
  // Chinese variants are really different files.
  const differing = keys.filter(
    (k) => tables["zh-CN"][k] !== tables["zh-TW"][k],
  ).length;
  assert.ok(differing > keys.length / 2);
  assert.ok(
    keys.filter((k) => tables["pt-BR"][k] !== tables["pt-PT"][k]).length > 5,
  );
});

test("full-sentence templates replace the fragments that were joined to a value", () => {
  for (const l of locales) {
    // One sentence with the product title inside it, wherever the language
    // wants it.
    const stock = t(l, "mail.stock_line", { title: "Tee" });
    assert.equal(stock.split("Tee").length, 2, l);
    assert.ok(stock.length > t(l, "mail.stock").length, l);
    // The order name and the original date sit inside their sentences too.
    const delay = t(l, "mail.delay_line", { order: "#1001" });
    assert.ok(delay.startsWith(t(l, "mail.delay")), l);
    assert.equal(delay.split("#1001").length, 2, l);
    const item = t(l, "mail.item_line", {
      count: 2,
      title: "Tee",
      date: "8 January 2099",
    });
    assert.match(item, /^2 × Tee\s?[(（].*8 January 2099[)）]$/, l);
    // The fragments stay for consumers that still join them (mail.js).
    for (const key of ["mail.stock", "mail.delay", "mail.original"])
      assert.ok(t(l, key), l);
  }
  // In the reviewed languages the sentence is word for word what mail.js
  // sends today (title + " " + mail.stock), so adopting the template changes
  // nothing there.
  for (const l of legacyLocales)
    assert.equal(
      t(l, "mail.stock_line", { title: "Tee" }),
      "Tee " + t(l, "mail.stock"),
    );
  // Where the joined fragment had the wrong agreement, the template names
  // the noun instead ("Produkt Tee jest znowu dostępny").
  assert.match(t("pl", "mail.stock_line", { title: "Tee" }), /^Produkt Tee /);
  assert.match(t("ro", "mail.stock_line", { title: "Tee" }), /^Produsul Tee /);
  assert.match(t("ja", "mail.stock_line", { title: "Tee" }), /^Teeが/);
});

// ------------------------------------------------------- t, tText, tHtml

test("t cannot be steered through prototype keys, odd locales or odd values", () => {
  for (const bad of [
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "",
    "en\u0000",
    "../en",
    "de-<script>",
    "x".repeat(36),
    7,
    null,
    undefined,
    {},
    ["de"],
    Symbol.iterator,
  ]) {
    assert.equal(resolveLocale(bad), undefined);
    // An unusable language is English, every time.
    assert.equal(t(bad, "withdrawal.button"), "Remove alert");
    assert.equal(pageAttributes(bad), 'lang="en" dir="ltr"');
    // And it is never a key.
    assert.throws(() => t("en", bad), /Unknown translation key/);
    assert.throws(() => tHtml("de", bad), /Unknown translation key/);
    assert.throws(() => tText("de", bad), /Unknown translation key/);
  }
  // `allowed` must be a list: a string would match by substring.
  assert.equal(resolveLocale("de", "de,fr"), undefined);
  assert.equal(resolveLocale("de", null), undefined);
  // Variables come from own properties only, and only primitives.
  assert.throws(
    () => t("en", "portal.order", Object.create({ order: "inherited" })),
    /Missing translation variable/,
  );
  for (const order of [undefined, null, {}, [], () => "x", true, Symbol("x")])
    assert.throws(
      () => t("en", "portal.order", { order }),
      /Missing translation variable/,
    );
  for (const vars of [undefined, null, "order", 5])
    assert.throws(
      () => t("en", "portal.order", vars),
      /Missing translation variable/,
    );
  assert.equal(t("en", "portal.order", { order: 0 }), "Order 0");
  assert.equal(t("en", "portal.order", { order: 10n }), "Order 10");
  // A value is never expanded again, and "$&" style patterns are literal.
  assert.equal(
    t("en", "portal.refund", { amount: "{order} $& $1 {amount}" }),
    "Refund to your original payment method: {order} $& $1 {amount}",
  );
  assert.equal(
    t("en", "mail.item_line", { count: "{title}", title: "{date}", date: "x" }),
    "{title} × {date} (originally x)",
  );
  // The same call gives the same answer (no state between calls).
  assert.equal(t("de", "portal.cancel"), t("de", "portal.cancel"));
});

test("resolveLocale normalises regional, script, legacy and odd-case tags", () => {
  const cases = {
    "pt-BR": "pt-BR",
    "PT-br": "pt-BR",
    pt_BR: "pt-BR",
    pt: "pt-BR",
    "pt-PT": "pt-PT",
    "pt-AO": "pt-BR",
    "zh-CN": "zh-CN",
    "zh-cn": "zh-CN",
    "zh-SG": "zh-CN",
    "zh-Hans-HK": "zh-CN",
    "zh-TW": "zh-TW",
    "zh-Hant": "zh-TW",
    "zh-Hant-CN": "zh-TW",
    "zh-MO": "zh-TW",
    nb: "nb",
    no: "nb",
    "no-NO": "nb",
    nn: "nb",
    // Legacy Java and browser code for Indonesian.
    in: "id",
    "in-ID": "id",
    " de-CH ": "de",
    "es-419": "es",
    "sv-FI": "sv",
  };
  for (const [input, want] of Object.entries(cases))
    assert.equal(resolveLocale(input), want, input);
  // Hebrew is not shipped, under its current or its legacy code: both fall
  // back to English and neither is mistaken for another language.
  for (const tag of ["he", "iw", "he-IL", "iw-IL", "ar", "ar-EG", "fa"]) {
    assert.equal(resolveLocale(tag), undefined, tag);
    assert.equal(t(tag, "withdrawal.button"), "Remove alert");
    assert.equal(dir(tag), "rtl", tag);
  }
});

test("dir knows right-to-left languages and no shipped language is one", () => {
  for (const l of locales) assert.equal(dir(l), "ltr", l);
  assert.equal(dir("iw"), dir("he"));
  for (const tag of ["ar", "he", "fa-IR", "ur", "az-Arab", "ckb", "yi"])
    assert.equal(dir(tag), "rtl", tag);
  for (const tag of ["en", "az", "az-Latn", "ur-Latn", "x", "", null, 7, {}])
    assert.equal(dir(tag), "ltr");
  assert.equal(pageAttributes("pt"), 'lang="pt-BR" dir="ltr"');
  assert.equal(pageAttributes("zh-HK"), 'lang="zh-TW" dir="ltr"');
});

test("tHtml escapes the copy and every value, and isolates each value", () => {
  const nasty = `<img src=x onerror=alert(1)> & "q" 'a' </bdi><script>`;
  for (const l of locales) {
    const html = tHtml(l, "portal.refund", { amount: nasty });
    const dom = new JSDOM("<!doctype html><p>" + html + "</p>");
    const p = dom.window.document.querySelector("p");
    // Nothing but text and one <bdi> came out of it.
    assert.deepEqual(
      [...p.querySelectorAll("*")].map((e) => e.tagName),
      ["BDI"],
      l,
    );
    assert.equal(p.querySelector("bdi").textContent, nasty, l);
    assert.equal(p.textContent, t(l, "portal.refund", { amount: nasty }), l);
    assert.equal(p.querySelector("bdi").attributes.length, 0, l);
    // Copy with an apostrophe or a quotation mark survives as text.
    for (const key of keys.filter((k) => !placeholders(english[k]).length)) {
      const fragment = JSDOM.fragment("<p>" + tHtml(l, key) + "</p>");
      assert.equal(fragment.firstChild.textContent, t(l, key), l + key);
      assert.equal(fragment.firstChild.children.length, 0, l + key);
    }
  }
  assert.equal(escapeHtml(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
  // Usable inside a double- or single-quoted attribute as well.
  const attr = JSDOM.fragment(
    "<p title='" + escapeHtml(nasty) + "' lang=\"" + escapeHtml(nasty) + '">',
  ).firstChild;
  assert.equal(attr.getAttribute("title"), nasty);
  assert.equal(attr.getAttribute("lang"), nasty);
  assert.equal(attr.attributes.length, 2);
});

test("tText isolates a value of the other direction and drops bidi controls", () => {
  const FSI = "\u2068",
    PDI = "\u2069";
  // The common case is byte for byte t().
  for (const l of locales)
    for (const key of keys)
      assert.equal(tText(l, key, sample), t(l, key, sample), l + key);
  // A Hebrew or Arabic product title inside a left-to-right sentence.
  assert.equal(
    tText("en", "mail.stock_line", { title: "חולצה XL" }),
    FSI +
      "חולצה XL" +
      PDI +
      " is available again. Inventory may change. This does not reserve stock.",
  );
  assert.ok(
    tText("de", "portal.order", { order: "طلب 1001" }).includes(
      FSI + "طلب 1001" + PDI,
    ),
  );
  // An override character in a value cannot reorder the disclosure.
  const spoof = "Tee \u202Egnihton sevreser\u202C \u2066x\u2069\u200F";
  const text = tText("en", "mail.stock_line", { title: spoof });
  assert.doesNotMatch(text, /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
  assert.ok(text.startsWith("Tee gnihton sevreser x is available again."));
  assert.doesNotMatch(
    tHtml("en", "mail.stock_line", { title: spoof }),
    /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/,
  );
  // Plain text never carries markup or entities.
  assert.equal(
    tText("fr", "portal.order", { order: "<b>&amp;" }),
    "Commande <b>&amp;",
  );
});

// --------------------------------------------- a 3x-length pseudo-locale

// Every English string three times as long, in accented letters, with one
// very long unbroken word, placeholders untouched. Nothing ships it: it
// only proves that no page or rule depends on the length of English.
const accents = {
  a: "á",
  e: "é",
  i: "í",
  o: "ö",
  u: "ü",
  c: "ç",
  n: "ñ",
  y: "ý",
  A: "Å",
  E: "É",
  O: "Ö",
  U: "Ü",
};
const accented = (s) => s.replace(/[aeioucnyAEOU]/g, (c) => accents[c]);
const pseudo = (text) =>
  text
    .split(/(\{[a-z_]+\})/)
    .map((part, i) =>
      i % 2 || !/\p{L}/u.test(part)
        ? part
        : accented(part) +
          // The copy in the middle is one unbroken word.
          (/^\s/.test(part) ? "" : " ") +
          accented(part).replace(/\s+/g, "") +
          " " +
          accented(part).trimStart(),
    )
    .join("");

test("the pseudo-locale keeps every placeholder and triples every string", () => {
  for (const key of keys) {
    const long = pseudo(english[key]);
    assert.deepEqual(placeholders(long), placeholders(english[key]), key);
    const letters = (x) =>
      (x.replace(/\{[a-z_]+\}/g, "").match(/\p{L}/gu) ?? []).length;
    assert.ok(letters(long) >= letters(english[key]) * 2.9, key);
  }
});

// ------------------------------------------------- the withdrawal page

// What a stylesheet must not do if text three times as long, or text in a
// right-to-left language, is to stay readable.
function assertFlexibleCss(css, where) {
  assert.doesNotMatch(css, /white-space\s*:\s*(?:nowrap|pre\b)/, where);
  assert.doesNotMatch(css, /text-overflow\s*:/, where);
  assert.doesNotMatch(css, /overflow(?:-[xy])?\s*:\s*(?:hidden|clip)/, where);
  // No fixed box: width and height only as min-, max- or a relative value.
  for (const [, property, value] of css.matchAll(
    /(?:^|[;{\s])((?:max-|min-)?(?:width|height|inline-size|block-size))\s*:\s*([^;}]+)/g,
  ))
    if (!/^(?:max|min)-/.test(property))
      assert.match(value, /%|min\(|max\(|clamp\(|auto|fit-content/, where);
  assert.doesNotMatch(css, /line-clamp|max-height/, where);
  // Nothing that mirrors wrongly: no physical side, no fixed alignment.
  assert.doesNotMatch(
    css,
    /(?:margin|padding|border|inset)-(?:left|right)\b|(?:^|[;{\s])(?:left|right)\s*:|text-align\s*:\s*(?:left|right)|float\s*:|direction\s*:/,
    where,
  );
}

const code = "0b9a5c1e-1111-4222-8333-444455556666";
// Strict check of markup this app writes itself: every tag is one of ours,
// every attribute value is double quoted, every element is closed in order,
// and no bare "<", ">" or '"' sits in text. An HTML parser would repair all
// of that silently.
const voidTags = new Set(["meta", "br", "img"]);
function balanced(html, where) {
  const token =
    /<!doctype html>|<\/([a-z0-9]+)>|<([a-z0-9]+)((?: [a-z-]+="[^"<>]*")*)>|([^<>]+)/gy;
  const open = [];
  let at = 0;
  for (let m; (m = token.exec(html)); at = token.lastIndex) {
    if (m[1]) assert.equal(open.pop(), m[1], where + " closes " + m[1]);
    else if (m[2] && !voidTags.has(m[2])) open.push(m[2]);
    else if (m[4] && open.at(-1) !== "style")
      assert.doesNotMatch(
        m[4].replace(/&(?:amp|lt|gt|quot|#39);/g, ""),
        /[&"]/,
        where + " has an unescaped character in text",
      );
  }
  assert.equal(at, html.length, where + " stops parsing at " + at);
  assert.deepEqual(open, [], where + " leaves elements open");
}
const wellFormed = (html) => {
  balanced(html, "page");
  // The parser repairs broken markup. A document that comes back unchanged
  // had nothing to repair.
  const dom = new JSDOM(html);
  assert.equal(
    dom.serialize().replace(/^<!DOCTYPE html>/, "<!doctype html>"),
    html,
  );
  return dom.window.document;
};

test("the withdrawal page is well formed in every language, before and after removal", async () => {
  const { app } = fixture("1");
  assert.equal(pageLocales(), locales);
  for (const l of locales)
    for (const done of [false, true]) {
      const call = done
        ? request(app).post("/forget/" + code)
        : request(app).get("/forget/" + code);
      const res = await call.set("Accept-Language", l + ";q=0.9,en;q=0.1");
      assert.equal(res.status, 200, l);
      assert.equal(res.get("Content-Language"), l);
      assert.match(res.get("Content-Type"), /text\/html; charset=utf-8/);
      const document = wellFormed(res.text);
      const root = document.documentElement;
      assert.equal(root.getAttribute("lang"), l);
      // Right-to-left languages need dir="rtl" on <html>. None ships today;
      // see "Shared edits" in docs/verification/i18n.md before adding one.
      if (dir(l) === "rtl") assert.equal(root.getAttribute("dir"), "rtl", l);
      else assert.notEqual(root.getAttribute("dir"), "rtl", l);
      // Exactly the copy of this language, as text, nothing interpolated.
      const text = (selector) =>
        [...document.querySelectorAll(selector)].map((e) => e.textContent);
      const title = t(l, done ? "withdrawal.done_title" : "withdrawal.title");
      assert.deepEqual(text("h1"), [title]);
      assert.equal(document.title, title + " · PreStockIt");
      assert.deepEqual(text("p"), [
        t(l, done ? "withdrawal.done" : "withdrawal.description"),
      ]);
      assert.deepEqual(text("button"), done ? [] : [t(l, "withdrawal.button")]);
      assert.deepEqual(text("small"), done ? [] : [t(l, "withdrawal.keep")]);
      assert.equal(document.querySelectorAll("script,img,a,iframe").length, 0);
      assert.doesNotMatch(res.text, /\{[a-z_]+\}/);
      assert.ok(!res.text.includes(code));
      assert.equal(
        document.querySelector("meta[name=viewport]").content,
        "width=device-width,initial-scale=1",
      );
    }
});

test("the withdrawal page style survives long text and either direction", () => {
  assertFlexibleCss(withdrawalStyle, "withdrawalStyle");
  // Long unbroken words (German and Finnish compounds, the pseudo-locale)
  // wrap inside the card, and the button grows with its label.
  assert.match(withdrawalStyle, /main\{[^}]*overflow-wrap:anywhere/);
  assert.match(withdrawalStyle, /button\{[^}]*width:100%/);
  assert.match(withdrawalStyle, /button\{[^}]*min-height:48px/);
  assert.doesNotMatch(withdrawalStyle, /button\{[^}]*[^-]height:/);
  // The longest real strings and the pseudo-locale, measured against the
  // narrowest card (92% of a 320px screen less 1rem padding each side is
  // about 16 characters of a wide script per line): nothing relies on a
  // string fitting one line, and the longest unbroken word is breakable
  // only because of overflow-wrap, asserted above.
  const page = [
    "withdrawal.title",
    "withdrawal.description",
    "withdrawal.button",
    "withdrawal.keep",
    "withdrawal.done_title",
    "withdrawal.done",
  ];
  const longestWord = (s) =>
    Math.max(...s.split(/[\s\u200B]+/).map((w) => [...w].length));
  let widest = 0;
  for (const l of locales)
    for (const key of page) {
      const text = tables[l][key];
      // CJK and Thai break between characters without spaces.
      if (!/[\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF]/.test(text))
        widest = Math.max(widest, longestWord(text));
    }
  // Informational bound: the longest real word today. A much longer one is
  // still wrapped, but deserves a look by a reviewer.
  assert.ok(widest <= 30, "longest unbroken word is " + widest);
  for (const key of page)
    assert.ok(
      longestWord(pseudo(english[key])) >=
        english[key].replace(/\s/g, "").length,
      key,
    );
});

test("the withdrawal page with pseudo-locale copy is still one well-formed card", async () => {
  const { app } = fixture("1");
  const res = await request(app)
    .get("/forget/" + code)
    .set("Accept-Language", "en");
  // The page prints fixed strings only, so swapping each English string for
  // its pseudo-locale form gives the page a 3x language would produce.
  let html = res.text;
  for (const key of [
    "withdrawal.title",
    "withdrawal.description",
    "withdrawal.button",
    "withdrawal.keep",
  ]) {
    assert.ok(html.includes(english[key]), key);
    html = html.replaceAll(english[key], pseudo(english[key]));
  }
  const document = wellFormed(html);
  assert.equal(
    document.querySelector("h1").textContent,
    pseudo(english["withdrawal.title"]),
  );
  assert.equal(document.querySelectorAll("main > *").length, 5);
  // The title element repeats the heading: nothing truncates it.
  assert.ok(document.title.startsWith(pseudo(english["withdrawal.title"])));
});

test("pageLocales(env) is exact per application, whatever was built last", () => {
  fixture("1");
  assert.equal(pageLocales(), locales);
  assert.equal(pageLocales({ FEATURE_I18N: "0" }), legacyLocales);
  assert.equal(pageLocales({}), legacyLocales);
  fixture("0");
  // The argument-free form follows the latest build (alert-link.js today).
  assert.equal(pageLocales(), legacyLocales);
  assert.equal(pageLocales(undefined), legacyLocales);
  assert.equal(pageLocales(null), legacyLocales);
  // With the environment it does not.
  assert.equal(pageLocales({ FEATURE_I18N: "1" }), locales);
  assert.equal(pageLocales({ FEATURE_I18N: "true" }), legacyLocales);
  assert.equal(pageLocales({ FEATURE_I18N: 1 }), legacyLocales);
});

// ------------------------------------------------------- designed mail

const nastyTitle = `Tee <script>alert(1)</script> & "q" 'x' Größe`;
const entity = /&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/i;
function mailIn(d, env, l, kind, title = nastyTitle) {
  d.run("delete from mail_designs where shop=?", shop);
  const copy = {
    brand: "Pine & Co",
    accent: "#173933",
    logo: "",
    subject: t(
      l,
      kind === "restock" ? "mail.restockSubject" : "mail.delaySubject",
    ),
    body:
      kind === "restock"
        ? "[stock]\n[variant]\n[withdrawal]"
        : "[delay]\n[date]\n[items]\n[cancellation]",
  };
  d.run(
    "insert into mail_designs(shop,kind,locale,revision,draft,live,is_default) values(?,?,?,1,?,?,1)",
    shop,
    kind,
    l,
    JSON.stringify(copy),
    JSON.stringify(copy),
  );
  if (kind === "delay")
    return applyMailDesign(
      d,
      shop,
      env,
      "delay",
      {
        when: "2099-01-08",
        order: "#1001<b>",
        manage: "https://test.invalid/manage?a=1&b=2",
        late: true,
        lines: [{ count: 2, title, original: "2099-01-01" }],
      },
      {},
    );
  const alertCode =
    "v2-" + code.slice(0, -4) + String(locales.indexOf(l) + 1000);
  d.run(
    "insert or ignore into items(shop,id,title,url,stock) values(?,?,?,?,0)",
    shop,
    "11",
    "Tee",
    "https://shop.test/products/tee",
  );
  d.run(
    "insert or ignore into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
    shop,
    "11",
    "r-" + alertCode,
    "sealed",
    alertCode,
    Date.now(),
  );
  rememberLocale(d, shop, alertCode, l);
  return applyMailDesign(
    d,
    shop,
    env,
    "restock",
    {
      code: alertCode,
      title,
      variantLink: "https://shop.test/products/tee?variant=11&x=<y>",
      forget: "https://test.invalid/forget/x",
    },
    {},
  );
}
// Inline styles of a mail body, joined, for the same rules as a stylesheet.
const inlineStyles = (document) =>
  [...document.querySelectorAll("[style]")]
    .map((e) => e.getAttribute("style"))
    .join(";");

test("designed mail is well formed and escaped in every language", () => {
  const { d, env } = fixture("1");
  for (const l of locales)
    for (const kind of ["restock", "delay"]) {
      const mail = mailIn(d, env, l, kind);
      const where = l + " " + kind;
      // Subject and plain text: text only, no entity, no tag of ours.
      assert.equal(
        mail.subject,
        t(l, kind === "restock" ? "mail.restockSubject" : "mail.delaySubject") +
          " · Pine & Co",
        where,
      );
      assert.doesNotMatch(mail.subject, entity, where);
      assert.doesNotMatch(mail.subject, /[<>\r\n]/, where);
      assert.doesNotMatch(mail.text, entity, where);
      assert.doesNotMatch(mail.text, /<\/?(?:p|a|br|div|h2|bdi)\b/, where);
      assert.doesNotMatch(mail.text, /\{[a-z_]+\}/, where);
      assert.ok(mail.text.includes(nastyTitle), where);
      // HTML: well formed, the language on the container, the title as
      // text, and no element that the renderer did not write itself.
      const fragment = JSDOM.fragment(mail.html);
      assert.equal(fragment.childNodes.length, 1, where);
      const box = fragment.firstChild;
      balanced(mail.html, where);
      const roundTrip = new JSDOM("<!doctype html><body>" + mail.html);
      assert.equal(roundTrip.window.document.body.children.length, 1, where);
      assert.equal(box.getAttribute("lang"), l, where);
      if (dir(l) === "rtl") assert.equal(box.getAttribute("dir"), "rtl", where);
      assert.deepEqual(
        [
          ...new Set([...box.querySelectorAll("*")].map((e) => e.tagName)),
        ].filter((tag) => !["H2", "P", "A", "BR", "BDI", "SPAN"].includes(tag)),
        [],
        where,
      );
      assert.ok(box.textContent.includes(nastyTitle), where);
      assert.equal(box.querySelector("h2").textContent, "Pine & Co", where);
      assert.doesNotMatch(box.textContent, /\{[a-z_]+\}/, where);
      for (const a of box.querySelectorAll("a")) {
        assert.match(a.getAttribute("href"), /^https:\/\//, where);
        assert.ok(a.textContent.trim(), where);
      }
      // The required disclosures of this language are in both parts.
      const required =
        kind === "restock"
          ? ["mail.stock", "mail.one", "mail.product"]
          : ["mail.delay", "mail.ship", "mail.late", "mail.lateManage"];
      for (const key of required) {
        assert.ok(mail.text.includes(t(l, key)), where + " " + key);
        assert.ok(box.textContent.includes(t(l, key)), where + " " + key);
      }
      // Long text and direction: nothing fixed, nothing physical.
      assertFlexibleCss(
        inlineStyles(roundTrip.window.document).replace(
          /object-fit:contain/g,
          "",
        ),
        where,
      );
    }
});

test("designed mail keeps a product title of another script whole", () => {
  const { d, env } = fixture("1");
  const hebrew = "חולצה כחולה XL";
  for (const l of ["en", "de", "ja"]) {
    const mail = mailIn(d, env, l, "restock", hebrew);
    assert.ok(mail.text.includes(hebrew), l);
    assert.ok(JSDOM.fragment(mail.html).textContent.includes(hebrew), l);
  }
});

const withdrawalSample = await (async () => {
  const { app } = fixture("1");
  return (await request(app).get("/forget/" + code)).text;
})();
test("shared files: what is still open is reported, not hidden", (context) => {
  // Each line is a defect in a file this feature may not edit. The exact
  // change is in docs/verification/i18n.md under "Shared edits". The test
  // reports which are still present so the list stays honest, and passes
  // either way: fixing one must not break this suite.
  const { d, env } = fixture("1");
  const restock = mailIn(d, env, "pl", "restock", "Bluza");
  const delay = mailIn(d, env, "en", "delay", "Tee");
  const open = [];
  if (!/^<div lang="pl" dir="ltr"/.test(restock.html))
    open.push("mail.js compose: container has lang but no dir attribute");
  if (!/overflow-wrap:anywhere/.test(restock.html))
    open.push("mail.js compose: container style has no overflow-wrap:anywhere");
  if (!restock.text.includes(t("pl", "mail.stock_line", { title: "Bluza" })))
    open.push(
      "mail.js compose: [stock] is title + ' ' + mail.stock, not mail.stock_line",
    );
  if (!delay.text.includes(t("en", "mail.delay_line", { order: "#1001<b>" })))
    open.push(
      "mail.js compose: [delay] is mail.delay + ' ' + order, not mail.delay_line",
    );
  if (!/<bdi>/.test(restock.html))
    open.push("mail.js compose: values are not wrapped in <bdi> (use tHtml)");
  if (!/^<!doctype html><html lang="en" dir="ltr">/.test(withdrawalSample))
    open.push("alert-link.js withdrawalPage: <html> has lang but no dir");
  for (const line of open) context.diagnostic("OPEN (shared file): " + line);
  assert.ok(Array.isArray(open));
});

// ----------------------------------- theme extension locales (read only)

// extensions/preorder/locales belongs to the storefront team. These tests
// read it and never write it.
const themeDir = new URL("../../extensions/preorder/locales/", import.meta.url);
const flatten = (doc, prefix = "") =>
  Object.entries(doc).flatMap(([k, v]) =>
    typeof v === "string" ? [[prefix + k, v]] : flatten(v, prefix + k + "."),
  );
const liquidVariables = (s) =>
  [...s.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]).sort();
// Defects found in the off-limits files. Empty today. Add "file key" here
// (and to the verification document) instead of leaving a failing test.
const knownThemeDefects = new Set([]);

test("theme extension locale files stay inside Shopify's documented limits", () => {
  // https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration#file-and-content-size-limits
  //   locale files per extension: 100 (enforced); each locale file: 15 KB
  //   (enforced).
  // https://shopify.dev/docs/storefronts/themes/architecture/locales#requirements-and-limitations
  //   3400 translations per file; 1000 characters per value.
  const files = readdirSync(themeDir);
  assert.ok(files.length <= 100);
  assert.equal(
    files.filter((f) => /^[a-zA-Z-]+\.default\.json$/.test(f)).length,
    1,
  );
  for (const f of files) {
    assert.match(
      f,
      /^[a-z]{2}(?:-[A-Z]{2})?(?:\.default)?(?:\.schema)?\.json$/,
      f,
    );
    const text = readFileSync(new URL(f, themeDir), "utf8");
    // 15 KB read as 15,000 bytes, the stricter reading.
    assert.ok(Buffer.byteLength(text) <= 15000, f);
    const entries = flatten(JSON.parse(text));
    assert.ok(entries.length <= 3400, f);
    for (const [key, value] of entries)
      assert.ok([...value].length <= 1000, f + " " + key);
  }
});

test("theme extension strings: every language complete with intact placeholders", () => {
  const file = (l) => (l === "en" ? "en.default" : l) + ".json";
  const source = flatten(
    JSON.parse(readFileSync(new URL(file("en"), themeDir), "utf8")),
  );
  const defects = [];
  for (const l of locales) {
    const text = readFileSync(new URL(file(l), themeDir), "utf8");
    assert.equal(
      (text.match(/^\s*"(?:[^"\\]|\\.)+"\s*:\s*"/gm) ?? []).length,
      flatten(JSON.parse(text)).length,
      l + " duplicate key",
    );
    const entries = new Map(flatten(JSON.parse(text)));
    for (const [key, base] of source) {
      const value = entries.get(key);
      const where = file(l) + " " + key;
      if (typeof value !== "string" || !value.trim())
        defects.push(where + " missing");
      else {
        if (liquidVariables(value).join() !== liquidVariables(base).join())
          defects.push(where + " placeholders differ");
        if (/[{}]/.test(value.replace(/\{\{\s*[a-z_]+\s*\}\}/g, "")))
          defects.push(where + " stray brace");
        if (/[<>]|&(?:#\d+|[a-z]+);|%[sd]|\$\{/i.test(value))
          defects.push(where + " markup or foreign placeholder");
        if (
          /[\u0000-\u001F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(
            value,
          )
        )
          defects.push(where + " control character");
        if (l !== "en" && value === base && base.split(/\s+/).length >= 4)
          defects.push(where + " untranslated");
      }
    }
    for (const key of entries.keys())
      if (!source.some(([k]) => k === key))
        defects.push(file(l) + " " + key + " extra");
  }
  assert.deepEqual(
    defects.filter((x) => !knownThemeDefects.has(x)),
    [],
  );
  // A known defect that no longer exists must leave the list.
  for (const known of knownThemeDefects)
    assert.ok(defects.includes(known), known);
});
