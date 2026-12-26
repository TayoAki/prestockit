import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { database } from "../../db.js";
import { featureRuntime, loadFeatures } from "../../registry.js";
import {
  applyMailDesign,
  copyTag,
  mailAdmin,
  rememberLocale,
} from "../../mail.js";
import feature, {
  keys,
  legacyLocales,
  locales,
  machineTranslated,
  resolveLocale,
  t,
} from "./index.js";

const shop = "themelizard.myshopify.com";
const features = (await loadFeatures(new URL("../", import.meta.url))).filter(
  ({ name }) => name === "i18n",
);
const localeDir = new URL(
  "../../extensions/preorder/locales/",
  import.meta.url,
);
const themeFile = (l) => (l === "en" ? "en.default" : l) + ".json";
const read = (url) => JSON.parse(readFileSync(url, "utf8"));
const flatten = (doc, prefix = "") =>
  Object.entries(doc).flatMap(([k, v]) =>
    typeof v === "string" ? [[prefix + k, v]] : flatten(v, prefix + k + "."),
  );

function fixture(flag = "1", extra = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_I18N: flag,
    MAIL_TEMPLATES: "1",
    ...extra,
  };
  const role = { owner: true };
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: role.owner,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run("insert into stores(shop) values(?)", shop);
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  return { app, d, work, admin, env, role };
}

const design = {
  brand: "Pine",
  accent: "#173933",
  logo: "",
  subject: "Your item returned",
  body: "[stock]\n[variant]\n[withdrawal]\nThanks for waiting",
};
function publish(
  d,
  locale = "en",
  kind = "restock",
  copy = design,
  fallback = 1,
) {
  d.run(
    "insert into mail_designs(shop,kind,locale,revision,draft,live,is_default) values(?,?,?,1,?,?,?)",
    shop,
    kind,
    locale,
    JSON.stringify(copy),
    JSON.stringify(copy),
    fallback,
  );
}
function alert(d, code, locale) {
  d.run(
    "insert or ignore into items(shop,id,title,url,stock) values(?,?,?,?,0)",
    shop,
    "11",
    "Tee",
    "https://shop.test/products/tee",
  );
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
    shop,
    "11",
    "r-" + code,
    "sealed",
    code,
    Date.now(),
  );
  if (locale) rememberLocale(d, shop, code, locale);
}
const context = (code) => ({
  code,
  title: "Tee",
  variantLink: "https://shop.test/products/tee?variant=11",
  forget: "https://test.invalid/forget/x",
});

// ---------------------------------------------------------------- strings

test("the theme extension ships all 24 languages, key for key identical to English", () => {
  // Theme editor (schema) strings live in *.schema.json beside the buyer
  // strings. Shopify falls back to the default schema file for a language
  // that has none, so they are checked separately: any schema file that
  // ships must match the English one key for key.
  const all = readdirSync(localeDir).sort();
  const schemas = all.filter((f) => f.endsWith(".schema.json"));
  const files = all.filter((f) => !f.endsWith(".schema.json"));
  assert.deepEqual(files, locales.map(themeFile).sort());
  if (schemas.length) {
    assert.ok(schemas.includes("en.default.schema.json"));
    const base = flatten(read(new URL("en.default.schema.json", localeDir)));
    for (const f of schemas) {
      assert.ok(
        files.includes(f.replace(".schema.json", ".json")),
        f + " has no buyer strings file",
      );
      const entries = flatten(read(new URL(f, localeDir)));
      assert.deepEqual(
        entries.map(([k]) => k),
        base.map(([k]) => k),
        f,
      );
      for (const [k, v] of entries) assert.ok(v.trim(), f + " " + k);
    }
  }
  assert.equal(locales.length, 24);
  const english = flatten(read(new URL("en.default.json", localeDir)));
  for (const l of locales) {
    const raw = readFileSync(new URL(themeFile(l), localeDir), "utf8");
    // Keep every file small: theme app extensions have size limits.
    assert.ok(Buffer.byteLength(raw) < 15000, l);
    const entries = flatten(JSON.parse(raw));
    assert.deepEqual(
      entries.map(([k]) => k),
      english.map(([k]) => k),
      l,
    );
    for (const [k, v] of entries) {
      assert.ok(v.trim() && v === v.trim(), l + " " + k);
      assert.doesNotMatch(v, /[<>{}\u0000-\u001f]/, l + " " + k);
    }
    // A sentence with a value marks its place with [name]. Every language
    // carries exactly the markers of the English sentence.
    const markers = (text) => [...text.matchAll(/\[[a-z]+\]/g)].map(String);
    entries.forEach(([k, v], i) =>
      assert.deepEqual(
        markers(v).sort(),
        markers(english[i][1]).sort(),
        l + " " + k,
      ),
    );
  }
  const marked = english
    .filter(([, v]) => /\[[a-z]+\]/.test(v))
    .map(([k]) => k);
  assert.deepEqual(marked.sort(), [
    "preorder.countdown_time",
    "preorder.deposit_date",
    "preorder.deposit_ship",
    "preorder.each_price",
    "preorder.terms_date",
  ]);
  // A new language is real copy, not the English file under another name.
  for (const l of machineTranslated) {
    const entries = flatten(read(new URL(themeFile(l), localeDir)));
    const same = entries.filter(([, v], i) => v === english[i][1]).length;
    assert.ok(same < 4, l);
  }
});

test("every server string exists in every language with the same variables", () => {
  const variables = (s) => [...s.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
  assert.ok(keys.length >= 36);
  const english = read(new URL("./strings/en.json", import.meta.url));
  for (const l of locales) {
    const table = read(new URL("./strings/" + l + ".json", import.meta.url));
    assert.deepEqual(Object.keys(table), keys, l);
    for (const key of keys) {
      const text = table[key];
      assert.ok(
        typeof text === "string" && text.trim() === text && text,
        l + key,
      );
      assert.doesNotMatch(text, /[<>\u0000-\u001f]/, l + " " + key);
      assert.deepEqual(
        variables(text).sort(),
        variables(english[key]).sort(),
        l + key,
      );
    }
    // Default subjects must be accepted by the template editor's copy rule.
    for (const key of ["mail.restockSubject", "mail.delaySubject"]) {
      assert.ok(table[key].length <= 120, l);
      assert.doesNotMatch(table[key], /[\[\]]|https?:|www\.|@/i, l);
    }
  }
  assert.deepEqual(
    readdirSync(new URL("./strings/", import.meta.url)).sort(),
    locales.map((l) => l + ".json").sort(),
  );
  assert.deepEqual(machineTranslated, locales.slice(3));
  assert.deepEqual(legacyLocales, ["en", "es", "fr"]);
});

test("t interpolates, falls back to English and refuses unknown keys", () => {
  assert.equal(
    t("de", "portal.refund", { amount: "20,00 €" }),
    "Erstattung auf deine ursprüngliche Zahlungsmethode: 20,00 €",
  );
  assert.equal(t("de-AT", "mail.restockSubject"), "Wieder auf Lager");
  assert.equal(t("pt_PT", "mail.product"), "Ver variante");
  assert.equal(t("xx", "withdrawal.button"), "Remove alert");
  assert.equal(t(undefined, "withdrawal.button"), "Remove alert");
  assert.equal(t("constructor", "withdrawal.button"), "Remove alert");
  assert.throws(() => t("en", "nope"), /Unknown translation key/);
  assert.throws(() => t("en", "constructor"), /Unknown translation key/);
  assert.throws(() => t("en", "portal.refund"), /Missing translation variable/);
  assert.throws(() => t("en", "portal.refund", {}), /Missing/);
  // Values are inserted as text. The caller escapes for HTML.
  assert.equal(t("en", "portal.order", { order: "<b>" }), "Order <b>");
});

test("resolveLocale maps regional and script tags to the supported languages", () => {
  const cases = {
    en: "en",
    "en-GB": "en",
    "fr-CA": "fr",
    pt: "pt-BR",
    "pt-br": "pt-BR",
    "pt-PT": "pt-PT",
    zh: "zh-CN",
    "zh-Hans": "zh-CN",
    "zh-Hant": "zh-TW",
    "zh-HK": "zh-TW",
    zh_TW: "zh-TW",
    no: "nb",
    "nb-NO": "nb",
    ja: "ja",
  };
  for (const [input, want] of Object.entries(cases))
    assert.equal(resolveLocale(input), want, input);
  for (const bad of [
    "",
    "xx",
    "e",
    "../etc",
    "de".repeat(20),
    7,
    null,
    "__proto__",
  ])
    assert.equal(resolveLocale(bad), undefined);
  assert.equal(resolveLocale("de", legacyLocales), undefined);
  assert.equal(resolveLocale("es-MX", legacyLocales), "es");
});

test("the reviewed English, Spanish and French copy is unchanged by the move", () => {
  const original = {
    en: {
      "withdrawal.title": "Remove stock alert",
      "withdrawal.description":
        "Remove this one-time restock alert and its saved details? Your other alerts and orders will stay the same.",
      "withdrawal.button": "Remove alert",
      "withdrawal.keep": "To keep the alert, close this page.",
      "withdrawal.done_title": "Request processed",
      "withdrawal.done":
        "Any matching alert has been removed. You can close this page.",
      "mail.stock":
        "is available again. Inventory may change. This does not reserve stock.",
      "mail.one":
        "You requested this one-time stock alert. Remove your details",
      "mail.product": "View variant",
      "mail.delay": "Your preorder has been delayed.",
      "mail.ship": "New expected ship date",
      "mail.original": "originally",
      "mail.help":
        "For cancellation options before shipping, open your order confirmation and select Cancel items if available, or contact the store with your order number.",
      "mail.restockSubject": "Back in stock",
      "mail.delaySubject": "Updated preorder shipping date",
    },
    es: {
      "withdrawal.title": "Eliminar aviso de disponibilidad",
      "withdrawal.description":
        "¿Quieres eliminar este aviso y sus datos guardados? Tus otros avisos y pedidos no cambiarán.",
      "withdrawal.button": "Eliminar aviso",
      "withdrawal.keep": "Para conservar el aviso, cierra esta página.",
      "withdrawal.done_title": "Solicitud procesada",
      "withdrawal.done":
        "Si existía un aviso asociado, se ha eliminado. Puedes cerrar esta página.",
      "mail.stock":
        "vuelve a estar disponible. El inventario puede cambiar. Este aviso no reserva existencias.",
      "mail.one":
        "Solicitaste este único aviso de disponibilidad. Elimina tus datos",
      "mail.product": "Ver variante",
      "mail.delay": "Tu pedido anticipado se ha retrasado.",
      "mail.ship": "Nueva fecha prevista de envío",
      "mail.original": "fecha inicial",
      "mail.help":
        "Para solicitar la cancelación antes del envío, abre la confirmación del pedido y selecciona Cancelar artículos si está disponible, o contacta con la tienda indicando el número de pedido.",
      "mail.restockSubject": "De nuevo disponible",
      "mail.delaySubject": "Cambio de fecha de envío del pedido anticipado",
    },
    fr: {
      "withdrawal.title": "Supprimer l’alerte de retour en stock",
      "withdrawal.description":
        "Supprimer cette alerte unique et ses données enregistrées ? Vos autres alertes et commandes resteront inchangées.",
      "withdrawal.button": "Supprimer l’alerte",
      "withdrawal.keep": "Pour conserver cette alerte, fermez cette page.",
      "withdrawal.done_title": "Demande traitée",
      "withdrawal.done":
        "Toute alerte correspondante a été supprimée. Vous pouvez fermer cette page.",
      "mail.stock":
        "est de nouveau disponible. Le stock peut changer. Cette alerte ne réserve aucun article.",
      "mail.one":
        "Vous avez demandé cette alerte unique. Supprimer vos données",
      "mail.product": "Voir la variante",
      "mail.delay": "Votre précommande a été retardée.",
      "mail.ship": "Nouvelle date d’expédition prévue",
      "mail.original": "date initiale",
      "mail.help":
        "Pour demander une annulation avant l’expédition, ouvrez la confirmation de commande et sélectionnez Annuler des articles si cette option est disponible, ou contactez la boutique avec votre numéro de commande.",
      "mail.restockSubject": "De nouveau en stock",
      "mail.delaySubject": "Nouvelle date d’expédition de la précommande",
    },
  };
  for (const [l, table] of Object.entries(original))
    for (const [key, text] of Object.entries(table))
      assert.equal(t(l, key), text, l + " " + key);
});

// ------------------------------------------------------- flag and pages

const code = "0b9a5c1e-1111-4222-8333-444455556666";
const page = (app, language) =>
  request(app)
    .get("/forget/" + code)
    .set("Accept-Language", language);

test("with the flag off everything keeps the three-language behaviour", async () => {
  const { app, d, admin, env } = fixture("0");
  const german = await page(app, "de-DE,de;q=0.9").expect(200);
  assert.equal(german.get("Content-Language"), "en");
  assert.match(german.text, /<h1>Remove stock alert<\/h1>/);
  const french = await page(app, "fr-FR,fr;q=0.9,en;q=0.5").expect(200);
  assert.equal(french.get("Content-Language"), "fr");
  assert.match(french.text, /<h1>Supprimer l’alerte de retour en stock<\/h1>/);
  assert.match(french.text, /<html lang="fr">/);
  // No action, no load entry.
  await admin({ action: "i18nAdaptSync" }).expect(400);
  // The buyer language is not remembered beyond the original three.
  alert(d, "v2-" + code, "de-DE");
  assert.equal(d.one("select count(*) n from mail_languages").n, 0);
  alert(d, "v2-" + code.replace("0b", "1b"), "es-MX");
  assert.equal(d.one("select locale from mail_languages").locale, "es");
  // The template editor refuses the new languages, and a stored German
  // design or merchant translation is never used.
  await assert.rejects(async () =>
    mailAdmin(
      d,
      shop,
      { action: "mailTemplate", mode: "load", kind: "restock", locale: "de" },
      env,
      true,
    ),
  );
  publish(d, "en");
  publish(d, "de", "restock", { ...design, subject: "Wieder da" }, 0);
  d.run("update mail_languages set locale='de'");
  const mail = applyMailDesign(
    d,
    shop,
    env,
    "restock",
    context("v2-" + code.replace("0b", "1b")),
    {},
  );
  assert.equal(mail.subject, "Your item returned · Pine");
  assert.match(mail.text, /is available again/);
});

test("with the flag on the withdrawal page answers in the visitor's language", async () => {
  const { app } = fixture("1");
  const german = await page(app, "de-DE,de;q=0.9,en;q=0.8").expect(200);
  assert.equal(german.get("Content-Language"), "de");
  assert.match(german.get("Vary"), /Accept-Language/);
  assert.match(german.text, /<html lang="de" dir="ltr">/);
  assert.match(german.text, /<h1>Benachrichtigung entfernen<\/h1>/);
  assert.match(german.get("Content-Security-Policy"), /default-src 'none'/);
  const taiwan = await page(app, "zh-TW,zh;q=0.9").expect(200);
  assert.equal(taiwan.get("Content-Language"), "zh-TW");
  assert.match(taiwan.text, /移除到貨通知/);
  const brazil = await page(app, "pt").expect(200);
  assert.equal(brazil.get("Content-Language"), "pt-BR");
  const unknown = await page(app, "sw,xx;q=0.5").expect(200);
  assert.equal(unknown.get("Content-Language"), "en");
  // The reviewed languages are byte for byte what they were.
  const spanish = await page(app, "es").expect(200);
  assert.match(spanish.text, /<h1>Eliminar aviso de disponibilidad<\/h1>/);
  // POST with an unknown link gives the same localized receipt.
  const done = await request(app)
    .post("/forget/" + code)
    .set("Accept-Language", "ja")
    .expect(200);
  assert.match(done.text, /<h1>依頼を処理しました<\/h1>/);
  assert.doesNotMatch(done.text, /<form/);
  // A later application built with the flag off is back to three languages.
  const off = fixture("0");
  const again = await page(off.app, "de").expect(200);
  assert.equal(again.get("Content-Language"), "en");
});

// ------------------------------------------------------------ mail

test("with the flag on a design can be saved in a new language and reaches that buyer", async () => {
  const { d, env } = fixture("1");
  const loaded = await mailAdmin(
    d,
    shop,
    { action: "mailTemplate", mode: "load", kind: "restock", locale: "ja" },
    env,
    true,
  );
  assert.equal(loaded.editor.configuration.design.subject, "再入荷のお知らせ");
  await assert.rejects(async () =>
    mailAdmin(
      d,
      shop,
      { action: "mailTemplate", mode: "load", kind: "restock", locale: "xx" },
      env,
      true,
    ),
  );
  publish(d, "en");
  publish(d, "de", "restock", { ...design, subject: "Wieder da" }, 0);
  alert(d, "v2-" + code, "de-CH");
  assert.equal(d.one("select locale from mail_languages").locale, "de");
  const mail = applyMailDesign(d, shop, env, "restock", context("v2-" + code), {
    from: "a",
  });
  assert.equal(mail.subject, "Wieder da · Pine");
  assert.match(mail.text, /Tee ist wieder verfügbar\./);
  assert.match(mail.html, /<div lang="de"/);
  assert.match(mail.html, /Deine Angaben entfernen<\/a>/);
  assert.equal(mail.from, "a");
  // A buyer whose language has no design gets the fallback design, whole.
  const other = "v2-" + code.replace("0b", "2b");
  alert(d, other, "ko-KR");
  const fallback = applyMailDesign(d, shop, env, "restock", context(other), {});
  assert.equal(fallback.subject, "Your item returned · Pine");
  assert.match(fallback.html, /<div lang="en"/);
});

test("an older database is widened once and keeps its designs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "app.db");
  database(file).run("insert into stores(shop) values(?)", shop);
  const raw = new DatabaseSync(file);
  raw.exec(`DROP TABLE mail_designs;
    CREATE TABLE mail_designs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('restock','delay')),
      locale TEXT NOT NULL CHECK(locale IN ('en','es','fr')),revision INTEGER NOT NULL,
      draft TEXT,live TEXT,is_default INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,kind,locale));
    CREATE UNIQUE INDEX mail_fallback ON mail_designs(shop,kind) WHERE is_default=1;`);
  const insert = raw.prepare(
    "insert into mail_designs(shop,kind,locale,revision,draft,live,is_default) values(?,?,?,?,?,?,?)",
  );
  insert.run(shop, "restock", "fr", 7, "draft", "live", 1);
  insert.run(shop, "delay", "es", 2, null, null, 0);
  assert.throws(
    () => insert.run(shop, "restock", "de", 1, null, null, 0),
    /CHECK/,
  );
  raw.close();

  const d = database(file);
  assert.deepEqual(
    d
      .all(
        "select kind,locale,revision,draft,live,is_default from mail_designs order by kind",
      )
      .map((r) => ({ ...r })),
    [
      {
        kind: "delay",
        locale: "es",
        revision: 2,
        draft: null,
        live: null,
        is_default: 0,
      },
      {
        kind: "restock",
        locale: "fr",
        revision: 7,
        draft: "draft",
        live: "live",
        is_default: 1,
      },
    ],
  );
  d.run(
    "insert into mail_designs(shop,kind,locale,revision) values(?,?,?,1)",
    shop,
    "restock",
    "zh-TW",
  );
  assert.throws(() =>
    d.run(
      "insert into mail_designs(shop,kind,locale,revision) values(?,?,?,1)",
      shop,
      "restock",
      "xx",
    ),
  );
  // The single-fallback index and the cascade survive the copy.
  assert.throws(() =>
    d.run(
      "insert into mail_designs(shop,kind,locale,revision,is_default) values(?,?,?,1,1)",
      shop,
      "restock",
      "it",
    ),
  );
  assert.equal(
    d.one(
      "select count(*) n from sqlite_master where name in ('mail_designs_wide')",
    ).n,
    0,
  );
  // A second start does not rebuild: the rowids are untouched.
  const before = d
    .all("select rowid r,locale from mail_designs order by r")
    .map((r) => ({ ...r }));
  const again = database(file);
  assert.deepEqual(
    again
      .all("select rowid r,locale from mail_designs order by r")
      .map((r) => ({ ...r })),
    before,
  );
  again.run("delete from stores where shop=?", shop);
  assert.equal(again.one("select count(*) n from mail_designs").n, 0);
});

test("the feature object follows the contract", () => {
  assert.equal(feature.name, "i18n");
  assert.equal(feature.flag, "FEATURE_I18N");
  assert.equal(features.length, 1);
  assert.match(features[0].panel, /psFeatures \?\?= \{\}\)\["i18n"\]/);
  // The panel ships its own copy in the three merchant languages.
  for (const l of ["en:", "fr:", "es:"])
    assert.ok(features[0].panel.includes(l));
});

// ------------------------------------------------- Translate & Adapt

// A fake Shopify Admin API. Nothing here reaches the network.
function shopify(published = ["en", "de", "fr", "ja", "sw"]) {
  const state = {
    metafields: new Map(),
    writes: [],
    intents: [],
    intent: null,
    // What Shopify stores for a value it was sent (identity by default).
    store: (value) => value,
    lookups: [],
    translations: {},
    lose: null,
    userErrors: [],
    denied: false,
    offline: false,
    // What Shopify answers for Metafield.translatable. undefined leaves the
    // field out of the answer.
    translatable: true,
    reads: [],
  };
  const id = (key) => "gid://shopify/Metafield/" + key;
  state.id = id;
  state.g = async (query, variables) => {
    if (state.offline) throw Error("network");
    if (query.includes("I18nAdaptRead")) {
      state.reads.push(query);
      assert.match(
        query,
        /metafields\(first: 4, keys: \$keys\) \{ nodes \{ id key value type translatable compareDigest \} \}/,
      );
      assert.deepEqual(variables.keys, [
        "prestockit.mail_restock_subject",
        "prestockit.mail_restock_body",
        "prestockit.mail_delay_subject",
        "prestockit.mail_delay_body",
      ]);
      return {
        shop: {
          id: "gid://shopify/Shop/1",
          metafields: {
            nodes: [...state.metafields]
              .filter(([key]) => variables.keys.includes("prestockit." + key))
              .map(([key, value]) => ({
                id: id(key),
                compareDigest: "seen-" + key,
                key: "prestockit." + key,
                value,
                type: "single_line_text_field",
                ...(state.translatable === undefined
                  ? {}
                  : { translatable: state.translatable }),
              })),
          },
        },
      };
    }
    if (query.includes("I18nAdaptWrite")) {
      state.writes.push(variables.metafields);
      // README rule 3: the intent is on record before the mutation leaves.
      state.intents.push(state.intent?.() ?? null);
      // Documented shape: [MetafieldsSetInput!]!, at most 25, each with
      // ownerId, namespace, key, type and value.
      assert.match(
        query,
        /metafieldsSet\(metafields: \$metafields\) \{ metafields \{ id key \} userErrors \{ field message code \} \}/,
      );
      assert.ok(variables.metafields.length <= 25);
      for (const m of variables.metafields)
        assert.deepEqual(Object.keys(m), [
          "ownerId",
          "namespace",
          "key",
          "type",
          "value",
          "compareDigest",
        ]);
      if (state.userErrors.length)
        return {
          metafieldsSet: { metafields: [], userErrors: state.userErrors },
        };
      if (state.lose === "before") throw Error("network");
      for (const m of variables.metafields)
        state.metafields.set(m.key, state.store(m.value));
      if (state.lose === "after") throw Error("network");
      return { metafieldsSet: { metafields: [], userErrors: [] } };
    }
    if (query.includes("I18nAdaptLocales")) {
      assert.match(
        query,
        /shopLocales\(published: true\) \{ locale primary \}/,
      );
      if (state.denied) throw Error("ACCESS_DENIED");
      return {
        shopLocales: published.map((locale, i) => ({
          locale,
          primary: i === 0,
        })),
      };
    }
    if (query.includes("I18nAdaptTranslations")) {
      state.lookups.push(variables);
      const names = Object.keys(variables).filter((k) => /^l\d+$/.test(k));
      for (const name of names)
        assert.ok(
          query.includes(
            name +
              ": translations(locale: $" +
              name +
              ") { key value outdated market { id } }",
          ),
        );
      assert.ok(
        query.includes(
          "translatableResourcesByIds(first: 10, resourceIds: $ids) { nodes { resourceId",
        ),
      );
      // The deprecated METAFIELD resource type is never used.
      assert.doesNotMatch(query, /resourceType|translatableResources\(/);
      return {
        translatableResourcesByIds: {
          nodes: variables.ids.map((resourceId) => ({
            resourceId,
            ...Object.fromEntries(
              names.map((name) => [
                name,
                state.translations[resourceId]?.[variables[name]] ?? [],
              ]),
            ),
          })),
        },
      };
    }
    throw Error("Unexpected query");
  };
  return state;
}
const adapt = await import("./adapt.js");
const rows = (d) =>
  d
    .all("select key,state,metafield from i18n_adapt order by key")
    .map((r) => ({ ...r }));

test("sync records intent, writes once, confirms by reading and is idempotent", async () => {
  const { d, env } = fixture("1");
  const s = shopify();
  assert.deepEqual(
    await adapt.sync(d, shop, { ...env, MAIL_TEMPLATES: "0" }, s.g),
    {
      ok: false,
      reason: "templates_off",
    },
  );
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: false,
    reason: "no_design",
  });
  assert.equal(s.writes.length, 0);
  publish(d, "en");
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 2,
  });
  assert.deepEqual(s.writes, [
    [
      {
        ownerId: "gid://shopify/Shop/1",
        namespace: "prestockit",
        key: "mail_restock_subject",
        compareDigest: null,
        type: "single_line_text_field",
        value: design.subject,
      },
      {
        ownerId: "gid://shopify/Shop/1",
        namespace: "prestockit",
        key: "mail_restock_body",
        compareDigest: null,
        type: "multi_line_text_field",
        value: design.body,
      },
    ],
  ]);
  assert.deepEqual(rows(d), [
    {
      key: "mail_restock_body",
      state: "confirmed",
      metafield: s.id("mail_restock_body"),
    },
    {
      key: "mail_restock_subject",
      state: "confirmed",
      metafield: s.id("mail_restock_subject"),
    },
  ]);
  // Nothing changed: no second write.
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 0,
  });
  assert.equal(s.writes.length, 1);
  // A new published wording is sent once more.
  d.run(
    "update mail_designs set live=? where locale='en'",
    JSON.stringify({ ...design, subject: "It is back" }),
  );
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 2,
  });
  assert.equal(s.metafields.get("mail_restock_subject"), "It is back");
  assert.equal(s.writes.length, 2);
});

test("sync rechecks current Shopify copy, uses conditional writes and never claims success offline", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  for (let i = 0; i < 25; i++) s.metafields.set("other_" + i, "unrelated");
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 2,
  });
  s.offline = true;
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: false,
    reason: "unavailable",
  });
  s.offline = false;
  s.metafields.delete("mail_restock_subject");
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 1,
  });
  assert.equal(s.writes.at(-1)[0].compareDigest, null);
  s.metafields.set("mail_restock_body", "Changed in Shopify");
  s.userErrors = [{ code: "STALE_OBJECT" }];
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: false,
    reason: "refused",
  });
  assert.equal(s.writes.at(-1)[0].compareDigest, "seen-mail_restock_body");
  assert.equal(s.metafields.get("mail_restock_body"), "Changed in Shopify");
  assert.equal(s.writes.length, 3);
});

test("sync immediately drops cached translations if the Shopify source is no longer translatable or a write races", async () => {
  for (const reason of ["not_translatable", "refused"]) {
    const { d, env } = fixture("1");
    publish(d, "en");
    const s = shopify();
    const now = Date.now();
    await adapt.sync(d, shop, env, s.g, now);
    s.translations = {
      [s.id("mail_restock_subject")]: {
        de: [{ key: "value", value: "Wieder da", outdated: false }],
      },
    };
    assert.equal(await adapt.fetchTranslations(d, shop, env, s.g, now), "done");
    assert.equal(d.one("select count(*) n from mail_translations").n, 1);
    if (reason === "not_translatable") s.translatable = false;
    else {
      s.metafields.set("mail_restock_subject", "Changed elsewhere");
      s.userErrors = [{ code: "STALE_OBJECT" }];
    }
    assert.deepEqual(await adapt.sync(d, shop, env, s.g, now + 1), {
      ok: false,
      reason,
    });
    assert.equal(d.one("select count(*) n from mail_translations").n, 0);
    assert.equal(adapt.status(d, shop, env).fetch, null);
  }
});

test("a changed source in Shopify drops old translations without an automatic write", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  const now = Date.now();
  await adapt.sync(d, shop, env, s.g, now);
  s.translations = {
    [s.id("mail_restock_subject")]: {
      de: [{ key: "value", value: "Wieder da", outdated: false }],
    },
  };
  assert.equal(await adapt.fetchTranslations(d, shop, env, s.g, now), "done");
  assert.equal(d.one("select count(*) n from mail_translations").n, 1);
  s.metafields.set("mail_restock_subject", "Changed elsewhere");
  assert.equal(
    await adapt.fetchTranslations(d, shop, env, s.g, now + 3700000),
    "idle",
  );
  assert.equal(d.one("select count(*) n from mail_translations").n, 0);
  assert.equal(s.writes.length, 1);
  assert.equal(s.lookups.length, 1);
});

test("a lost response is reconciled by reading and the write is never repeated blindly", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  // Shopify applied the write but the answer was lost.
  const applied = shopify();
  applied.lose = "after";
  assert.deepEqual(await adapt.sync(d, shop, env, applied.g), {
    ok: false,
    reason: "awaiting_confirmation",
  });
  assert.ok(rows(d).every((r) => r.state === "pending"));
  applied.lose = null;
  await feature.tick({ d, shop, env, g: applied.g, now: Date.now() });
  assert.ok(rows(d).every((r) => r.state === "confirmed" && r.metafield));
  assert.deepEqual(await adapt.sync(d, shop, env, applied.g), {
    ok: true,
    written: 0,
  });
  assert.equal(applied.writes.length, 1);

  // Shopify never received it. The app must not resend on its own.
  d.run("delete from i18n_adapt");
  const lost = shopify();
  lost.lose = "before";
  const started = Date.now();
  assert.equal(
    (await adapt.sync(d, shop, env, lost.g, started)).reason,
    "awaiting_confirmation",
  );
  lost.lose = null;
  assert.equal(
    (await adapt.sync(d, shop, env, lost.g, started + 1000)).reason,
    "awaiting_confirmation",
  );
  await feature.tick({ d, shop, env, g: lost.g, now: started + 2000 });
  assert.equal(lost.writes.length, 1);
  assert.ok(rows(d).every((r) => r.state === "pending"));
  // While Shopify cannot be read, nothing is decided and nothing is sent.
  lost.offline = true;
  await feature.tick({ d, shop, env, g: lost.g, now: started + 400000 });
  assert.equal(
    (await adapt.sync(d, shop, env, lost.g, started + 400000)).reason,
    "awaiting_confirmation",
  );
  assert.ok(rows(d).every((r) => r.state === "pending"));
  lost.offline = false;
  // A fresh negative read after the settling time closes the attempt.
  await feature.tick({ d, shop, env, g: lost.g, now: started + 400000 });
  assert.ok(rows(d).every((r) => r.state === "unconfirmed"));
  assert.equal(lost.writes.length, 1);
  // Only a new deliberate sync writes again.
  assert.deepEqual(await adapt.sync(d, shop, env, lost.g, started + 500000), {
    ok: true,
    written: 2,
  });
  assert.equal(lost.writes.length, 2);
});

test("a refusal from Shopify is recorded and can be retried deliberately", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  s.userErrors = [{ field: ["metafields"], message: "no", code: "INVALID" }];
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: false,
    reason: "refused",
  });
  assert.ok(rows(d).every((r) => r.state === "refused"));
  assert.equal(s.metafields.size, 0);
  s.userErrors = [];
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 2,
  });
});

test("merchant translations from Translate & Adapt reach buyers in that language", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  const now = Date.now();
  await adapt.sync(d, shop, env, s.g, now);
  const subject = s.id("mail_restock_subject"),
    body = s.id("mail_restock_body");
  const value = (text, outdated = false) => [
    { key: "value", value: text, outdated },
  ];
  s.translations = {
    [subject]: {
      de: value("Wieder da"),
      fr: value("De retour"),
      ja: value("古い件名", true),
    },
    [body]: {
      de: value("[stock]\n[variant]\n[withdrawal]\nDanke fürs Warten"),
      // A required line was translated away: the whole language is ignored.
      fr: value("[stock]\n[variante]\n[withdrawal]\nMerci"),
    },
  };
  assert.equal(await adapt.fetchTranslations(d, shop, env, s.g, now), "done");
  assert.deepEqual(s.lookups, [
    { ids: [subject, body], l0: "de", l1: "fr", l2: "ja" },
  ]);
  assert.deepEqual(
    d
      .all("select kind,locale,subject from mail_translations")
      .map((r) => ({ ...r })),
    [{ kind: "restock", locale: "de", subject: "Wieder da" }],
  );
  const view = adapt.status(d, shop, env);
  assert.deepEqual(view.fetch, { state: "done", translated: 1, invalid: 1 });
  assert.deepEqual(view.translations, [{ kind: "restock", locale: "de" }]);

  const german = "v2-" + code;
  alert(d, german, "de");
  const mail = applyMailDesign(d, shop, env, "restock", context(german), {});
  assert.equal(mail.subject, "Wieder da · Pine");
  assert.match(mail.text, /Danke fürs Warten/);
  assert.match(mail.text, /Tee ist wieder verfügbar\./);
  assert.match(mail.html, /<div lang="de"/);
  // The required disclosure and removal link are still there.
  assert.match(mail.html, /href="https:\/\/test\.invalid\/forget\/x"/);
  const french = "v2-" + code.replace("0b", "3b");
  alert(d, french, "fr");
  assert.equal(
    applyMailDesign(d, shop, env, "restock", context(french), {}).subject,
    "Your item returned · Pine",
  );
  // With the flag off the translation is not used.
  assert.equal(
    applyMailDesign(
      d,
      shop,
      { ...env, FEATURE_I18N: "0" },
      "restock",
      context(german),
      {},
    ).subject,
    "Your item returned · Pine",
  );

  // At most one read an hour.
  assert.equal(
    await adapt.fetchTranslations(d, shop, env, s.g, now + 60000),
    "waiting",
  );
  assert.equal(s.lookups.length, 1);

  // Once the merchant changes the source wording, the old translation is
  // not used, and the next pass removes it.
  d.run(
    "update mail_designs set live=? where locale='en'",
    JSON.stringify({ ...design, subject: "New wording" }),
  );
  assert.equal(
    applyMailDesign(d, shop, env, "restock", context(german), {}).subject,
    "New wording · Pine",
  );
  assert.equal(
    await adapt.fetchTranslations(d, shop, env, s.g, now + 3700000),
    "idle",
  );
  assert.equal(d.one("select count(*) n from mail_translations").n, 0);
  assert.equal(s.lookups.length, 1);
});

test("a failing translation read is reported, throttled and never fails the worker", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  const now = Date.now();
  await adapt.sync(d, shop, env, s.g, now);
  s.denied = true;
  await feature.tick({ d, shop, env, g: s.g, now });
  assert.equal(adapt.status(d, shop, env).fetch.state, "failed");
  s.denied = false;
  await feature.tick({ d, shop, env, g: s.g, now: now + 1000 });
  assert.equal(adapt.status(d, shop, env).fetch.state, "failed");
  await feature.tick({ d, shop, env, g: s.g, now: now + 3700000 });
  assert.equal(adapt.status(d, shop, env).fetch.state, "done");
});

test("the sync action is owner only, validated and absent with the flag off", async (t) => {
  const s = shopify();
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    return Response.json({ data: await s.g(query, variables) });
  };
  const { app, d, admin, role } = fixture("1");
  publish(d, "en");
  await request(app)
    .post("/admin")
    .send({ action: "i18nAdaptSync" })
    .expect(401);
  await admin({ action: "i18nAdaptSync", shop: "other.myshopify.com" }).expect(
    400,
  );
  role.owner = false;
  const refused = await admin({ action: "i18nAdaptSync" }).expect(403);
  assert.deepEqual(refused.body, { error: "staff_access" });
  assert.equal(s.writes.length, 0);
  role.owner = true;
  const done = await admin({ action: "i18nAdaptSync" }).expect(200);
  assert.deepEqual(done.body, { ok: true, written: 2 });
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0][0].ownerId, "gid://shopify/Shop/1");

  const off = fixture("0");
  publish(off.d, "en");
  await off.admin({ action: "i18nAdaptSync" }).expect(400);
  assert.equal(s.writes.length, 1);
});

test("load reports coverage and hides the sync state from non-owners", () => {
  const { d, env } = fixture("1");
  const owner = feature.load({ d, shop, env, staff: { owner: true } });
  assert.equal(owner.languages, 24);
  assert.deepEqual(owner.reviewed, ["en", "es", "fr"]);
  assert.equal(owner.machine.length, 21);
  assert.deepEqual(owner.locales, locales);
  assert.deepEqual(owner.adapt, {
    templates: true,
    entries: [],
    fetch: null,
    translations: [],
  });
  const staff = feature.load({ d, shop, env, staff: { owner: false } });
  assert.equal(staff.adapt, null);
  assert.equal(staff.owner, false);
});

test("erasure and retention remove the stored copy, flag on or off", async () => {
  const { d, env, work } = fixture("0");
  publish(d, "en");
  const s = shopify();
  const now = Date.now();
  await adapt.sync(d, shop, { ...env, FEATURE_I18N: "1" }, s.g, now);
  const put = (locale, fetched) =>
    d.run(
      "insert into mail_translations(shop,kind,locale,source,subject,body,fetched) values(?,'restock',?,'s','a','b',?)",
      shop,
      locale,
      fetched,
    );
  put("de", now - 31 * 86400000);
  put("it", now - 86400000);
  // Retention: the worker drops copy Shopify has not confirmed for 30 days.
  await work();
  assert.deepEqual(
    d.all("select locale from mail_translations").map((r) => r.locale),
    ["it"],
  );
  assert.equal(feature.expire({ d, shop, now }), false);
  // Erasure hook, idempotent.
  assert.equal(d.one("select count(*) n from i18n_adapt").n, 2);
  feature.erase.shop({ d, shop });
  feature.erase.shop({ d, shop });
  for (const table of ["i18n_adapt", "i18n_adapt_fetch", "mail_translations"])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
  // Uninstall: everything cascades from the store row.
  await adapt.sync(d, shop, { ...env, FEATURE_I18N: "1" }, s.g, now + 1);
  put("nl", now);
  d.run("delete from stores where shop=?", shop);
  for (const table of ["i18n_adapt", "i18n_adapt_fetch", "mail_translations"])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
  // No buyer data is stored by this feature.
  assert.doesNotMatch(
    readFileSync(new URL("./adapt.js", import.meta.url), "utf8"),
    /email|recipient|customer|console\./i,
  );
});

// ------------------------------------- translatability is checked, not assumed

const delayDesign = {
  ...design,
  subject: "Your order is late",
  body: "[delay]\n[date]\n[items]\n[cancellation]\nSorry",
};

test("sync refuses to report success when Shopify does not offer the metafields for translation", async () => {
  for (const answer of [false, undefined, null]) {
    const { d, env } = fixture("1");
    publish(d, "en");
    const s = shopify();
    s.translatable = answer;
    const now = Date.now();
    assert.deepEqual(await adapt.sync(d, shop, env, s.g, now), {
      ok: false,
      reason: "not_translatable",
    });
    // The question is really asked of Shopify.
    assert.ok(s.reads.length);
    for (const query of s.reads) assert.match(query, /\btype translatable\b/);
    // The wording is in Shopify, and the panel is told it cannot be used.
    assert.equal(s.writes.length, 1);
    assert.deepEqual(adapt.status(d, shop, env).entries, [
      {
        kind: "restock",
        field: "body",
        state: "confirmed",
        translatable: false,
      },
      {
        kind: "restock",
        field: "subject",
        state: "confirmed",
        translatable: false,
      },
    ]);
    // Pressing again neither writes again nor turns into a success.
    assert.deepEqual(await adapt.sync(d, shop, env, s.g, now + 1), {
      ok: false,
      reason: "not_translatable",
    });
    assert.equal(s.writes.length, 1);
    // The worker does not ask for translations of such a metafield, and
    // copy stored earlier is not used any more.
    d.run(
      "insert into mail_translations(shop,kind,locale,source,subject,body,fetched) values(?,'restock','de','old','a','b',?)",
      shop,
      now,
    );
    await feature.tick({ d, shop, env, g: s.g, now: now + 2 });
    assert.equal(s.lookups.length, 0);
    assert.equal(d.one("select count(*) n from mail_translations").n, 0);
    // Once Shopify offers them (for example after a definition is added),
    // a deliberate sync notices without writing again.
    s.translatable = true;
    assert.deepEqual(await adapt.sync(d, shop, env, s.g, now + 3), {
      ok: true,
      written: 0,
    });
    assert.equal(s.writes.length, 1);
    assert.ok(
      adapt.status(d, shop, env).entries.every((e) => e.translatable === true),
    );
    await feature.tick({ d, shop, env, g: s.g, now: now + 4 });
    assert.equal(s.lookups.length, 1);
  }
});

test("a write confirmed later by the worker also records translatability, and a rewrite forgets the old answer", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  s.translatable = false;
  s.lose = "after";
  const now = Date.now();
  assert.equal(
    (await adapt.sync(d, shop, env, s.g, now)).reason,
    "awaiting_confirmation",
  );
  assert.ok(
    adapt.status(d, shop, env).entries.every((e) => e.translatable === null),
  );
  s.lose = null;
  await feature.tick({ d, shop, env, g: s.g, now: now + 1 });
  assert.ok(
    adapt
      .status(d, shop, env)
      .entries.every(
        (e) => e.state === "confirmed" && e.translatable === false,
      ),
  );
  assert.equal(s.lookups.length, 0);
  // New wording while Shopify cannot be read back: the stored "false" (or a
  // stored "true") must not be carried over to the unconfirmed write.
  d.run("update i18n_adapt set translatable=1");
  d.run(
    "update mail_designs set live=? where locale='en'",
    JSON.stringify({ ...design, subject: "It is back" }),
  );
  s.lose = "after";
  await adapt.sync(d, shop, env, s.g, now + 2);
  assert.deepEqual(
    d.all("select translatable t from i18n_adapt").map((r) => r.t),
    [null, null],
  );
});

test("an older i18n_adapt table gains the translatable column once", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE stores(shop TEXT PRIMARY KEY);
    CREATE TABLE i18n_adapt(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,kind TEXT NOT NULL,field TEXT NOT NULL,
      value TEXT NOT NULL,source TEXT NOT NULL,state TEXT NOT NULL,
      metafield TEXT,started INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,key));
    INSERT INTO stores VALUES('a');
    INSERT INTO i18n_adapt VALUES('a','k','restock','subject','v','s','confirmed','m',1,1);`);
  adapt.migrateAdapt(db);
  adapt.migrateAdapt(db);
  assert.deepEqual(
    { ...db.prepare("select key,translatable from i18n_adapt").get() },
    { key: "k", translatable: null },
  );
});

// ------------------------------------------------- delay wording is published

test("delay wording is published with the restock wording, and a translation reaches a delay email in the buyer's language", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  publish(d, "en", "delay", delayDesign);
  const s = shopify();
  const now = Date.now();
  assert.deepEqual(adapt.kinds, ["restock", "delay"]);
  assert.deepEqual(await adapt.sync(d, shop, env, s.g, now), {
    ok: true,
    written: 4,
  });
  assert.deepEqual(
    s.writes
      .flat()
      .map((m) => m.key)
      .sort(),
    [
      "mail_delay_body",
      "mail_delay_subject",
      "mail_restock_body",
      "mail_restock_subject",
    ],
  );
  let view = adapt.status(d, shop, env);
  assert.deepEqual([...new Set(view.entries.map((e) => e.kind))].sort(), [
    "delay",
    "restock",
  ]);
  const context = {
    when: "2099-01-08",
    lines: [{ title: "Tee", count: 1, original: "2099-01-01" }],
    order: "#1001",
  };
  // No translation yet: a German buyer gets the merchant's English design.
  assert.match(
    applyMailDesign(d, shop, env, "delay", { ...context, locale: "de" }, {})
      .subject,
    /^Your order is late/,
  );
  d.run(
    "insert into mail_translations(shop,kind,locale,source,subject,body,fetched) values(?,'delay','de',?,'Verspätet',?,?)",
    shop,
    copyTag(delayDesign),
    "[delay]\n[date]\n[items]\n[cancellation]\nEntschuldigung",
    now,
  );
  view = adapt.status(d, shop, env);
  assert.deepEqual(view.translations, [{ kind: "delay", locale: "de" }]);
  const german = applyMailDesign(
    d,
    shop,
    env,
    "delay",
    { ...context, locale: "de" },
    {},
  );
  assert.match(german.subject, /^Verspätet/);
  assert.match(german.text, /Entschuldigung/);
  assert.match(german.text, new RegExp(t("de", "mail.delay")));
  // Without a buyer language, and for a language without a translation,
  // the merchant's own wording goes out.
  for (const locale of [undefined, "ja"])
    assert.match(
      applyMailDesign(
        d,
        shop,
        env,
        "delay",
        { ...context, ...(locale ? { locale } : {}) },
        {},
      ).subject,
      /^Your order is late/,
    );
  // With the flag off the delay design ignores any language.
  assert.match(
    applyMailDesign(
      d,
      shop,
      { ...env, FEATURE_I18N: "0" },
      "delay",
      { ...context, locale: "de" },
      {},
    ).subject,
    /^Your order is late/,
  );
});

test("a changed delay source invalidates its translation without disturbing the restock wording", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  publish(d, "en", "delay", delayDesign);
  const s = shopify(["en", "de"]);
  const now = Date.now();
  assert.equal((await adapt.sync(d, shop, env, s.g, now)).written, 4);
  const value = (text) => ({
    de: [{ key: "value", value: text, outdated: false }],
  });
  s.translations = {
    [s.id("mail_restock_subject")]: value("Wieder da"),
    [s.id("mail_delay_subject")]: value("Verspätet"),
  };
  assert.equal(await adapt.fetchTranslations(d, shop, env, s.g, now), "done");
  assert.deepEqual(s.lookups[0].ids, [
    s.id("mail_restock_subject"),
    s.id("mail_restock_body"),
    s.id("mail_delay_subject"),
    s.id("mail_delay_body"),
  ]);
  const cached = () =>
    d
      .all(
        "select kind,subject from mail_translations where shop=? order by kind",
        shop,
      )
      .map(({ kind, subject }) => [kind, subject]);
  assert.deepEqual(cached(), [
    ["delay", "Verspätet"],
    ["restock", "Wieder da"],
  ]);
  // An edit outside the app must not cause a background write or evict a valid sibling.
  s.metafields.set("mail_delay_body", "Changed elsewhere");
  assert.equal(
    await adapt.fetchTranslations(d, shop, env, s.g, now + 3700000),
    "idle",
  );
  assert.deepEqual(cached(), [["restock", "Wieder da"]]);
  assert.equal(s.writes.length, 1);
  assert.equal(s.lookups.length, 1);
});

// ------------------------------------------------------------------ panel

function panel(language = "en") {
  const dom = new JSDOM(
    "<!doctype html><body><div id='cards'></div>" +
      features[0].panel +
      "</body>",
    {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window.navigator, "language", {
          value: language,
        });
      },
    },
  );
  const { document } = dom.window;
  const text = (id) => document.getElementById("i18n-" + id).textContent;
  const view = (adaptView) => ({
    languages: 24,
    locales,
    reviewed: legacyLocales,
    machine: machineTranslated,
    owner: true,
    adapt: adaptView,
  });
  let current;
  let answer;
  const render = (adaptView) => {
    current = view(adaptView);
    dom.window.psFeatures.i18n(
      document.getElementById("cards"),
      current,
      {},
      async () => answer,
      async () => render(current.adapt),
    );
  };
  const press = async (result, next) => {
    answer = result;
    current = view(next);
    document.getElementById("i18n-sync").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { text, render, press };
}
const entries = (translatable) =>
  ["body", "subject"].map((field) => ({
    kind: "restock",
    field,
    state: "confirmed",
    translatable,
  }));
const adaptView = (translatable, translations = []) => ({
  templates: true,
  entries: entries(translatable),
  fetch: null,
  translations,
});

test("the panel never claims success for wording Shopify does not offer for translation", async () => {
  const wording = {
    en: [/does not offer it for translation/, /not offered for translation/],
    fr: [/ne le propose pas à la traduction/, /non proposé à la traduction/],
    es: [/no lo ofrece para traducir/, /no se ofrece para traducir/],
  };
  for (const [language, [message, state]] of Object.entries(wording)) {
    const p = panel(language);
    p.render({ templates: true, entries: [], fetch: null, translations: [] });
    await p.press({ ok: false, reason: "not_translatable" }, adaptView(false));
    assert.match(p.text("status"), message, language);
    assert.doesNotMatch(p.text("status"), /Sent\.|Envoyé\.|Enviado\./);
    // Said once, not twice.
    assert.equal(p.text("status").split(message.source).length, 2);
    assert.match(p.text("entries"), state, language);
    // Still said on a later visit, without a press.
    const later = panel(language);
    later.render(adaptView(false));
    assert.match(later.text("status"), message, language);
    assert.match(later.text("entries"), state, language);
  }
  // The success message is kept for the translatable case.
  const ok = panel("en");
  ok.render({ templates: true, entries: [], fetch: null, translations: [] });
  await ok.press({ ok: true, written: 2 }, adaptView(true));
  assert.match(ok.text("status"), /^Sent\. Open Translate & Adapt/);
  assert.match(
    ok.text("entries"),
    /^Restock email, body: in ShopifyRestock email, subject: in Shopify$/,
  );
  assert.doesNotMatch(ok.text("status"), /does not offer/);
});

test("the panel says in three languages which language delay emails use", () => {
  const wording = {
    en: /Delay emails use the language of the buyer’s order/,
    fr: /Les e-mails de retard utilisent la langue de la commande/,
    es: /Los correos de retraso usan el idioma del pedido/,
  };
  for (const [language, sentence] of Object.entries(wording)) {
    const p = panel(language);
    p.render(adaptView(true, [{ kind: "restock", locale: "de" }]));
    assert.match(p.text("adapt"), sentence, language);
    assert.doesNotMatch(
      p.text("status"),
      /Delay email|E-mail de retard|Correo de retraso/,
    );
  }
});

// ------------------------------------------- hardening: writes and reads

test("the intent row exists before the mutation is sent, and the flag-off worker never calls Shopify", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  s.intent = () => rows(d).map((r) => r.state);
  await adapt.sync(d, shop, env, s.g);
  assert.deepEqual(s.intents, [["pending", "pending"]]);

  // Flag off: the feature's worker step does not run, so it makes no
  // request at all, even with pending rows left by a flag-on period. Flag
  // on, the same rows are read (never written) on the pass.
  for (const flag of ["0", "1"]) {
    const other = fixture(flag);
    publish(other.d, "en");
    other.d.run(
      "insert into i18n_adapt(shop,key,kind,field,value,source,state,started,updated) values(?,?,'restock','subject','x','s','pending',?,?)",
      shop,
      "mail_restock_subject",
      Date.now(),
      Date.now(),
    );
    const runtime = featureRuntime(features, {
      env: other.env,
      d: other.d,
      builtInActions: [],
      serial: (name, fn) => fn(),
      accepted: () => true,
      permitted: () => true,
    });
    const seen = [];
    const fake = shopify();
    assert.equal(
      await runtime.tick(shop, async (query, variables) => {
        seen.push(query.match(/I18nAdapt\w+/)[0]);
        return fake.g(query, variables);
      }),
      true,
    );
    assert.deepEqual(seen, flag === "1" ? ["I18nAdaptRead"] : []);
    assert.equal(fake.writes.length, 0);
    assert.equal(
      other.d.one("select state from i18n_adapt where shop=?", shop).state,
      "pending",
    );
  }
});

test("a write that landed after it was given up on is recognised, not sent again", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  s.lose = "before";
  const started = Date.now();
  assert.equal(
    (await adapt.sync(d, shop, env, s.g, started)).reason,
    "awaiting_confirmation",
  );
  s.lose = null;
  await feature.tick({ d, shop, env, g: s.g, now: started + 400000 });
  assert.ok(rows(d).every((r) => r.state === "unconfirmed"));
  // The request was only slow: Shopify applied it in the end.
  for (const m of s.writes[0]) s.metafields.set(m.key, m.value);
  assert.deepEqual(await adapt.sync(d, shop, env, s.g, started + 500000), {
    ok: true,
    written: 0,
  });
  assert.equal(s.writes.length, 1);
  assert.ok(rows(d).every((r) => r.state === "confirmed" && r.metafield));
  // Only an exact match is adopted. A different stored value is rewritten
  // by the deliberate sync, once.
  d.run("update i18n_adapt set state='unconfirmed',metafield=null");
  s.metafields.set("mail_restock_subject", "Somebody else's text");
  assert.deepEqual(await adapt.sync(d, shop, env, s.g, started + 600000), {
    ok: true,
    written: 1,
  });
  assert.equal(s.writes.length, 2);
  assert.deepEqual(
    s.writes[1].map((m) => m.key),
    ["mail_restock_subject"],
  );
});

test("a stored value that differs only in line endings or outer whitespace confirms the write", async () => {
  const { d, env } = fixture("1");
  publish(d, "en", "restock", {
    ...design,
    body: "[stock]\n[variant]\n[withdrawal]\nThanks for waiting ",
  });
  const s = shopify();
  // The documentation does not say whether Shopify normalises text values.
  s.store = (value) => value.trim().replaceAll("\n", "\r\n");
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 2,
  });
  assert.ok(rows(d).every((r) => r.state === "confirmed"));
  assert.deepEqual(await adapt.sync(d, shop, env, s.g), {
    ok: true,
    written: 0,
  });
  assert.equal(s.writes.length, 1);
  // Any other difference does not.
  const other = fixture("1");
  publish(other.d, "en");
  const t2 = shopify();
  t2.store = (value) => value.toUpperCase();
  assert.equal(
    (await adapt.sync(other.d, shop, other.env, t2.g)).reason,
    "awaiting_confirmation",
  );
  assert.ok(rows(other.d).every((r) => r.state === "pending"));
  assert.equal(t2.writes.length, 1);
  assert.equal(
    (await adapt.sync(other.d, shop, other.env, t2.g)).reason,
    "awaiting_confirmation",
  );
  assert.equal(t2.writes.length, 1);
});

test("a market-specific adaptation or a malformed entry is never used as the language's translation", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  const s = shopify();
  const now = Date.now();
  await adapt.sync(d, shop, env, s.g, now);
  const subject = s.id("mail_restock_subject"),
    body = s.id("mail_restock_body");
  s.translations = {
    [subject]: {
      // Only a market adaptation exists for German.
      de: [
        {
          key: "value",
          value: "Nur für Österreich",
          outdated: false,
          market: { id: "gid://shopify/Market/2" },
        },
      ],
      // French has both: the all-markets entry is the one that counts.
      fr: [
        {
          key: "value",
          value: "Pour la Belgique",
          outdated: false,
          market: { id: "gid://shopify/Market/3" },
        },
        { key: "value", value: "De retour", outdated: false, market: null },
      ],
      // Wrong key, missing outdated flag, non-string value, null entry.
      ja: [
        null,
        { key: "title", value: "件名", outdated: false, market: null },
        { key: "value", value: "件名", market: null },
        { key: "value", value: 5, outdated: false, market: null },
      ],
    },
    [body]: {},
  };
  assert.equal(await adapt.fetchTranslations(d, shop, env, s.g, now), "done");
  assert.deepEqual(
    d
      .all("select locale,subject,body from mail_translations order by locale")
      .map((r) => ({ ...r })),
    [{ locale: "fr", subject: "De retour", body: design.body }],
  );
});

test("a Shopify answer of an unexpected shape never becomes a write or a success", async () => {
  const { d, env } = fixture("1");
  publish(d, "en");
  for (const shopAnswer of [
    null,
    {},
    { shop: null },
    { shop: { id: 5, metafields: { nodes: [] } } },
    { shop: { id: "gid://shopify/Product/1", metafields: { nodes: [] } } },
  ]) {
    let writes = 0;
    const g = async (query) => {
      if (query.includes("I18nAdaptWrite")) writes++;
      return shopAnswer;
    };
    const result = await adapt.sync(d, shop, env, g);
    assert.equal(result.ok, false);
    assert.equal(writes, 0);
    assert.equal(d.one("select count(*) n from i18n_adapt").n, 0);
  }
  // A mutation answer without userErrors is an unknown outcome: pending,
  // and not sent again by the next press.
  const s = shopify();
  let sent = 0;
  const g = async (query, variables) => {
    if (!query.includes("I18nAdaptWrite")) return s.g(query, variables);
    sent++;
    return { metafieldsSet: null };
  };
  assert.equal(
    (await adapt.sync(d, shop, env, g)).reason,
    "awaiting_confirmation",
  );
  assert.equal(
    (await adapt.sync(d, shop, env, g)).reason,
    "awaiting_confirmation",
  );
  assert.equal(sent, 1);
  assert.ok(rows(d).every((r) => r.state === "pending"));
});
