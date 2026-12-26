import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import feature, {
  alertPlan,
  alertRulesApplied,
  importQuery,
  importRegionsQuery,
  marketDecision,
} from "./index.js";
import { readGuard, syncGuard, wantedDoc, writeGuard } from "./guard.js";
import {
  guardBlocks,
  guardBytes,
  guardDoc,
  guardSize,
  packPlans,
  marketFor,
  marketLink,
  notes,
  shipDate,
} from "./rules.js";
import {
  cartValidationsGenerateRun,
  blocks,
} from "../../extensions/prestockit-market-guard/src/cart_validations_generate_run.js";

const panelSource = readFileSync(
  new URL("./panel.html", import.meta.url),
  "utf8",
);
const shop = "demo.myshopify.com";
const inbox = "qa@example.test";
const eta = "2099-03-01";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "markets",
);

// Nothing here reaches the network. Shopify Admin calls go to `shopify`.
function fixture(t, { flag = "1", shopify, extra = {} } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "PreStockIt <alerts@example.test>",
    QA_INBOX: inbox,
    FEATURE_MARKETS: flag,
    ...extra,
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: token === "owner" ? "1" : "2",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user:
              sessionToken === "owner"
                ? {
                    id: "1",
                    email: "owner@example.test",
                    account_owner: true,
                    email_verified: true,
                  }
                : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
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
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(init.body);
    calls.push(query);
    // What the built-in "load" action reads.
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      });
    if (!shopify) throw Error("Unexpected Shopify request");
    const answer = await shopify(query, variables);
    return answer instanceof Response
      ? answer
      : Response.json({ data: answer });
  };
  const { app, d, work } = build(env, () => api, { features });
  const now = Date.now();
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  // Variant 42: a live preorder with selling plan 123. Variant 50: sold out,
  // restock alerts only.
  d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
     values(?,'42','Shirt','https://example.test/products/shirt',0,'CONTINUE',1,1,'gid://shopify/Product/77',1,'123',?,'g')`,
    shop,
    eta,
  );
  d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'42','product','g')",
    shop,
  );
  d.run("insert into protections values(?,'42')", shop);
  d.run(
    `insert into items(shop,id,title,url,stock,policy,variant_count,product_gid)
     values(?,'50','Mug','https://example.test/products/mug',0,'DENY',1,'gid://shopify/Product/78')`,
    shop,
  );
  const admin = (body, token = "owner") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const proxy = (path, body, signature = "good") =>
    request(app)
      .post("/proxy/" + path + "?shop=" + shop + "&signature=" + signature)
      .send(body);
  const market = (patch = {}) => ({
    action: "marketsSave",
    name: "Canada",
    countries: ["CA"],
    preorder: true,
    delayDays: 0,
    signup: true,
    alerts: true,
    language: null,
    notes: { en: "", fr: "", es: "" },
    ...patch,
  });
  return { app, d, work, admin, proxy, market, env, calls };
}

test("market rules resolve one market per country and only move a ship date later", () => {
  const markets = [
    { key: "eu", countries: '["DE","FR"]', delay_days: 10 },
    { key: "na", countries: '["CA","US"]', delay_days: 0 },
  ];
  assert.equal(marketFor(markets, "fr").key, "eu");
  assert.equal(marketFor(markets, "US").key, "na");
  assert.equal(marketFor(markets, "JP"), null);
  assert.equal(marketFor(markets, "../x"), null);
  assert.equal(shipDate("2099-03-01", markets[0]), "2099-03-11");
  assert.equal(shipDate("2099-03-01", markets[1]), "2099-03-01");
  assert.equal(
    shipDate("2099-03-01", markets[0], { eta: "2099-04-02" }),
    "2099-04-02",
  );
  // An earlier date than the selling plan promises is ignored.
  assert.equal(
    shipDate("2099-03-01", markets[1], { eta: "2099-02-01" }),
    "2099-03-01",
  );
  assert.equal(shipDate("2099-03-01", null), "2099-03-01");
  assert.deepEqual(
    notes({
      language: "fr",
      note_en: "Hello",
      note_fr: "Bonjour",
      note_es: "",
    }),
    { en: "Bonjour", fr: "Bonjour", es: "Bonjour" },
  );
  assert.deepEqual(notes({ language: null, note_en: "Hello", note_fr: "" }), {
    en: "Hello",
    fr: "Hello",
    es: "Hello",
  });
  assert.equal(notes({ language: null }), null);
  assert.equal(
    marketLink(
      "https://example.test/products/shirt",
      "42",
      { url: "https://example.test/en-ca/" },
      "CA",
    ),
    "https://example.test/en-ca/products/shirt?variant=42",
  );
  assert.equal(
    marketLink("https://example.test/products/shirt", "42", null, "CA"),
    "https://example.test/products/shirt?variant=42&country=CA",
  );
  // The market's currency is part of the link, with or without a market
  // storefront address.
  assert.equal(
    marketLink(
      "https://example.test/products/shirt",
      "42",
      { url: "https://example.ca", currency: "CAD" },
      "CA",
    ),
    "https://example.ca/products/shirt?variant=42&currency=CAD",
  );
  assert.equal(
    marketLink(
      "https://example.test/products/shirt",
      "42",
      { url: null, currency: "CAD" },
      "CA",
    ),
    "https://example.test/products/shirt?variant=42&currency=CAD&country=CA",
  );
  assert.equal(
    marketLink("https://example.test/p", "1", { currency: "cad!" }, null),
    "https://example.test/p?variant=1",
  );
  assert.equal(marketLink("http://example.test/p", "1", null, "CA"), null);
});

test("the checkout document and the checkout function agree on who is blocked", () => {
  const markets = [
    { key: "ca", countries: '["CA"]', preorder: 0 },
    { key: "eu", countries: '["DE","FR"]', preorder: 1 },
  ];
  const rows = [
    { id: "42", plan: "123" },
    { id: "43", plan: "124" },
    { id: "44", plan: null },
  ];
  const offers = [{ market: "eu", id: "43", preorder: 0, eta: null }];
  const on = { guard: 1, unknown_preorder: 1 };
  const doc = guardDoc(on, markets, offers, rows);
  // One group per set of closed countries. 123 is "3f" in base 36.
  assert.deepEqual(doc, {
    v: 2,
    deny: [
      { c: "CA", p: "3f" },
      { c: "CADEFR", p: "3g" },
    ],
    allow: [],
  });
  for (const check of [guardBlocks, blocks]) {
    assert.equal(check(doc, "gid://shopify/SellingPlan/123", ["CA"]), true);
    assert.equal(check(doc, "gid://shopify/SellingPlan/123", ["FR"]), false);
    // Browsing from France, shipping to Canada.
    assert.equal(check(doc, "123", ["FR", "CA"]), true);
    assert.equal(check(doc, "124", ["DE"]), true);
    assert.equal(check(doc, "124", ["JP"]), false);
    // Another app's subscription plan is never touched.
    assert.equal(check(doc, "999", ["CA"]), false);
    assert.equal(check(null, "123", ["CA"]), false);
    assert.equal(check({ v: 2 }, "123", ["CA"]), false);
    // The first document format is no longer read: it blocks nothing.
    assert.equal(
      check({ v: 1, sets: [["CA"]], plans: { 123: 0 } }, "123", ["CA"]),
      false,
    );
    for (const broken of [
      { v: 2, deny: "CA" },
      { v: 2, deny: [null, { c: 5, p: 7 }, { c: "CA" }, { p: "3f" }] },
      { v: 2, deny: [{ c: "CA", p: "zz,!" }] },
    ])
      assert.equal(check(broken, "123", ["CA"]), false);
  }
  // Guard off: an empty document that lifts every block.
  assert.deepEqual(guardDoc({ guard: 0 }, markets, offers, rows), {
    v: 2,
    deny: [],
    allow: [],
  });
  // Countries in no market refused: only explicitly open markets may buy.
  const strict = guardDoc(
    { guard: 1, unknown_preorder: 0 },
    markets,
    [],
    rows.slice(0, 1),
  );
  // Only the allowed countries are listed: the closed market needs no
  // second entry, so each plan is stored once.
  assert.deepEqual(strict, {
    v: 2,
    deny: [],
    allow: [{ c: "DEFR", p: "3f" }],
  });
  for (const check of [guardBlocks, blocks]) {
    assert.equal(check(strict, "123", ["JP"]), true);
    assert.equal(check(strict, "123", ["CA"]), true);
    assert.equal(check(strict, "123", ["DE"]), false);
    assert.equal(check(strict, "123", ["DE", "JP"]), true);
  }

  const input = (country, delivery, language = "EN") => ({
    localization: {
      country: { isoCode: country },
      language: { isoCode: language },
    },
    shop: { metafield: { jsonValue: doc } },
    cart: {
      lines: [
        {
          sellingPlanAllocation: {
            sellingPlan: { id: "gid://shopify/SellingPlan/123" },
          },
        },
        { sellingPlanAllocation: null },
      ],
      deliveryGroups: delivery.map((countryCode) => ({
        deliveryAddress: { countryCode },
      })),
    },
  });
  assert.deepEqual(cartValidationsGenerateRun(input("FR", [])), {
    operations: [],
  });
  const refused = cartValidationsGenerateRun(input("FR", ["CA"], "FR_CA"));
  assert.equal(refused.operations[0].validationAdd.errors.length, 1);
  assert.equal(refused.operations[0].validationAdd.errors[0].target, "$.cart");
  assert.match(
    refused.operations[0].validationAdd.errors[0].message,
    /précommande/,
  );
  assert.match(
    cartValidationsGenerateRun(input("CA", [], "ES")).operations[0]
      .validationAdd.errors[0].message,
    /preventa/,
  );
  // A missing or malformed rules document never blocks a checkout.
  assert.deepEqual(
    cartValidationsGenerateRun({
      ...input("CA", []),
      shop: { metafield: null },
    }),
    { operations: [] },
  );
});

test("merchants save markets from the session only, with roles and validation", async (t) => {
  const { admin, market, d } = fixture(t);
  await request(fixture(t).app)
    .post("/admin")
    .send(market())
    .expect((r) => assert.ok(r.status === 401 || r.status === 400));
  await admin(market(), "forged").expect(401);
  await admin(market(), "viewer").expect(403, { error: "staff_access" });
  assert.equal(d.one("select count(*) n from markets_markets").n, 0);

  const saved = await admin(market(), "staff").expect(200);
  assert.deepEqual(saved.body, { ok: true, key: "canada" });
  // A shop named in the body is refused by the strict schema, never used.
  await admin(market({ shop: "other.myshopify.com" })).expect(400);
  await admin(market({ countries: ["ca"] })).expect(400);
  await admin(market({ url: "http://example.test" })).expect(400);
  await admin(market({ url: "https://user:pw@example.test" })).expect(400);
  await admin(market({ delayDays: 400 })).expect(400);
  await admin(
    market({ notes: { en: "x".repeat(161), fr: "", es: "" } }),
  ).expect(400);
  // One country, one market. An ordinary refusal is a 200 with a reason.
  const clash = await admin(market({ name: "North America" })).expect(200);
  assert.deepEqual(clash.body, {
    ok: false,
    reason: "country_taken",
    country: "CA",
  });
  // Saving the same market again is an update, not a second market.
  await admin(
    market({ key: "canada", preorder: false, delayDays: 7, language: "fr" }),
  ).expect(200, { ok: true, key: "canada" });
  assert.equal(d.one("select count(*) n from markets_markets").n, 1);
  await admin(market({ key: "nowhere" })).expect(200, {
    ok: false,
    reason: "missing",
  });

  await admin({
    action: "marketsSettings",
    guard: true,
    unknown: { preorder: true, signup: false, alerts: true },
  }).expect(200, { ok: true });
  // Publishing again is the owner's call.
  await admin({ action: "marketsGuardPublish" }, "staff").expect(403);
  await admin({ action: "marketsGuardPublish" }).expect(200, {
    ok: true,
    queued: false,
  });

  await admin({
    action: "marketsOffer",
    market: "canada",
    id: "42",
    preorder: true,
    eta: "2099-02-01",
  }).expect(200, { ok: false, reason: "date_not_later" });
  await admin({
    action: "marketsOffer",
    market: "canada",
    id: "999",
    preorder: true,
    eta: null,
  }).expect(200, { ok: false, reason: "unknown_variant" });
  await admin({
    action: "marketsOffer",
    market: "canada",
    id: "42",
    preorder: true,
    eta: "2099-04-01",
  }).expect(200, { ok: true });

  // What the dashboard's "load" hands the panel.
  const view = feature.load({
    d,
    shop,
    staff: { canEdit: true, owner: { id: "1", email: "owner@example.test" } },
  });
  assert.equal(view.owner, true);
  assert.equal(
    feature.load({ d, shop, staff: { canEdit: true } }).owner,
    false,
  );
  assert.doesNotMatch(JSON.stringify(view), /owner@example/);
  assert.equal(view.markets.length, 1);
  assert.deepEqual(view.markets[0].countries, ["CA"]);
  assert.equal(view.markets[0].preorder, false);
  assert.equal(view.settings.guard, true);
  assert.equal(view.preorderValidationSupported, false);
  assert.equal(view.settings.unknown.signup, false);
  assert.deepEqual(view.offers, [
    {
      market: "canada",
      id: "42",
      title: "Shirt",
      preorder: true,
      eta: "2099-04-01",
    },
  ]);
  assert.equal(view.guard.state, "off");

  // Deleting a market removes its exceptions with it.
  await admin({ action: "marketsDelete", key: "canada" }).expect(200);
  assert.equal(d.one("select count(*) n from markets_offers").n, 0);
});

test("the feature is inert with its flag off", async (t) => {
  const { admin, proxy, market } = fixture(t, { flag: "0" });
  await admin(market()).expect(400);
  await proxy("f/markets/c/CA/status", { version: 2, id: "42" }).expect(404);
  // The built-in route is untouched.
  const plain = await proxy("status", { version: 2, id: "42" }).expect(200);
  assert.equal(plain.body.mode, "preorder");
  assert.equal(plain.body.market, undefined);
});

test("the storefront passes a country and the server decides the offer", async (t) => {
  const { admin, proxy, market } = fixture(t);
  await admin(
    market({
      preorder: false,
      notes: { en: "Not shipping to Canada yet.", fr: "", es: "" },
    }),
  ).expect(200);
  await admin(
    market({
      name: "Europe",
      countries: ["DE", "FR"],
      delayDays: 10,
      language: "fr",
      notes: { en: "", fr: "Livraison depuis Lyon.", es: "" },
    }),
  ).expect(200);

  // Unsigned requests never reach the feature.
  await proxy("f/markets/c/CA/status", { version: 2, id: "42" }, "bad").expect(
    401,
  );
  // Unknown routes below the market path are not forwarded anywhere.
  await proxy("f/markets/c/CA/admin", {}).expect(404);

  const closed = await proxy("f/markets/c/CA/status", {
    version: 2,
    id: "42",
  }).expect(200);
  assert.equal(closed.body.mode, "blocked");
  assert.equal(closed.body.plan, undefined);
  assert.equal(closed.body.eta, undefined);
  assert.deepEqual(closed.body.market, {
    key: "canada",
    closed: ["preorder"],
    notes: {
      en: "Not shipping to Canada yet.",
      fr: "Not shipping to Canada yet.",
      es: "Not shipping to Canada yet.",
    },
  });

  const europe = await proxy("f/markets/c/fr/status", {
    version: 2,
    id: "42",
  }).expect(200);
  assert.equal(europe.body.mode, "preorder");
  assert.equal(europe.body.plan, "123");
  assert.equal(europe.body.eta, "2099-03-11");
  assert.equal(europe.body.market.notes.en, "Livraison depuis Lyon.");
  assert.deepEqual(europe.body.market.closed, []);

  // A country in no market follows the shop default (open) with no note.
  const other = await proxy("f/markets/c/JP/status", {
    version: 2,
    id: "42",
  }).expect(200);
  assert.equal(other.body.eta, eta);
  assert.deepEqual(other.body.market, { key: null, closed: [] });
  // A malformed country is treated as no market, never as an error path.
  const odd = await proxy("f/markets/c/zzz/status", {
    version: 2,
    id: "42",
  }).expect(200);
  assert.equal(odd.body.market.key, null);
  // The built-in validation still applies behind the market path.
  await proxy("f/markets/c/CA/status", { version: 2, id: "x" }).expect(400);

  // One variant reopened inside a closed market, with its own date.
  await admin({
    action: "marketsOffer",
    market: "canada",
    id: "42",
    preorder: true,
    eta: "2099-05-05",
  }).expect(200);
  const reopened = await proxy("f/markets/c/CA/status", {
    version: 2,
    id: "42",
  }).expect(200);
  assert.equal(reopened.body.mode, "preorder");
  assert.equal(reopened.body.eta, "2099-05-05");
  await admin({
    action: "marketsOffer",
    market: "canada",
    id: "42",
    preorder: null,
    eta: null,
  }).expect(200);

  // Cart review and badges take the same decision.
  const cart = (country) =>
    proxy("f/markets/c/" + country + "/cart", {
      version: 2,
      variants: ["42", "50"],
    }).expect(200);
  assert.deepEqual((await cart("CA")).body.variants, [
    { id: "42", mode: "blocked" },
    { id: "50", mode: "alert" },
  ]);
  assert.deepEqual((await cart("DE")).body.variants[0], {
    id: "42",
    mode: "preorder",
    plan: "123",
    eta: "2099-03-11",
  });
  const badges = (country) =>
    proxy("f/markets/c/" + country + "/badges", {
      version: 2,
      products: ["77"],
    }).expect(200);
  assert.deepEqual((await badges("CA")).body.badges, []);
  assert.equal((await badges("DE")).body.badges.length, 1);
});

test("signup follows the market: availability, language and a market record", async (t) => {
  const { admin, proxy, market, d } = fixture(t, {
    extra: { MAIL_TEMPLATES: "1" },
  });
  await admin(market({ signup: false })).expect(200);
  await admin(
    market({ name: "France", countries: ["FR"], language: "fr" }),
  ).expect(200);

  const status = await proxy("f/markets/c/CA/status", {
    version: 2,
    id: "50",
  }).expect(200);
  assert.equal(status.body.mail, false);
  assert.equal(status.body.mode, "native");
  assert.deepEqual(status.body.market.closed, ["signup"]);
  await proxy("f/markets/c/CA/subscribe", {
    version: 2,
    id: "50",
    email: inbox,
  }).expect(409);
  assert.equal(d.one("select count(*) n from alerts").n, 0);

  const open = await proxy("f/markets/c/FR/status", {
    version: 2,
    id: "50",
  }).expect(200);
  assert.equal(open.body.mail, true);
  assert.equal(open.body.mode, "alert");
  const accepted = await proxy("f/markets/c/FR/subscribe", {
    version: 2,
    id: "50",
    email: inbox,
    locale: "en",
  }).expect(202);
  assert.equal(accepted.body.accepted, true);
  const alert = d.one("select code,email from alerts where shop=?", shop);
  assert.ok(alert);
  // The market's language wins over the language the browser sent.
  assert.equal(
    d.one("select locale from mail_languages where code=?", alert.code).locale,
    "fr",
  );
  // The record holds the alert code, market and country. No address.
  assert.deepEqual(
    d.all("select * from markets_signups").map((row) => ({ ...row })),
    [
      {
        shop,
        code: alert.code,
        market: "france",
        country: "FR",
        created: d.one("select created from markets_signups").created,
      },
    ],
  );
  // A repeated signup changes nothing and records nothing new.
  await proxy("f/markets/c/FR/subscribe", {
    version: 2,
    id: "50",
    email: inbox,
  }).expect(202);
  assert.equal(d.one("select count(*) n from markets_signups").n, 1);
  // The built-in route keeps its own refusals (outside production only the
  // QA inbox may sign up), and a refused signup leaves no record.
  await proxy("f/markets/c/FR/subscribe", {
    version: 2,
    id: "50",
    email: "someone@example.test",
  }).expect(403);
  assert.equal(d.one("select count(*) n from markets_signups").n, 1);
  await proxy(
    "f/markets/c/FR/subscribe",
    { id: "50", email: inbox },
    "bad",
  ).expect(401);

  // Alert rule for that buyer: market link and currency, and the switch.
  await admin(
    market({
      key: "france",
      name: "France",
      countries: ["FR"],
      language: "fr",
      currency: "EUR",
      url: "https://example.test/fr",
    }),
  ).expect(200);
  assert.deepEqual(alertPlan(d, shop, alert.code), {
    send: true,
    market: "france",
    currency: "EUR",
    language: "fr",
    url: "https://example.test/fr/products/mug?variant=50&currency=EUR",
  });
  await admin(
    market({ key: "france", name: "France", countries: ["FR"], alerts: false }),
  ).expect(200);
  assert.equal(alertPlan(d, shop, alert.code).send, false);
  // A signup with no market record follows the default and the shop link.
  d.run("delete from markets_signups");
  assert.deepEqual(alertPlan(d, shop, alert.code), {
    send: true,
    market: null,
    currency: null,
    language: null,
    url: "https://example.test/products/mug?variant=50",
  });
  assert.equal(marketDecision(d, shop, "CA", "50").rule.signup, false);
});

test("market records are erased with the buyer, expired with the alert and purged with the shop", async (t) => {
  const { market, d, work } = fixture(t, { flag: "0" });
  const on = fixture(t);
  await on.admin(market()).expect(200);
  await on
    .proxy("f/markets/c/CA/subscribe", { version: 2, id: "50", email: inbox })
    .expect(202);
  assert.equal(on.d.one("select count(*) n from markets_signups").n, 1);
  // customers/redact: the built-in erasure removes the alert, the hook the
  // market record. It is idempotent.
  for (let pass = 0; pass < 2; pass++)
    await request(on.app)
      .post("/hooks")
      .set("x-fixture", "signed")
      .set("x-shopify-topic", "customers/redact")
      .set("x-shopify-shop-domain", shop)
      .set("x-shopify-webhook-id", "redact-" + pass)
      .set("x-shopify-event-id", "event-" + pass)
      .set("content-type", "application/json")
      .send({
        shop_domain: shop,
        customer: { id: 1, email: inbox },
        orders_to_redact: [],
      })
      .expect(200);
  assert.equal(on.d.one("select count(*) n from alerts").n, 0);
  assert.equal(on.d.one("select count(*) n from markets_signups").n, 0);

  // Retention runs with the flag off: orphaned and old records go.
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created) values(?,'50','r','e','keep',?)",
    shop,
    Date.now(),
  );
  const insert = (code, created) =>
    d.run(
      "insert into markets_signups(shop,code,market,country,created) values(?,?,?,?,?)",
      shop,
      code,
      "canada",
      "CA",
      created,
    );
  insert("keep", Date.now());
  insert("orphan", Date.now());
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created) values(?,'42','r','e','old',?)",
    shop,
    Date.now(),
  );
  insert("old", Date.now() - 401 * 86400000);
  const ctx = { d, shop, now: Date.now() };
  assert.equal(feature.expire(ctx), false);
  assert.deepEqual(
    d.all("select code from markets_signups").map((row) => row.code),
    ["keep"],
  );
  assert.equal(feature.expire(ctx), false);
  // The worker reaches the hook with the flag off.
  insert("orphan-2", Date.now());
  await work();
  assert.deepEqual(
    d.all("select code from markets_signups").map((row) => row.code),
    ["keep"],
  );

  // Uninstall: the stores row cascades and the hook leaves nothing behind.
  d.run(
    "insert into markets_markets(shop,key,name) values(?,'canada','Canada')",
    shop,
  );
  d.run("delete from stores where shop=?", shop);
  feature.erase.shop(ctx);
  for (const table of [
    "markets_signups",
    "markets_markets",
    "markets_offers",
    "markets_settings",
    "markets_guard",
  ])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
});

// Requested cost as Shopify sizes it before a query runs: an object costs
// 1, a connection 2 plus `first` times its selection, a scalar nothing.
// pageInfo is counted inside the multiplied selection, so this estimate is
// never below Shopify's.
function requestedCost(query) {
  const tokens = query.match(/\.\.\.\s*on\s+\w+|\w+|\([^)]*\)|[{}]/g);
  let at = tokens.indexOf("{");
  const selection = () => {
    let total = 0;
    at++;
    while (tokens[at] !== "}") {
      const name = tokens[at++];
      const args = tokens[at]?.startsWith("(") ? tokens[at++] : "";
      if (tokens[at] !== "{") continue;
      const inner = selection();
      const first = /\bfirst:(\d+)/.exec(args);
      total += name.startsWith("...")
        ? inner
        : first
          ? 2 + Number(first[1]) * inner
          : 1 + inner;
    }
    at++;
    return total;
  };
  return selection();
}

test("Shopify Markets import pages its reads under the single-query cost limit", async (t) => {
  // The estimator itself: the first version of this import asked for
  // everything at once and could never run on a real shop.
  assert.ok(
    requestedCost(
      `query MarketsImport{markets(first:50){nodes{id handle name status currencySettings{baseCurrency{currencyCode}} conditions{regionsCondition{regions(first:250){nodes{... on MarketRegionCountry{code}}}}} webPresences(first:1){nodes{rootUrls{locale url}}}}}}`,
    ) > 12000,
  );
  assert.equal(requestedCost("query A{shop{id name}}"), 1);
  assert.equal(requestedCost("query A{items(first:10){nodes{id}}}"), 12);
  for (const query of [importQuery, importRegionsQuery, readGuard])
    assert.ok(requestedCost(query) <= 1000, query.slice(0, 40));

  const marketNode = (id, handle, name, extra = {}) => ({
    id: "gid://shopify/Market/" + id,
    handle,
    name,
    status: "ACTIVE",
    ...extra,
  });
  const pages = {
    start: {
      pageInfo: { hasNextPage: true, endCursor: "m2" },
      nodes: [
        marketNode(1, "north-america", "North America", {
          currencySettings: { baseCurrency: { currencyCode: "CAD" } },
          webPresences: {
            nodes: [
              { rootUrls: [{ locale: "en", url: "https://example.ca/" }] },
            ],
          },
        }),
        marketNode(2, "b2b", "Wholesale"),
      ],
    },
    m2: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [marketNode(3, "japan", "Japan")],
    },
  };
  const regions = {
    "gid://shopify/Market/1": {
      start: {
        pageInfo: { hasNextPage: true, endCursor: "r2" },
        nodes: [{ code: "CA" }, {}],
      },
      r2: { pageInfo: { hasNextPage: false }, nodes: [{ code: "US" }] },
    },
    // A market with no region condition (for example B2B).
    "gid://shopify/Market/2": null,
    "gid://shopify/Market/3": {
      start: { pageInfo: { hasNextPage: false }, nodes: [{ code: "JP" }] },
    },
  };
  let fail = "scope";
  const sent = [];
  const { admin, d, calls } = fixture(t, {
    shopify: (query, variables) => {
      sent.push([query, variables]);
      // Every request the import makes must be one Shopify would run.
      assert.ok(requestedCost(query) <= 1000);
      if (fail === "scope")
        return Response.json({
          errors: [
            { message: "Access denied", extensions: { code: "ACCESS_DENIED" } },
          ],
        });
      if (fail === "other")
        return Response.json({ errors: [{ message: "Internal error" }] });
      if (query === importQuery)
        return { markets: pages[variables.after ?? "start"] };
      assert.equal(query, importRegionsQuery);
      if (fail === "regions" && variables.id.endsWith("/3"))
        return Response.json({ errors: [{ message: "Internal error" }] });
      const market = regions[variables.id];
      return {
        market: {
          conditions: {
            regionsCondition: market && {
              regions: market[variables.after ?? "start"],
            },
          },
        },
      };
    },
  });
  await admin({ action: "marketsImport" }, "viewer").expect(403);
  // A missing permission and any other failure are told apart.
  await admin({ action: "marketsImport" }).expect(200, {
    ok: false,
    reason: "scope",
  });
  fail = "other";
  await admin({ action: "marketsImport" }).expect(200, {
    ok: false,
    reason: "unavailable",
  });
  // A failure half way through stores nothing.
  fail = "regions";
  await admin({ action: "marketsImport" }).expect(200, {
    ok: false,
    reason: "unavailable",
  });
  assert.equal(d.one("select count(*) n from markets_markets").n, 0);

  fail = null;
  sent.length = 0;
  const first = await admin({ action: "marketsImport" }).expect(200);
  assert.deepEqual(first.body, { ok: true, imported: 2, skipped: 1 });
  // Both pages of markets, and both pages of the first market's regions.
  assert.deepEqual(
    sent.map(([query, variables]) => [
      query === importQuery ? "markets" : "regions",
      variables.id?.split("/").pop() ?? null,
      variables.after,
    ]),
    [
      ["markets", null, null],
      ["markets", null, "m2"],
      ["regions", "1", null],
      ["regions", "1", "r2"],
      ["regions", "2", null],
      ["regions", "3", null],
    ],
  );
  // The merchant's rules survive a second import of the same market.
  d.run("update markets_markets set preorder=0,delay_days=5");
  await admin({ action: "marketsImport" }).expect(200, {
    ok: true,
    imported: 2,
    skipped: 1,
  });
  const row = d.one("select * from markets_markets where key='north-america'");
  assert.equal(row.countries, '["CA","US"]');
  assert.equal(row.currency, "CAD");
  assert.equal(row.url, "https://example.ca/");
  assert.equal(row.preorder, 0);
  assert.equal(row.delay_days, 5);
  assert.equal(row.source, "shopify");
  assert.equal(
    d.one("select countries from markets_markets where key='japan'").countries,
    '["JP"]',
  );
  assert.ok(calls.every((query) => !/mutation/.test(query)));
});

test("the checkout document stays within what a checkout function can read", async (t) => {
  const market = [{ key: "ca", countries: '["CA"]', preorder: 0 }];
  // Plan IDs as a shop gets them: ascending, with gaps of any size.
  const rows = (count) => {
    let plan = 690000000000n;
    return Array.from({ length: count }, (_, n) => {
      plan += BigInt(1 + ((n * 7919) % 100000));
      return { id: String(n + 1), plan: String(plan) };
    });
  };
  const on = { guard: 1, unknown_preorder: 1 };
  // 600 plans passed 10,000 bytes in the first format, where Shopify
  // returned no metafield and the function blocked nothing.
  for (const settings of [on, { guard: 1, unknown_preorder: 0 }]) {
    const list = rows(600);
    const doc = guardDoc(settings, market, [], list);
    assert.ok(doc);
    assert.ok(guardSize(doc) <= guardBytes);
    assert.ok(guardBytes < 10000);
    for (const check of [guardBlocks, blocks]) {
      for (const row of [list[0], list[299], list[599]])
        assert.equal(check(doc, row.plan, ["CA"]), true);
      assert.equal(
        check(doc, list[299].plan, ["DE"]),
        settings.unknown_preorder === 0,
      );
      // A plan between two listed ones is not listed.
      assert.equal(
        check(doc, String(BigInt(list[0].plan) - 1n), ["CA"]),
        false,
      );
      assert.equal(check(doc, "1", ["CA"]), false);
    }
  }
  // Just under and just over the limit: the largest catalog that fits is
  // published whole, one more plan is refused rather than cut short.
  let fits = 0;
  for (let count = 600; count <= 20000; count += 50) {
    if (!guardDoc(on, market, [], rows(count))) break;
    fits = count;
  }
  assert.ok(fits >= 1500 && fits < 20000, String(fits));
  const edge = guardDoc(on, market, [], rows(fits));
  assert.ok(guardSize(edge) > guardBytes - 400);
  assert.equal(guardDoc(on, market, [], rows(fits + 50)), null);
  // Worst case, every plan with its own rule: still measured, never cut.
  const many = Array.from({ length: 200 }, (_, n) => ({
    key: "m" + n,
    countries: JSON.stringify([
      String.fromCharCode(65 + (n % 26)) +
        String.fromCharCode(65 + ((n / 26) | 0)),
    ]),
    preorder: 1,
  }));
  const scattered = rows(2000);
  const offers = scattered.map((row, n) => ({
    market: "m" + (n % 200),
    id: row.id,
    preorder: 0,
  }));
  const wide = guardDoc(on, many, offers, scattered);
  assert.ok(wide === null || guardSize(wide) <= guardBytes);
  assert.equal(packPlans(["124", "123", "123", "200"]), "3f,1,24");
  // IDs too long to compare exactly are never written.
  assert.deepEqual(
    guardDoc(on, market, [], [{ id: "1", plan: "1234567890123456" }]),
    { v: 2, deny: [], allow: [] },
  );

  // The worker: an oversize document is never sent, the last published
  // rules stay, and the panel state says so instead of "confirmed".
  const { admin, d } = fixture(t);
  let stored = null;
  const writes = [];
  const g = async (query, variables) => {
    if (query === readGuard)
      return {
        shop: {
          id: "gid://shopify/Shop/1",
          metafield: stored === null ? null : { value: stored },
        },
      };
    writes.push(variables.metafields[0].value);
    stored = variables.metafields[0].value;
    return { metafieldsSet: { metafields: [{ id: "1" }], userErrors: [] } };
  };
  const now = Date.now();
  const tick = () => feature.tick({ d, shop, now, g });
  const state = () => d.one("select state from markets_guard")?.state;
  await admin({
    action: "marketsSave",
    name: "Canada",
    countries: ["CA"],
    preorder: false,
    delayDays: 0,
    signup: true,
    alerts: true,
    language: null,
    notes: { en: "", fr: "", es: "" },
  }).expect(200);
  await admin({
    action: "marketsSettings",
    guard: true,
    unknown: { preorder: true, signup: true, alerts: true },
  }).expect(200);
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 1);
  const insert = (row) =>
    d.run(
      `insert into items(shop,id,title,url,stock,policy,variant_count,product_gid,plan,eta)
       values(?,?,'Bulk','https://example.test/products/bulk',0,'CONTINUE',1,'gid://shopify/Product/9',?,?)`,
      shop,
      "9" + row.id,
      row.plan,
      eta,
    );
  for (const row of rows(fits + 50)) insert(row);
  assert.equal(wantedDoc(d, shop, { guard: 1, unknown_preorder: 1 }), null);
  await tick();
  await tick();
  assert.equal(state(), "oversize");
  assert.equal(writes.length, 1);
  assert.equal(
    feature.load({ d, shop, staff: { canEdit: true, owner: true } }).guard
      .state,
    "oversize",
  );
  // Back under the limit: published again, and every value ever sent was
  // small enough for the function to read.
  d.run("delete from items where shop=? and title='Bulk' and id>'9500'", shop);
  assert.ok(wantedDoc(d, shop, { guard: 1, unknown_preorder: 1 }));
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 2);
  for (const value of writes)
    assert.ok(Buffer.byteLength(value) <= 10000, String(value.length));
});

test("checkout rules are published once, confirmed by reading and never resent blindly", async (t) => {
  const { admin, market, d } = fixture(t);
  let stored = null;
  let lose = false;
  let refuse = false;
  const writes = [];
  const g = async (query, variables) => {
    if (query === readGuard)
      return {
        shop: {
          id: "gid://shopify/Shop/1",
          metafield: stored === null ? null : { value: stored },
        },
      };
    assert.equal(query, writeGuard);
    writes.push(variables.metafields[0]);
    if (refuse)
      return { metafieldsSet: { userErrors: [{ message: "Invalid" }] } };
    if (lose) throw Error("Timeout");
    stored = variables.metafields[0].value;
    return { metafieldsSet: { metafields: [{ id: "1" }], userErrors: [] } };
  };
  let now = Date.now();
  const tick = () => feature.tick({ d, shop, now, g });
  const state = () => d.one("select state from markets_guard")?.state;

  // Guard off and never published: Shopify is not touched at all.
  await admin(market({ preorder: false })).expect(200);
  await tick();
  assert.equal(state(), undefined);
  assert.equal(writes.length, 0);

  const settings = (guard) =>
    admin({
      action: "marketsSettings",
      guard,
      unknown: { preorder: true, signup: true, alerts: true },
    }).expect(200);
  await settings(true);
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], {
    ownerId: "gid://shopify/Shop/1",
    namespace: "$app:markets",
    key: "guard",
    type: "json",
    value: JSON.stringify({ v: 2, deny: [{ c: "CA", p: "3f" }], allow: [] }),
  });
  // Unchanged rules: no further request of any kind for hours.
  await tick();
  await tick();
  assert.equal(writes.length, 1);

  // A lost response: the worker reads, does not resend, and parks the write.
  lose = true;
  await admin(
    market({ name: "Germany", countries: ["DE"], preorder: false }),
  ).expect(200);
  await assert.rejects(tick());
  assert.equal(state(), "sending");
  assert.equal(writes.length, 2);
  lose = false;
  await tick();
  assert.equal(state(), "sending");
  now += 301000;
  await tick();
  assert.equal(state(), "unconfirmed");
  await tick();
  assert.equal(writes.length, 2);
  // Staff cannot republish. The owner's deliberate request sends it once.
  await admin({ action: "marketsGuardPublish" }, "staff").expect(403);
  await admin({ action: "marketsGuardPublish" }).expect(200, {
    ok: true,
    queued: true,
  });
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 3);
  assert.deepEqual(JSON.parse(stored).deny, [{ c: "CADE", p: "3f" }]);

  // A lost response that did land is confirmed by the read alone.
  await admin(
    market({ name: "France", countries: ["FR"], preorder: false }),
  ).expect(200);
  const land = g;
  const flaky = async (query, variables) => {
    const result = await land(query, variables);
    if (query === writeGuard) throw Error("Timeout");
    return result;
  };
  await assert.rejects(feature.tick({ d, shop, now, g: flaky }));
  assert.equal(state(), "sending");
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 4);

  // A definite refusal is not retried until the rules change.
  refuse = true;
  await admin(
    market({ name: "Spain", countries: ["ES"], preorder: false }),
  ).expect(200);
  await tick();
  assert.equal(state(), "failed");
  await tick();
  assert.equal(writes.length, 5);
  refuse = false;
  await admin(
    market({ name: "Italy", countries: ["IT"], preorder: false }),
  ).expect(200);
  await tick();
  assert.equal(state(), "confirmed");
  assert.equal(writes.length, 6);

  // A metafield changed by someone else is noticed on the periodic check.
  stored = "{}";
  now += 7 * 3600000;
  await tick();
  assert.equal(state(), "unconfirmed");
  assert.equal(writes.length, 6);
  await admin({ action: "marketsGuardPublish" }).expect(200);
  await tick();
  assert.equal(state(), "confirmed");

  // Switching the guard off publishes an empty document that lifts it.
  await settings(false);
  await tick();
  assert.equal(state(), "confirmed");
  assert.deepEqual(JSON.parse(stored), { v: 2, deny: [], allow: [] });
  assert.equal(
    feature.load({ d, shop, staff: { canEdit: false, owner: false } }).guard
      .state,
    "confirmed",
  );
});

test("theme sources pass the country to the market path and ship three languages", () => {
  const read = (path) =>
    readFileSync(new URL("../../extensions/" + path, import.meta.url), "utf8");
  const suffix = `{% if block.settings.market_rules %}{% echo '/f/markets/c/' | append: localization.country.iso_code | escape %}{% endif %}`;
  const schemaOf = (source) =>
    JSON.parse(source.split("{% schema %}")[1].split("{% endschema %}")[0]);
  // Every block that calls the app carries the same setting and the same
  // suffix, so the product page, the collection and featured badges, the
  // quick cards, the cart review, the waitlist and the text alert block all
  // reach the server through one market path and get one answer. The suffix
  // is written with tags only, so the proxy attribute is unchanged for
  // every renderer when the setting is off.
  const marketPath = "/apps/stock-options/f/markets/c/CA";
  const proxyChecks = (script) =>
    [
      ...script.matchAll(
        /\/(\^\\\/\(apps\|a\|tools\|community\)[^\s]*?\$)\/(i?)\.test\(/g,
      ),
    ].map((match) => new RegExp(match[1], match[2]));
  const marketBlocks = [
    "preorder",
    "cart-review",
    "collection-badge",
    "featured-badge",
    "quick-cards",
    "quick-featured",
    "sms-signup",
    "waitlist",
  ];
  for (const name of marketBlocks) {
    const source = read("preorder/blocks/" + name + ".liquid");
    assert.ok(
      source.includes(
        `data-proxy="{{ block.settings.proxy | escape }}${suffix}"`,
      ),
      name,
    );
    const schema = schemaOf(source);
    const setting = schema.settings.find((s) => s.id === "market_rules");
    assert.equal(setting.type, "checkbox", name);
    assert.equal(setting.default, false, name);
    assert.equal(setting.label, "t:markets.rules.label", name);
    assert.equal(setting.info, "t:markets.rules.info", name);
    // A block may only send the market path to a script that accepts it:
    // each script that validates its proxy path must accept this one, and
    // still accept the plain path and refuse anything else.
    if (!schema.javascript) continue;
    const checks = proxyChecks(read("preorder/assets/" + schema.javascript));
    if (name !== "preorder") assert.equal(checks.length, 1, name);
    for (const check of checks) {
      assert.equal(check.test(marketPath), true, name);
      assert.equal(check.test("/apps/stock-options"), true, name);
      for (const bad of [
        "/apps/stock-options/f/markets/c/CAN",
        "/apps/stock-options/f/markets/c/CA/x",
        "/apps/stock-options/f/other/c/CA",
        "https://example.test/apps/stock-options/f/markets/c/CA",
        "/apps/stock-options/f/markets/c/",
      ])
        assert.equal(check.test(bad), false, name + " " + bad);
    }
  }
  // No other block names the app proxy, so none can bypass the market path.
  for (const file of readdirSync(
    new URL("../../extensions/preorder/blocks/", import.meta.url),
  )) {
    const name = file.replace(/\.liquid$/, "");
    if (marketBlocks.includes(name)) continue;
    assert.doesNotMatch(
      read("preorder/blocks/" + file),
      /block\.settings\.proxy/,
      name,
    );
  }
  // The setting's words, in the three theme editor languages.
  for (const locale of ["en.default", "fr", "es"]) {
    const words = JSON.parse(
      read("preorder/locales/" + locale + ".schema.json"),
    ).markets.rules;
    assert.ok(words.label.length > 5 && words.info.length > 40, locale);
  }
  // The Cart review block uses the market path too, so a market with extra
  // ship days no longer conflicts with it, and the panel no longer says so.
  assert.doesNotMatch(panelSource, /together with the Cart review block/);
  // Prices on cards are never computed: the quick dialog shows the charge
  // Shopify rendered for the buyer's market, and the badges show no price.
  for (const name of ["cards", "quick"]) {
    const source = read("storefront-source/" + name + ".js");
    assert.doesNotMatch(source, /Intl\.NumberFormat|\/\s*100\b|toFixed\(/);
  }
  const notice = read("preorder/blocks/market-notice.liquid");
  assert.match(notice, /customElements.define\(\s*"prestockit-market"/);
  assert.doesNotMatch(notice, /fetch\(|innerHTML/);
  for (const locale of ["en.default", "fr", "es"]) {
    const words = JSON.parse(read("preorder/locales/" + locale + ".json"));
    for (const key of ["preorder_closed", "signup_closed"])
      assert.ok(words.markets[key].length > 10, locale + " " + key);
  }
  const panel = panelSource;
  const keys = (language) =>
    [
      ...panel
        .split("\n        " + language + ": {")[1]
        .split("\n        },")[0]
        .matchAll(/^\s{10}([a-z_]+):/gm),
    ].map((match) => match[1]);
  assert.ok(keys("en").length > 50);
  assert.deepEqual(keys("fr"), keys("en"));
  assert.deepEqual(keys("es"), keys("en"));
});

test("the admin panel renders markets and saves through the shell's request", async (t) => {
  const w = new JSDOM(
    '<!doctype html><html lang="fr"><body><div id="cards"></div>' +
      readFileSync(new URL("./panel.html", import.meta.url), "utf8") +
      "</body></html>",
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  const root = w.document.getElementById("markets-panel");
  assert.ok(root.hidden);
  w.eval(root.querySelector("script").textContent);
  const sent = [];
  let reloads = 0;
  let answer = { ok: true, key: "canada" };
  const view = (canEdit = true) => ({
    markets: [
      {
        key: "canada",
        name: "Canada <b>",
        countries: ["CA"],
        currency: "CAD",
        url: null,
        preorder: false,
        delayDays: 3,
        signup: true,
        alerts: true,
        language: "fr",
        notes: { en: "", fr: "Bientôt", es: "" },
        source: "manual",
      },
    ],
    settings: {
      guard: true,
      unknown: { preorder: true, signup: true, alerts: false },
    },
    guard: { state: "unconfirmed" },
    offers: [
      {
        market: "canada",
        id: "42",
        title: "Shirt",
        preorder: false,
        eta: null,
      },
    ],
    canEdit,
    owner: canEdit,
  });
  const draw = (data) =>
    w.psFeatures.markets(
      w.document.getElementById("cards"),
      data,
      { shop },
      async (body) => {
        sent.push(body);
        return answer;
      },
      async () => {
        reloads++;
      },
    );
  draw(view());
  draw(view());
  assert.equal(root.hidden, false);
  assert.equal(root.querySelector("h2").textContent, "Marchés");
  const rows = root.querySelectorAll("[data-m-list] li");
  assert.equal(rows.length, 1);
  // Merchant text is written as text, never as markup.
  assert.match(
    rows[0].textContent,
    /Canada <b> · CA · affichage des précommandes désactivé/,
  );
  assert.equal(rows[0].querySelector("b"), null);
  assert.match(
    root.querySelector("[data-m-guard]").textContent,
    /n’a pas confirmé/,
  );
  assert.equal(root.querySelector("[data-m-publish]").hidden, false);
  assert.equal(root.querySelectorAll("[data-m-offers] li").length, 1);

  rows[0].querySelector("button").click();
  const form = root.querySelector("[data-m-form]");
  assert.equal(form.hidden, false);
  assert.equal(form.elements.countries.value, "CA");
  form.elements.countries.value = "ca, us";
  form.elements.delayDays.value = "5";
  form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    {
      action: "marketsSave",
      key: "canada",
      name: "Canada <b>",
      countries: ["CA", "US"],
      currency: "CAD",
      url: null,
      preorder: false,
      delayDays: 5,
      signup: true,
      alerts: true,
      language: "fr",
      notes: { en: "", fr: "Bientôt", es: "" },
    },
  ]);
  assert.equal(reloads, 1);
  assert.equal(form.hidden, true);
  // A refusal is explained and nothing is reloaded.
  answer = { ok: false, reason: "country_taken", country: "US" };
  root.querySelector("[data-m-new]").click();
  form.elements.name.value = "USA";
  form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(
    root.querySelector("[data-m-status]").textContent,
    /appartient déjà à un autre marché : US/,
  );
  assert.equal(reloads, 1);

  // The currency, storefront address and "alerts sent" controls (and the
  // alert default for other countries) say that restock emails do not use
  // them yet, until the server reports the alert rules as applied.
  const pending = [...root.querySelectorAll("[data-m-pending]")];
  assert.equal(pending.length, 4);
  for (const name of ["currency", "url", "alerts"])
    assert.ok(
      form.elements[name]
        .closest("label")
        .nextElementSibling.matches("[data-m-pending]"),
      name,
    );
  assert.ok(
    root
      .querySelector("[data-m-settings] [name=alerts]")
      .closest("label")
      .nextElementSibling.matches("[data-m-pending]"),
  );
  for (const node of pending) {
    assert.equal(node.hidden, false);
    assert.match(node.textContent, /Pas encore appliqué/);
  }
  assert.match(
    root.querySelector('[data-m="limit_alerts"]').textContent,
    /mise à jour à venir/,
  );
  draw({ ...view(), alertRulesApplied: true });
  for (const node of pending) assert.equal(node.hidden, true);
  assert.match(
    root.querySelector('[data-m="limit_alerts"]').textContent,
    /avec sa devise/,
  );
  draw(view());
  for (const node of pending) assert.equal(node.hidden, false);

  // The country of in-person signups (Shopify POS) is shown and saved with
  // the other shop-wide settings, in upper case, or cleared.
  const shopSettings = root.querySelector("[data-m-settings]");
  const pos = shopSettings.elements.posCountry;
  assert.equal(pos.value, "");
  const drawn = view();
  drawn.settings.posCountry = "CA";
  draw(drawn);
  assert.equal(pos.value, "CA");
  assert.match(
    root.querySelector('[data-m="pos_country"]').textContent,
    /Shopify POS/,
  );
  const save = async () => {
    sent.length = 0;
    shopSettings.dispatchEvent(
      new w.Event("submit", { cancelable: true, bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    return sent.find((body) => body.action === "marketsSettings");
  };
  pos.value = " de ";
  assert.equal((await save()).posCountry, "DE");
  pos.value = "";
  assert.equal((await save()).posCountry, null);
  draw(view());

  // Staff who cannot edit get no controls that would end in a 403.
  draw(view(false));
  assert.equal(root.querySelector("[data-m-new]").hidden, true);
  assert.equal(root.querySelector("[data-m-import]").hidden, true);
  assert.equal(root.querySelector("[data-m-offer]").hidden, true);
  assert.equal(root.querySelector("[data-m-publish]").hidden, true);
  assert.equal(root.querySelector("[data-m-list] button"), null);
  assert.ok(root.querySelector("[data-m-settings] [name=guard]").disabled);
  // A failed load leaves a message and no stale controls.
  draw({ failed: true });
  assert.equal(root.querySelector("[data-m-settings]").hidden, true);
});

test("the market notice block shows only what the server decided, as text", async (t) => {
  const liquid = readFileSync(
    new URL(
      "../../extensions/preorder/blocks/market-notice.liquid",
      import.meta.url,
    ),
    "utf8",
  );
  const script = liquid.split("<script>")[1].split("</script>")[0];
  // Literal opening braces inside script text start a Liquid expression.
  assert.doesNotMatch(script, /\{\{/);
  const w = new JSDOM(
    `<!doctype html><html lang="fr-CA"><body><div class="shopify-section">
      <stock-options data-section="s1"></stock-options>
      <prestockit-market hidden data-section="s1"
        data-en-closed="Closed here." data-msg-closed="Fermé ici."
        data-en-signup="No alerts here." data-msg-signup="Translation missing: fr.markets.signup_closed">
        <p data-market-closed hidden></p><p data-market-signup hidden></p><p data-market-note hidden></p>
      </prestockit-market></div></body></html>`,
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  w.eval(script);
  const widget = w.document.querySelector("stock-options");
  const notice = w.document.querySelector("prestockit-market");
  const text = (name) =>
    notice.querySelector("[data-market-" + name + "]").textContent;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(notice.hidden, true);
  widget.state = {
    mode: "blocked",
    market: {
      key: "canada",
      closed: ["preorder", "signup"],
      notes: { en: "Soon", fr: "<img src=x onerror=alert(1)>" },
    },
  };
  widget.dataset.mounted = "true";
  await settle();
  assert.equal(notice.hidden, false);
  assert.equal(text("closed"), "Fermé ici.");
  // A missing translation falls back to the English sentence.
  assert.equal(text("signup"), "No alerts here.");
  notice.dataset.msgSignup = "{{ markets.signup_closed }}";
  notice.draw();
  assert.equal(text("signup"), "No alerts here.");
  assert.equal(text("note"), "<img src=x onerror=alert(1)>");
  assert.equal(notice.querySelector("img"), null);
  // An open market with no wording hides the block again.
  widget.state = { mode: "preorder", market: { key: null, closed: [] } };
  widget.dataset.mounted = "true";
  await settle();
  assert.equal(notice.hidden, true);
  assert.equal(text("closed"), "");
  // No answer yet, or an older server without market data: stay hidden.
  widget.state = { mode: "preorder" };
  widget.removeAttribute("data-mounted");
  await settle();
  assert.equal(notice.hidden, true);
});

test("alert rules are reported as applied only when the alert sender uses them", async (t) => {
  // alerts.js is a shared file. Until it calls alertPlan, the per-market
  // alert switch, link and currency change no email, and the panel has to
  // say so. Wiring alerts.js without flipping alertRulesApplied (or the
  // reverse) fails here.
  const sender = readFileSync(
    new URL("../../alerts.js", import.meta.url),
    "utf8",
  );
  assert.equal(alertRulesApplied, /\balertPlan\b/.test(sender));
  const { d } = fixture(t);
  assert.equal(
    feature.load({ d, shop, staff: { canEdit: true, owner: true } })
      .alertRulesApplied,
    alertRulesApplied,
  );
});

// The agreement gate in server.js exempts "/withdraw" and answers {} for
// "/status". It treats /f/markets/c/<country>/withdraw and /status like
// those built-in paths while this feature is on (README.md, integration
// point 2), and no other market route.
test("a shop that has not accepted the agreement: withdraw and status on the market path behave like the built-in paths", async (t) => {
  const qa = "themelizard.myshopify.com";
  const env = {
    NODE_ENV: "staging",
    ACCEPTANCE_MODE: "test",
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_MARKETS: "1",
  };
  const api = {
    utils: {
      validateHmac: async (query) => query.get("signature") === "good",
    },
  };
  const { app, d } = build(env, () => api, { features });
  d.run("insert into stores(shop,dirty) values(?,0)", qa);
  const post = (path, body) =>
    request(app)
      .post("/proxy/" + path + "?shop=" + qa + "&signature=good")
      .send(body);
  // Built-in paths: status answers {} and withdraw is not refused.
  const status = await post("status", { id: "42", version: 2 });
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, {});
  const withdraw = await post("withdraw", { receipt: "unknown" });
  assert.notEqual(withdraw.status, 403);
  // Another market route stays refused, as the built-in one is.
  assert.equal((await post("subscribe", {})).status, 403);
  assert.equal((await post("f/markets/c/CA/subscribe", {})).status, 403);
  // The same two requests through the market path.
  const marketStatus = await post("f/markets/c/CA/status", {
    id: "42",
    version: 2,
  });
  assert.equal(marketStatus.status, 200);
  assert.deepEqual(marketStatus.body, {});
  const marketWithdraw = await post("f/markets/c/CA/withdraw", {
    receipt: "unknown",
  });
  assert.equal(marketWithdraw.status, withdraw.status);
  // Only those two routes, and only one path segment for the country.
  for (const path of [
    "f/markets/c/CA/cart",
    "f/markets/c/CA/badges",
    "f/markets/c/CA/x/status",
    "f/markets/c/status",
    "f/markets/status",
    "f/other/c/CA/status",
  ])
    assert.equal((await post(path, {})).status, 403, path);
  // With the flag off the market path is refused like any unknown path.
  const off = build({ ...env, FEATURE_MARKETS: "0" }, () => api, {
    features,
  });
  off.d.run("insert into stores(shop,dirty) values(?,0)", qa);
  for (const path of ["f/markets/c/CA/status", "f/markets/c/CA/withdraw"])
    assert.equal(
      (
        await request(off.app)
          .post("/proxy/" + path + "?shop=" + qa + "&signature=good")
          .send({})
      ).status,
      403,
      path,
    );
});

test("the market panel distinguishes saved country rules from checkout protection in all languages", (t) => {
  for (const [language, warning, confirmed, help] of [
    [
      "en",
      "Shopify does not support this checkout validation",
      "saved country data only",
      "does not prevent a preorder",
    ],
    [
      "fr",
      "Shopify ne prend pas en charge cette validation",
      "uniquement les données",
      "ne bloque pas une précommande",
    ],
    [
      "es",
      "Shopify no admite esta validación",
      "solo confirmó los datos",
      "no bloquea una preventa",
    ],
  ]) {
    const w = new JSDOM(
      '<!doctype html><html lang="' +
        language +
        '"><body><div id="cards"></div>' +
        panelSource +
        "</body></html>",
      { runScripts: "outside-only" },
    ).window;
    t.after(() => w.close());
    const root = w.document.getElementById("markets-panel");
    w.eval(root.querySelector("script").textContent);
    for (const state of [
      "off",
      "pending",
      "confirmed",
      "unconfirmed",
      "failed",
      "oversize",
    ]) {
      w.psFeatures.markets(
        w.document.getElementById("cards"),
        {
          markets: [],
          offers: [],
          settings: {
            guard: state !== "off",
            unknown: { preorder: true, signup: true, alerts: true },
          },
          guard: { state },
          owner: true,
          canEdit: true,
        },
        { shop },
        () => assert.fail(),
        () => assert.fail(),
      );
      assert.equal(root.hidden, false);
      assert.ok(
        root
          .querySelector('[data-m="limit_checkout"]')
          .textContent.includes(warning),
        language,
      );
      assert.ok(
        root.querySelector('[data-m="guard_help"]').textContent.includes(help),
        language,
      );
      if (state === "confirmed")
        assert.ok(
          root.querySelector("[data-m-guard]").textContent.includes(confirmed),
          language,
        );
      assert.equal(
        root.querySelector('[name="guard"]').checked,
        state !== "off",
      );
    }
  }
});
