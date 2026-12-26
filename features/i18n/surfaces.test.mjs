// The four surfaces outside the theme extension and the shared server
// tables that a buyer (or, for POS, shop staff) reads: the cancellation
// page, the signup confirm and rejoin pages with their mail, the order
// status block and the POS extension. Each ships in the same 24 languages.
// See docs/translations.md.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import request from "supertest";
import { legacyLocales, locales, machineTranslated } from "./t.js";
import * as cancellation from "../cancellation/page.js";
import { manageLink } from "../cancellation/link.js";
import * as signup from "../signup/core.js";
import { buyer, order, shop, wired } from "../_wiring/fixture.mjs";

const json = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const flat = (value, prefix = "") =>
  Object.entries(value).flatMap(([key, inner]) =>
    typeof inner === "string"
      ? [[prefix + key, inner]]
      : flat(inner, prefix + key + "."),
  );
// Every marker of a string, sorted: {name} on the server, {{name}} in an
// extension. A translation must carry exactly the markers of the English.
const markers = (text) =>
  [...text.matchAll(/\{\{\s*\w+\s*\}\}|\{\w+\}/g)].map((m) => m[0]).sort();
const stray = /[{}]/;
function parity(name, english, table, { html = true } = {}) {
  assert.deepEqual(
    table.map(([key]) => key),
    english.map(([key]) => key),
    name + ": keys",
  );
  for (const [index, [key, text]] of table.entries()) {
    const where = name + " " + key;
    assert.equal(typeof text, "string", where);
    assert.ok(text.trim().length >= 2, where);
    assert.equal(text, text.trim(), where);
    assert.deepEqual(markers(text), markers(english[index][1]), where);
    // Nothing brace-shaped is left once the markers are taken out.
    assert.doesNotMatch(
      text.replace(/\{\{\s*\w+\s*\}\}|\{\w+\}/g, ""),
      stray,
      where,
    );
    // No markup, no control characters, no other placeholder syntax.
    assert.doesNotMatch(text, /[<>\u0000-\u001f\u007f]|%[sd@]|\$\{/, where);
    if (!html) assert.doesNotMatch(text, /[&"']/, where);
    assert.ok([...text].length <= 400, where);
  }
}
// A sentence that is still English word for word was not translated.
function translated(name, english, table) {
  const same = table.filter(
    ([, text], index) => text === english[index][1] && text.length > 24,
  );
  assert.deepEqual(same, [], name + ": left in English");
}

assert.equal(locales.length, 24);
assert.equal(machineTranslated.length, 21);

// ------------------------------------------------------------ cancellation
const buyerKeys = Object.keys(cancellation.strings("en")).filter(
  (key) => !key.startsWith("mail"),
);

test("cancellation page: 24 languages, key for key, with the same markers", () => {
  const english = buyerKeys.map((key) => [
    key,
    cancellation.strings("en")[key],
  ]);
  assert.ok(english.length >= 30);
  for (const code of locales) {
    const table = legacyLocales.includes(code)
      ? buyerKeys.map((key) => [key, cancellation.strings(code)[key]])
      : Object.entries(json("../cancellation/locales/" + code + ".json"));
    parity("cancellation " + code, english, table);
    if (code !== "en") translated("cancellation " + code, english, table);
    // The loaded table is the file, and the merchant notice falls back to
    // English so that no key is ever missing.
    const loaded = cancellation.strings(code, locales);
    for (const [key, text] of table) assert.equal(loaded[key], text);
    assert.deepEqual(
      Object.keys(loaded).sort(),
      Object.keys(cancellation.strings("en")).sort(),
    );
  }
  assert.deepEqual(
    readdirSync(new URL("../cancellation/locales/", import.meta.url)).sort(),
    machineTranslated.map((code) => code + ".json").sort(),
  );
  // Without the wide list a translated language is English, as before.
  assert.equal(cancellation.strings("de"), cancellation.strings("en"));
});

test("cancellation page renders every view in every language, escaped, with lang and dir", () => {
  const view = {
    path: "/f/cancellation/m/x",
    name: "#1001 <b>",
    shopName: "Demo & Co",
    lines: [{ title: "Lamp <i>", quantity: 2, shipDate: "2027-03-01" }],
    refund: { amount: "40.00", currencyCode: "EUR" },
    mode: "partial",
  };
  const kinds = [
    ["review", {}],
    ["confirm", { retry: true }],
    ["done", { refundState: "verified" }],
    ["done", { refundState: "pending" }],
    ["done", { refundState: "review" }],
    ["done", {}],
    ["already", {}],
    ["ineligible", { reason: "fulfilled" }],
    ["ineligible", { reason: "no_preorder" }],
    ["ineligible", {}],
    ["progress", {}],
    ["invalid", {}],
    ["error", {}],
  ];
  for (const code of locales) {
    const t = cancellation.strings(code, locales);
    for (const [kind, extra] of kinds) {
      const html = cancellation.render({
        ...view,
        ...extra,
        kind,
        lang: code,
        languages: locales,
      });
      const where = code + " " + kind;
      assert.ok(
        html.startsWith(`<!doctype html><html lang="${code}" dir="ltr">`),
        where,
      );
      assert.doesNotMatch(html, /undefined|\[object|\{\w+\}/, where);
      assert.doesNotMatch(html, /<b>|<i>|Demo & Co/, where);
      assert.match(html, /Demo &amp; Co/, where);
    }
    // The page says the page's own words, not English ones.
    const review = cancellation.render({
      ...view,
      kind: "review",
      lang: code,
      languages: locales,
    });
    for (const key of ["reviewTitle", "items", "refund", "start"])
      assert.ok(review.includes(t[key].replace(/&/g, "&amp;")), code + key);
  }
  // Three languages only unless the caller passes the wide list.
  const narrow = cancellation.render({ ...view, kind: "review", lang: "de" });
  assert.ok(narrow.startsWith('<!doctype html><html lang="en"><head>'));
  assert.ok(narrow.includes(cancellation.strings("en").reviewTitle));
  // The style has no physical side and no fixed width: it holds in either
  // direction and with long words.
  assert.doesNotMatch(
    cancellation.style,
    /(^|[;{\s-])(left|right)\s*:|text-align:\s*(left|right)|float:|nowrap/,
  );
  assert.match(cancellation.style, /overflow-wrap:anywhere/);
});

// ------------------------------------------------------------------ signup
const signupKeys = Object.keys(signup.words.en).filter(
  (key) => key !== "consent",
);

test("signup pages and mail: 24 languages, key for key; consent wording stays in three", () => {
  const english = signupKeys.map((key) => [key, signup.words.en[key]]);
  for (const code of locales) {
    const table = legacyLocales.includes(code)
      ? signupKeys.map((key) => [key, signup.words[code][key]])
      : Object.entries(json("../signup/locales/" + code + ".json"));
    // These strings go into the page unescaped, so they hold no character
    // that HTML gives a meaning.
    parity("signup " + code, english, table, { html: false });
    if (code !== "en") translated("signup " + code, english, table);
    for (const [key, text] of table)
      assert.equal(signup.wordsIn(code)[key], text);
  }
  assert.deepEqual(
    readdirSync(new URL("../signup/locales/", import.meta.url)).sort(),
    machineTranslated.map((code) => code + ".json").sort(),
  );
  // The consent wording is what the server records. It exists in the three
  // languages a merchant can replace, and nowhere else.
  assert.deepEqual(Object.keys(signup.words).sort(), ["en", "es", "fr"]);
  for (const code of machineTranslated) {
    assert.equal(signup.wordsIn(code).consent, undefined, code);
    assert.equal(signup.localeOf(code), "en");
    assert.equal(
      signup.consentText({ consent_en: "" }, code),
      signup.words.en.consent,
    );
  }
  // The page language follows the flag.
  assert.equal(signup.pageLanguage({ FEATURE_I18N: "1" }, "de-AT"), "de");
  assert.equal(
    signup.pageLanguage({ FEATURE_I18N: "1" }, "zh-Hant-HK"),
    "zh-TW",
  );
  assert.equal(signup.pageLanguage({ FEATURE_I18N: "1" }, "xx"), "en");
  assert.equal(signup.pageLanguage({}, "de-AT"), "en");
  assert.equal(signup.pageLanguage({}, "fr-CA"), "fr");
  assert.equal(signup.wordsIn("__proto__"), signup.words.en);
});

// -------------------------------------------------------------- extensions
const extension = (name) => {
  const dir = "../../extensions/" + name + "/locales/";
  const files = readdirSync(new URL(dir, import.meta.url)).sort();
  return { dir, files };
};

for (const [name, label] of [
  ["prestockit-account", "order status block"],
  ["prestockit-pos", "POS extension"],
])
  test(
    label +
      ": 24 locale files, key for key, same markers, inside Shopify's rules",
    () => {
      const { dir, files } = extension(name);
      // One default file and one file per other language, named by language
      // or language-REGION as Shopify's extension localisation expects.
      assert.deepEqual(
        files,
        locales
          .map((code) => (code === "en" ? "en.default" : code) + ".json")
          .sort(),
      );
      for (const file of files)
        assert.match(file, /^[a-z]{2}(-[A-Z]{2})?(\.default)?\.json$/, file);
      const english = flat(json(dir + "en.default.json"));
      for (const code of locales) {
        if (code === "en") continue;
        const raw = readFileSync(
          new URL(dir + code + ".json", import.meta.url),
        );
        const table = flat(JSON.parse(raw));
        parity(name + " " + code, english, table);
        translated(name + " " + code, english, table);
        const title = JSON.parse(raw).name;
        assert.ok(
          [...title].length >= 5 && [...title].length <= 30,
          name + " " + code + ": " + title,
        );
        // Each file stays small. The bundle limit is checked by the CLI.
        assert.ok(raw.length < 15000, name + " " + code);
      }
    },
  );

test("the cancel link has one name per language in the mail and on the order status page", () => {
  for (const code of locales) {
    const name = json("./strings/" + code + ".json")["mail.manage"];
    const block = json(
      "../../extensions/prestockit-account/locales/" +
        (code === "en" ? "en.default" : code) +
        ".json",
    );
    assert.equal(block.heading, name, code);
    assert.equal(block.portal, name, code);
    // And the page that link opens uses the mail's own portal words.
    const portal = json("./strings/" + code + ".json");
    if (!legacyLocales.includes(code)) {
      const t = cancellation.strings(code, locales);
      assert.equal(t.start, portal["portal.cancel"], code);
      assert.equal(t.confirmButton, portal["portal.confirm_button"], code);
      assert.equal(t.doneTitle, portal["portal.done_title"], code);
    }
  }
});

// ------------------------------------------------------------------ routes
function app(t, on) {
  const f = wired(
    t,
    on ? ["cancellation", "signup", "i18n"] : ["cancellation", "signup"],
    [
      order(5001, [
        { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
    // Email designs on, so that an alert remembers the buyer's language.
    { env: { MAIL_TEMPLATES: "1" } },
  );
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
     values(?,'101','Mug',?,0,'DENY',0,1,0)`,
    shop,
    "https://" + shop + "/products/mug",
  );
  return f;
}
const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check());
};

test("with FEATURE_I18N the cancellation page answers in the buyer's language", async (t) => {
  const f = app(t, true);
  const path = new URL(manageLink({ d: f.d, env: f.env }, shop, "5001"))
    .pathname;
  for (const [tag, want] of [
    ["de-AT,de;q=0.9,en;q=0.5", "de"],
    ["ja", "ja"],
    ["pt-PT", "pt-PT"],
    ["pt", "pt-BR"],
    ["zh-Hant-HK", "zh-TW"],
    ["nn-NO", "nb"],
    ["fr-CA", "fr"],
    ["el, he", "en"],
  ]) {
    const page = await request(f.app)
      .get(path)
      .set("Accept-Language", tag)
      .expect(200);
    assert.equal(page.headers["content-language"], want, tag);
    assert.ok(page.text.includes(`<html lang="${want}" dir="ltr">`), tag);
    assert.ok(
      page.text.includes(
        "<h1>" + cancellation.strings(want, locales).reviewTitle + "</h1>",
      ),
      tag,
    );
    assert.match(page.text, /Lamp · Brass/);
  }
  // An explicit choice wins and is carried through the confirm step.
  const chosen = await request(f.app)
    .get(path + "?confirm=1&lang=ko")
    .set("Accept-Language", "de")
    .expect(200);
  assert.equal(chosen.headers["content-language"], "ko");
  assert.match(chosen.text, /<form method="post" action="[^"]+\?lang=ko">/);
  // A value that is not one of the 24 codes is not a choice.
  const odd = await request(f.app)
    .get(path + "?lang=" + encodeURIComponent('de"><script>'))
    .set("Accept-Language", "it")
    .expect(200);
  assert.equal(odd.headers["content-language"], "it");
  assert.doesNotMatch(odd.text, /<script>/);
});

test("without FEATURE_I18N the cancellation and signup pages keep their three languages", async (t) => {
  const f = app(t, false);
  const path = new URL(manageLink({ d: f.d, env: f.env }, shop, "5001"))
    .pathname;
  for (const [tag, want] of [
    ["de", "en"],
    ["ja", "en"],
    ["fr-CA", "fr"],
    ["es", "es"],
  ]) {
    const page = await request(f.app)
      .get(path)
      .set("Accept-Language", tag)
      .expect(200);
    assert.equal(page.headers["content-language"], want, tag);
    assert.ok(page.text.includes(`<html lang="${want}"><head>`), tag);
  }
  await request(f.app)
    .get(path + "?lang=de")
    .set("Accept-Language", "es")
    .expect(200)
    .expect("Content-Language", "es");
  // Signup: the form labels, the held request and the mail are English for
  // a German buyer, exactly as before.
  const config = await f.proxy("f/signup/config", { locale: "de" }).expect(200);
  assert.equal(config.body.text.name, signup.words.en.name);
  await f
    .proxy("f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      locale: "de",
    })
    .expect(202);
  await until(() => f.mail.length === 1);
  assert.equal(f.mail[0].subject, signup.words.en.subject);
  const row = f.d.one("select details from signup_pending");
  assert.equal(f.v.open(shop, row.details).lang, undefined);
  const link = /https:\/\/test\.invalid(\/f\/signup\/confirm\/\S+)/.exec(
    f.mail[0].text,
  )[1];
  const page = await request(f.app)
    .get(link)
    .set("Accept-Language", "de")
    .expect(200);
  assert.equal(page.headers["content-language"], "en");
  assert.ok(page.text.includes('<html lang="en"><head>'));
});

test("with FEATURE_I18N the signup form, confirmation mail and pages follow the buyer's language", async (t) => {
  const f = app(t, true);
  const de = signup.wordsIn("de");
  const config = await f
    .proxy("f/signup/config", { locale: "de-DE" })
    .expect(200);
  assert.equal(config.body.text.name, de.name);
  assert.equal(config.body.text.check, de.check);
  // The consent wording shown is the one that would be recorded.
  assert.equal(config.body.text.consent, signup.words.en.consent);
  await f
    .proxy("f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      locale: "de-DE",
    })
    .expect(202);
  await until(() => f.mail.length === 1);
  const mail = f.mail[0];
  assert.equal(mail.subject, de.subject);
  assert.ok(mail.text.startsWith(de.hello + ",\n\n" + de.ask + "\nMug\n"));
  assert.ok(mail.text.endsWith(de.expires));
  // The language is frozen on the held request, sealed with the rest.
  const row = f.d.one("select details from signup_pending");
  assert.doesNotMatch(row.details, /"lang"|de-DE/);
  const details = f.v.open(shop, row.details);
  assert.equal(details.lang, "de");
  assert.equal(details.locale, "en");
  const link = /https:\/\/test\.invalid(\/f\/signup\/confirm\/\S+)/.exec(
    mail.text,
  )[1];
  for (const [tag, want] of [
    ["de", "de"],
    ["th-TH", "th"],
    ["es-MX", "es"],
    ["xx", "en"],
  ]) {
    const page = await request(f.app)
      .get(link)
      .set("Accept-Language", tag)
      .expect(200);
    const w = signup.wordsIn(want);
    assert.equal(page.headers["content-language"], want);
    assert.ok(page.text.includes(`<html lang="${want}" dir="ltr">`), tag);
    assert.ok(page.text.includes("<h1>" + w.confirmTitle + "</h1>"), tag);
    assert.ok(
      page.text.includes('<button type="submit">' + w.confirmButton),
      tag,
    );
  }
  const done = await request(f.app)
    .post(link)
    .set("Accept-Language", "de")
    .expect(200);
  assert.ok(done.text.includes("<h1>" + de.confirmed + "</h1>"));
  assert.equal(f.d.all("select * from alerts").length, 1);
  // The confirmed alert remembers German, so its restock mail is German.
  assert.deepEqual(
    f.d.all("select locale from mail_languages").map((row) => row.locale),
    ["de"],
  );
  // The rejoin line of that alert's restock mail is German too, and the
  // same alert without the flag's wide list would get the English line.
  f.d.run(
    "insert into signup_settings(shop,rejoin,updated) values(?,1,?)",
    shop,
    Date.now(),
  );
  const alert = f.d.one("select * from alerts");
  const base = { text: "body", html: "<div>body</div>" };
  const german = signup.withRejoin(f.d, f.v, f.env, shop, alert, buyer, base);
  assert.ok(german.text.startsWith("body\n\n" + de.rejoinLine + "\nhttps://"));
  assert.ok(german.html.includes(">" + de.rejoinLink + "</a>"));
  const narrow = signup.withRejoin(
    f.d,
    f.v,
    { ...f.env, FEATURE_I18N: "0" },
    shop,
    alert,
    buyer,
    base,
  );
  assert.ok(narrow.text.includes(signup.words.en.rejoinLine));
  // The link is spent: the same page in Japanese says so.
  const again = await request(f.app)
    .get(link)
    .set("Accept-Language", "ja")
    .expect(200);
  assert.ok(
    again.text.includes("<h1>" + signup.wordsIn("ja").expired + "</h1>"),
  );
});
