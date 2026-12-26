import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import feature, { alertPlan, importQuery, marketDecision } from "./index.js";
import { readGuard, syncGuard, writeGuard } from "./guard.js";
import {
  guardBlocks,
  guardDoc,
  marketFor,
  marketLink,
  notes,
  shipDate,
} from "./rules.js";
import {
  cartValidationsGenerateRun,
  blocks,
} from "../../extensions/prestockit-market-guard/src/cart_validations_generate_run.js";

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
  assert.deepEqual(doc, {
    v: 1,
    sets: [["CA"], ["CA", "DE", "FR"]],
    plans: { 123: 0, 124: 1 },
    rest: {},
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
  }
  // Guard off: an empty document that lifts every block.
  assert.deepEqual(guardDoc({ guard: 0 }, markets, offers, rows), {
    v: 1,
    sets: [],
    plans: {},
    rest: {},
  });
  // Countries in no market refused: only explicitly open markets may buy.
  const strict = guardDoc(
    { guard: 1, unknown_preorder: 0 },
    markets,
    [],
    rows.slice(0, 1),
  );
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
  const view = feature.load({ d, shop, staff: { canEdit: true, owner: true } });
  assert.equal(view.markets.length, 1);
  assert.deepEqual(view.markets[0].countries, ["CA"]);
  assert.equal(view.markets[0].preorder, false);
  assert.equal(view.settings.guard, true);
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
    url: "https://example.test/fr/products/mug?variant=50",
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

test("Shopify Markets import reads only, and a refusal does not break the panel", async (t) => {
  let fail = true;
  const { admin, d, calls } = fixture(t, {
    shopify: (query) => {
      assert.equal(query, importQuery);
      if (fail)
        return Response.json({ errors: [{ message: "Access denied" }] });
      return {
        markets: {
          nodes: [
            {
              id: "gid://shopify/Market/1",
              handle: "canada",
              name: "Canada",
              status: "ACTIVE",
              currencySettings: { baseCurrency: { currencyCode: "CAD" } },
              conditions: {
                regionsCondition: { regions: { nodes: [{ code: "CA" }] } },
              },
              webPresences: {
                nodes: [
                  { rootUrls: [{ locale: "en", url: "https://example.ca/" }] },
                ],
              },
            },
            {
              id: "gid://shopify/Market/2",
              handle: "b2b",
              name: "Wholesale",
              status: "ACTIVE",
              conditions: { regionsCondition: null },
            },
          ],
        },
      };
    },
  });
  await admin({ action: "marketsImport" }, "viewer").expect(403);
  const refused = await admin({ action: "marketsImport" }).expect(200);
  assert.deepEqual(refused.body, { ok: false, reason: "unavailable" });
  fail = false;
  const first = await admin({ action: "marketsImport" }).expect(200);
  assert.deepEqual(first.body, { ok: true, imported: 1, skipped: 1 });
  // The merchant's rules survive a second import of the same market.
  d.run("update markets_markets set preorder=0,delay_days=5");
  await admin({ action: "marketsImport" }).expect(200, {
    ok: true,
    imported: 1,
    skipped: 1,
  });
  const row = d.one("select * from markets_markets");
  assert.equal(row.key, "canada");
  assert.equal(row.currency, "CAD");
  assert.equal(row.url, "https://example.ca/");
  assert.equal(row.preorder, 0);
  assert.equal(row.delay_days, 5);
  assert.equal(row.source, "shopify");
  assert.ok(calls.every((query) => !/mutation/.test(query)));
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
    value: JSON.stringify({
      v: 1,
      sets: [["CA"]],
      plans: { 123: 0 },
      rest: {},
    }),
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
  assert.deepEqual(JSON.parse(stored).sets, [["CA", "DE"]]);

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
  assert.deepEqual(JSON.parse(stored), { v: 1, sets: [], plans: {}, rest: {} });
  assert.equal(
    feature.load({ d, shop, staff: { canEdit: false, owner: false } }).guard
      .state,
    "confirmed",
  );
});

test("theme sources pass the country to the market path and ship three languages", () => {
  const read = (path) =>
    readFileSync(new URL("../../extensions/" + path, import.meta.url), "utf8");
  for (const block of ["preorder", "cart-review"]) {
    const source = read("preorder/blocks/" + block + ".liquid");
    // The suffix is written with tags only, so the proxy attribute is
    // unchanged for every renderer when the setting is off.
    assert.ok(
      source.includes(
        `data-proxy="{{ block.settings.proxy | escape }}{% if block.settings.market_rules %}{% echo '/f/markets/c/' | append: localization.country.iso_code | escape %}{% endif %}"`,
      ),
      block,
    );
    const schema = JSON.parse(
      source.split("{% schema %}")[1].split("{% endschema %}")[0],
    );
    const setting = schema.settings.find((s) => s.id === "market_rules");
    assert.equal(setting.type, "checkbox", block);
    assert.equal(setting.default, false, block);
  }
  const notice = read("preorder/blocks/market-notice.liquid");
  assert.match(notice, /customElements.define\(\s*"prestockit-market"/);
  assert.doesNotMatch(notice, /fetch\(|innerHTML/);
  for (const locale of ["en.default", "fr", "es"]) {
    const words = JSON.parse(read("preorder/locales/" + locale + ".json"));
    for (const key of ["preorder_closed", "signup_closed"])
      assert.ok(words.markets[key].length > 10, locale + " " + key);
  }
  const panel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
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
    /Canada <b> · CA · précommandes désactivées/,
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
