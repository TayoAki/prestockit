import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import express from "express";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";
import { createRestockClient } from "../../storefront-sdk/signup.js";

// The built-in "load" action reads Shopify. Answer it locally.
const realFetch = globalThis.fetch;
function fakeShopify(t) {
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.match(new URL(url).hostname, /\.myshopify\.com$/);
    const { query } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: "https://test.invalid/hooks/inventory" }],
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
    throw Error("Unexpected Shopify request");
  };
}

const shop = "demo.myshopify.com";
const other = "other.myshopify.com";
const inbox = "qa@example.test";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "public-api",
);
const base = "/f/public-api/v1";
const eta = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);

function fixture({
  flag = "1",
  owner = true,
  env: extra = {},
  features: loaded = features,
} = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "PreStockIt <alerts@test.invalid>",
    QA_INBOX: inbox,
    FEATURE_PUBLIC_API: flag,
    ...extra,
  };
  // A fake Shopify client. Nothing here reaches the network.
  const api = {
    session: {
      decodeSessionToken: async (token) => ({
        sub: "1",
        dest: "https://" + (token === "other" ? other : shop),
        iss: "https://" + (token === "other" ? other : shop) + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async ({ shop: target }) => ({
        session: {
          shop: target,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: owner,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async () => false },
  };
  const { app, d, work } = build(env, () => api, { features: loaded });
  const now = Date.now();
  for (const name of [shop, other])
    d.run(
      "insert into stores(shop,token,dirty) values(?,?,0)",
      name,
      vault(Buffer.from(env.DATA_KEY, "base64")).seal(name, {
        accessToken: "offline",
        refreshToken: "refresh",
        expires: now + 3600000,
      }),
    );
  for (const name of [shop, other])
    d.run("insert into catalog_health values(?,?,?,'ready')", name, now, now);
  // 42: live preorder. 43: sold out, waitlist open. 44: in stock.
  d.run(
    `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
     values(?,'42','https://test.invalid/products/shirt',0,'CONTINUE',1,1,'gid://shopify/Product/77',1,'123',?,'g')`,
    shop,
    eta,
  );
  d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'42','product','g')",
    shop,
  );
  d.run("insert into protections values(?,'42')", shop);
  for (const [id, stock] of [
    ["43", 0],
    ["44", 5],
  ])
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://test.invalid/products/mug',?,'DENY',0,2,'gid://shopify/Product/78',0)`,
      shop,
      id,
      stock,
    );
  d.run(
    `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
     values(?,'43','https://test.invalid/products/else',0,'DENY',0,1,'gid://shopify/Product/90',0)`,
    other,
  );
  const admin = (body, token = "t") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const key = async (scope = "write", token = "t") =>
    (
      await admin(
        { action: "publicApiCreateKey", label: "Hydrogen", scope },
        token,
      ).expect(200)
    ).body;
  const get = (path, secret) =>
    request(app)
      .get(base + path)
      .set("Authorization", "Bearer " + secret);
  const post = (path, secret, body) =>
    request(app)
      .post(base + path)
      .set("Authorization", "Bearer " + secret)
      .send(body);
  return { app, d, work, admin, key, get, post, env };
}

test("the owner creates a key once, only a digest is stored, and revoking is idempotent", async (t) => {
  fakeShopify(t);
  const { d, admin, key, get } = fixture();
  const created = await key("read");
  assert.equal(created.ok, true);
  assert.match(created.key, /^psk_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/);
  const secret = created.key.split(".")[1];
  const stored = JSON.stringify(d.all("select * from public_api_keys"));
  assert.ok(!stored.includes(secret));
  assert.match(
    d.one("select digest from public_api_keys").digest,
    /^[0-9a-f]{64}$/,
  );

  const load = (await admin({ action: "load" }).expect(200)).body;
  const view = load.features["public-api"];
  assert.equal(view.base, "https://test.invalid" + base);
  assert.deepEqual(
    view.keys.map(({ id, label, scope, revoked }) => ({
      id,
      label,
      scope,
      revoked,
    })),
    [{ id: created.id, label: "Hydrogen", scope: "read", revoked: null }],
  );
  assert.ok(!JSON.stringify(load).includes(secret));

  const info = await get("", created.key).expect(200);
  assert.equal(info.body.shop, shop);
  assert.equal(info.body.scope, "read");
  assert.equal(info.get("cache-control"), "no-store");
  assert.equal(info.get("access-control-allow-origin"), undefined);
  assert.ok(d.one("select last_used from public_api_keys").last_used > 0);

  const revoke = { action: "publicApiRevokeKey", id: created.id };
  assert.deepEqual((await admin(revoke).expect(200)).body, {
    ok: true,
    revoked: true,
  });
  assert.deepEqual((await admin(revoke).expect(200)).body, {
    ok: true,
    revoked: false,
  });
  await get("", created.key).expect(401, { error: "unauthorized" });
});

test("keys are refused for bad credentials, other shops and non-owners", async (t) => {
  fakeShopify(t);
  const { admin, key, get, d } = fixture();
  const mine = await key("read");
  const [id, secret] = mine.key.slice(4).split(".");
  for (const bad of [
    "",
    "psk_" + id + "." + "A".repeat(43),
    "psk_" + "A".repeat(16) + "." + secret,
    mine.key + "x",
    mine.key.toUpperCase(),
  ])
    await get("/variants?ids=42", bad).expect(401);
  await request(fixture().app).get(base).expect(401);
  await request(fixture().app)
    .get(base)
    .set("Authorization", "Basic " + mine.key)
    .expect(401);

  // Another shop's owner cannot revoke or see this shop's key.
  await admin({ action: "publicApiRevokeKey", id }, "other").expect(200, {
    ok: true,
    revoked: false,
  });
  const theirs = (await admin({ action: "load" }, "other").expect(200)).body;
  assert.deepEqual(theirs.features["public-api"].keys, []);
  await get("", mine.key).expect(200);

  // A key never reads another shop: variant 43 exists in both shops.
  const theirKey = await key("read", "other");
  const answer = await get("/variants?ids=42,43", theirKey.key).expect(200);
  assert.deepEqual(
    answer.body.variants.map(({ id, mode, productId }) => [
      id,
      mode,
      productId,
    ]),
    [
      ["42", "unmanaged", null],
      ["43", "alert", "90"],
    ],
  );
  assert.equal(d.one("select count(*) n from public_api_keys").n, 2);

  // Staff who are not the owner cannot manage keys or list them.
  const staff = fixture({ owner: false });
  await staff
    .admin({ action: "publicApiCreateKey", label: "x", scope: "read" })
    .expect(403, { error: "staff_access" });
  await staff
    .admin({ action: "publicApiRevokeKey", id })
    .expect(403, { error: "staff_access" });
  const staffLoad = (await staff.admin({ action: "load" }).expect(200)).body;
  assert.deepEqual(staffLoad.features["public-api"], { owner: false });

  // Bodies are validated, and the session is required.
  await admin({
    action: "publicApiCreateKey",
    label: "",
    scope: "read",
  }).expect(400);
  await admin({
    action: "publicApiCreateKey",
    label: "x",
    scope: "admin",
  }).expect(400);
  await admin({
    action: "publicApiCreateKey",
    label: "x",
    scope: "read",
    shop: other,
  }).expect(400);
  await admin({ action: "publicApiRevokeKey", id: "nope" }).expect(400);
  await request(staff.app)
    .post("/admin")
    .send({ action: "publicApiCreateKey", label: "x", scope: "read" })
    .expect(401);
});

test("the key limit is reported without ending the session view", async () => {
  const { key, admin } = fixture();
  const made = [];
  for (let n = 0; n < 10; n++) made.push(await key("read"));
  assert.deepEqual(await key("read"), { ok: false, reason: "limit" });
  await admin({ action: "publicApiRevokeKey", id: made[0].id }).expect(200);
  assert.equal((await key("read")).ok, true);
});

test("read endpoints report offers, ship dates and waitlist counts", async () => {
  const { key, get, post, d } = fixture();
  const { key: secret } = await key("write");
  for (const variantId of ["43", "gid://shopify/ProductVariant/43"])
    await post("/restock-signups", secret, {
      variantId,
      email: inbox,
      confirmed: true,
    }).expect(202);

  const variants = (
    await get(
      "/variants?ids=42,gid://shopify/ProductVariant/43,44,999",
      secret,
    ).expect(200)
  ).body;
  assert.ok(Number.isSafeInteger(variants.serverNow));
  assert.deepEqual(variants.variants, [
    {
      id: "42",
      gid: "gid://shopify/ProductVariant/42",
      productId: "77",
      mode: "preorder",
      offer: {
        sellingPlanId: "gid://shopify/SellingPlan/123",
        expectedShipDate: eta,
        endsAt: null,
      },
      waitlist: { enabled: true, open: true, count: 0 },
    },
    {
      id: "43",
      gid: "gid://shopify/ProductVariant/43",
      productId: "78",
      mode: "alert",
      offer: null,
      waitlist: { enabled: true, open: true, count: 1 },
    },
    {
      id: "44",
      gid: "gid://shopify/ProductVariant/44",
      productId: "78",
      mode: "native",
      offer: null,
      waitlist: { enabled: true, open: false, count: 0 },
    },
    {
      id: "999",
      gid: "gid://shopify/ProductVariant/999",
      productId: null,
      mode: "unmanaged",
      offer: null,
      waitlist: { enabled: false, open: false, count: 0 },
    },
  ]);

  const product = (await get("/products/78", secret).expect(200)).body.product;
  assert.equal(product.preorderActive, false);
  assert.equal(product.waitlistCount, 1);
  assert.deepEqual(
    product.variants.map((v) => v.id),
    ["43", "44"],
  );
  const shirt = (await get("/products/77", secret).expect(200)).body.product;
  assert.equal(shirt.preorderActive, true);
  assert.equal(shirt.earliestShipDate, eta);
  await get("/products/5", secret).expect(404, { error: "not_found" });

  const offers = (await get("/offers", secret).expect(200)).body;
  assert.deepEqual(
    offers.offers.map((o) => [o.id, o.offer.expectedShipDate]),
    [["42", eta]],
  );
  assert.equal(offers.next, null);

  const waitlist = (await get("/waitlist?limit=1", secret).expect(200)).body;
  assert.deepEqual(waitlist.variants, [
    {
      id: "43",
      gid: "gid://shopify/ProductVariant/43",
      productId: "78",
      count: 1,
    },
  ]);
  assert.equal(waitlist.next, null);
  // No address, digest or receipt appears in any read response.
  const all = JSON.stringify([variants, product, offers, waitlist]);
  assert.ok(!all.includes(inbox) && !/recipient|receipt|email/.test(all));

  // A merchant who switches the waitlist off for a variant is respected.
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision,minimum) values(?,'43',0,1,1)",
    shop,
  );
  const off = (await get("/variants?ids=43", secret).expect(200)).body
    .variants[0];
  assert.deepEqual(
    [off.mode, off.waitlist.enabled, off.waitlist.open],
    ["native", false, false],
  );

  for (const bad of [
    "/variants",
    "/variants?ids=",
    "/variants?ids=42,42",
    "/variants?ids=0",
    "/variants?ids=42&shop=" + other,
    "/offers?limit=500",
    "/waitlist?after=x",
    "/products/abc",
  ])
    await get(bad, secret).expect(400, { error: "invalid_request" });
  await get("/nothing", secret).expect(404);
});

test("a large product reports whole-product demand on every variant page", async () => {
  const { d, key, get, post } = fixture();
  const { key: secret } = await key("write");
  d.run(
    "update items set variant_count=252 where shop=? and product_gid='gid://shopify/Product/78'",
    shop,
  );
  for (let n = 1000; n < 1250; n++)
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,null,0,'DENY',0,252,'gid://shopify/Product/78',0)`,
      shop,
      String(n),
    );
  await post("/restock-signups", secret, {
    variantId: "43",
    email: inbox,
    confirmed: true,
  }).expect(202);
  const first = (await get("/products/78", secret).expect(200)).body.product;
  assert.equal(first.variants.length, 250);
  assert.equal(first.waitlistCount, 1);
  assert.equal(first.waitlistEnabled, true);
  assert.equal(first.next, first.variants.at(-1).id);
  const last = (
    await get("/products/78?after=" + first.next, secret).expect(200)
  ).body.product;
  assert.deepEqual(
    last.variants.map((v) => v.id),
    ["43", "44"],
  );
  assert.equal(last.waitlistCount, 1);
  assert.equal(last.next, null);
  await get("/products/78?after=invalid", secret).expect(400);
  await get("/products/78?after=1&shop=" + other, secret).expect(400);
});

test("an offer beyond the first 250 variants contributes to the preorder summary", async () => {
  const { d, key, get } = fixture();
  const { key: secret } = await key("read");
  d.run("update items set variant_count=251 where shop=? and id='42'", shop);
  for (let n = 1000; n < 1250; n++) {
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
        values(?,?,'https://test.invalid/products/shirt',0,'DENY',1,251,'gid://shopify/Product/77',0)`,
      shop,
      String(n),
    );
    d.run("insert into protections values(?,?)", shop, String(n));
  }
  const first = (await get("/products/77", secret).expect(200)).body.product;
  assert.equal(
    first.variants.some((v) => v.offer),
    false,
  );
  assert.equal(first.preorderActive, true);
  assert.equal(first.earliestShipDate, eta);
  const next = (
    await get("/products/77?after=" + first.next, secret).expect(200)
  ).body.product;
  assert.deepEqual(
    next.variants.map((v) => v.offer.expectedShipDate),
    [eta],
  );
  assert.equal(next.next, null);
});

test("offers are withheld while the catalog is stale or an offer has ended", async () => {
  const { key, get, d } = fixture();
  const { key: secret } = await key("read");
  d.run(
    "insert into end_schedule(shop,id,plan,ends) values(?,'42','123',?)",
    shop,
    Date.now() + 60000,
  );
  const live = (await get("/variants?ids=42", secret).expect(200)).body
    .variants[0];
  assert.equal(new Date(live.offer.endsAt).getTime() > Date.now(), true);
  d.run("update end_schedule set ends=?", Date.now() - 1);
  const ended = (await get("/variants?ids=42", secret).expect(200)).body
    .variants[0];
  assert.deepEqual([ended.mode, ended.offer], ["blocked", null]);

  d.run("update stores set dirty=1 where shop=?", shop);
  const stale = await get("/variants?ids=42", secret).expect(503, {
    error: "catalog_syncing",
  });
  assert.equal(stale.get("retry-after"), "30");
  await get("/offers", secret).expect(503);
  await get("/products/77", secret).expect(503);
  // Counts do not depend on the catalog sync.
  await get("/waitlist", secret).expect(200);
});

test("restock signup needs a write key, seals the address and is safe to retry", async () => {
  const { key, post, d } = fixture();
  const read = (await key("read")).key;
  const write = (await key("write")).key;
  const body = { variantId: "43", email: inbox, locale: "fr", confirmed: true };
  await post("/restock-signups", read, body).expect(403, {
    error: "read_only_key",
  });
  await post("/restock-signups/withdraw", read, {
    receipt: "A".repeat(43),
  }).expect(403);
  assert.equal(d.one("select count(*) n from alerts").n, 0);

  const first = await post("/restock-signups", write, body).expect(202);
  assert.equal(first.body.accepted, true);
  assert.match(first.body.receipt, /^[A-Za-z0-9_-]{43}$/);
  const row = d.one("select * from alerts where shop=? and id='43'", shop);
  assert.ok(!JSON.stringify(row).includes(inbox));
  // A retry of the same request adds nothing and answers the same way.
  const again = await post("/restock-signups", write, {
    ...body,
    previousReceipt: first.body.receipt,
  }).expect(202);
  assert.equal(again.body.accepted, true);
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  assert.equal(d.one("select code from alerts").code, row.code);

  // Validation and business refusals.
  for (const bad of [
    { ...body, confirmed: false },
    { variantId: "43", email: inbox },
    { ...body, email: "not-an-address" },
    { ...body, locale: "not a language tag" },
    { ...body, locale: 7 },
    { ...body, shop: other },
    { ...body, previousReceipt: "short" },
  ])
    await post("/restock-signups", write, bad).expect(400, {
      error: "invalid_request",
    });
  // A language the shop's emails may not have is accepted, not refused:
  // the alert then uses the shop's default language.
  for (const locale of ["de", "pt-BR", "zh-TW"])
    await post("/restock-signups", write, { ...body, locale }).expect(202);
  await post("/restock-signups", write, { ...body, variantId: "44" }).expect(
    409,
    { error: "alert_unavailable" },
  );
  await post("/restock-signups", write, { ...body, variantId: "999" }).expect(
    409,
  );
  await post("/restock-signups", write, {
    ...body,
    email: "buyer@example.test",
  }).expect(403, { error: "qa_inbox_only" });
  assert.equal(d.one("select count(*) n from alerts").n, 1);

  // Withdrawal: an unknown code and a real one answer identically.
  await post("/restock-signups/withdraw", write, {
    receipt: "B".repeat(43),
  }).expect(202, { accepted: true });
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  await post("/restock-signups/withdraw", write, {
    receipt: first.body.receipt,
  }).expect(202, { accepted: true });
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  await post("/restock-signups/withdraw", write, {
    receipt: first.body.receipt,
  }).expect(202);
  await post("/restock-signups/withdraw", write, { code: "x" }).expect(400);
});

test("a receipt from one shop cannot withdraw in another, and mail must be configured", async () => {
  const { key, post, d } = fixture();
  const mine = (await key("write")).key;
  const theirs = (await key("write", "other")).key;
  const { body } = await post("/restock-signups", mine, {
    variantId: "43",
    email: inbox,
    confirmed: true,
  }).expect(202);
  await post("/restock-signups/withdraw", theirs, {
    receipt: body.receipt,
  }).expect(202);
  assert.equal(d.one("select count(*) n from alerts").n, 1);

  const silent = fixture({ env: { RESEND_API_KEY: "" } });
  const quiet = (await silent.key("write")).key;
  await silent
    .post("/restock-signups", quiet, {
      variantId: "43",
      email: inbox,
      confirmed: true,
    })
    .expect(503, { error: "mail_unavailable" });
  const state = (await silent.get("/variants?ids=43", quiet).expect(200)).body
    .variants[0];
  assert.deepEqual([state.mode, state.waitlist.enabled], ["native", false]);
});

test("requests are rate limited per key and per shop, and failed attempts separately", async () => {
  const { key, get, post } = fixture();
  const read = (await key("read")).key;
  const write = (await key("write")).key;
  let last;
  for (let n = 0; n < 301; n++) last = await get("/waitlist", read);
  assert.equal(last.status, 429);
  assert.deepEqual(last.body, { error: "rate_limited" });
  assert.ok(last.get("retry-after"));
  // Another key of the same shop still reads.
  await get("/waitlist", write).expect(200);
  for (let n = 0; n < 61; n++)
    last = await post("/restock-signups/withdraw", write, {
      receipt: "C".repeat(43),
    });
  assert.equal(last.status, 429);
  const bad = "psk_" + "A".repeat(16) + "." + "A".repeat(43);
  for (let n = 0; n < 31; n++) last = await get("", bad);
  assert.equal(last.status, 429);
});

test("with the flag off there are no routes or actions, yet erasure and retention still run", async (t) => {
  fakeShopify(t);
  const on = fixture();
  const made = await on.key("read");
  const off = fixture({ flag: "0" });
  await off.get("", made.key).expect(404);
  await off
    .admin({ action: "publicApiCreateKey", label: "x", scope: "read" })
    .expect(400);
  const load = (await off.admin({ action: "load" }).expect(200)).body;
  assert.equal(load.features, undefined);

  // Retention: a key revoked more than 30 days ago is removed by expire.
  const day = 86400000;
  for (const [id, revoked] of [
    ["old-revoked-key-1", Date.now() - 31 * day],
    ["new-revoked-key-1", Date.now() - 29 * day],
    ["still-active-key", null],
  ])
    off.d.run(
      "insert into public_api_keys(shop,id,label,scope,digest,created,revoked) values(?,?,?,?,?,?,?)",
      shop,
      id,
      "x",
      "read",
      "0".repeat(64),
      1,
      revoked,
    );
  const feature = features[0].feature;
  assert.equal(feature.expire({ d: off.d, shop, now: Date.now() }), false);
  assert.deepEqual(
    off.d.all("select id from public_api_keys order by id").map((r) => r.id),
    ["new-revoked-key-1", "still-active-key"],
  );
  // Erasure: the cascade and the hook both leave nothing behind.
  feature.erase.shop({ d: off.d, shop });
  assert.equal(off.d.one("select count(*) n from public_api_keys").n, 0);
  await on.key("read");
  on.d.run("delete from stores where shop=?", shop);
  assert.equal(
    on.d.one("select count(*) n from public_api_keys where shop=?", shop).n,
    0,
  );
  await on.get("", made.key).expect(401);
});

test("the panel shows keys to the owner in three languages and reveals a new key once", async () => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  for (const lang of ["en", "fr", "es"]) {
    const w = new JSDOM(html, { runScripts: "outside-only" }).window;
    Object.defineProperty(w.navigator, "language", { value: lang + "-CA" });
    w.eval(w.document.querySelector("script").textContent);
    const draw = w.psFeatures["public-api"];
    const panel = w.document.getElementById("publicApiPanel");
    draw(null, { owner: false }, {}, null, null);
    assert.ok(panel.hidden);
    draw(null, { failed: true }, {}, null, null);
    assert.ok(panel.hidden);
    const calls = [];
    const view = {
      owner: true,
      base: "https://test.invalid" + base,
      keys: [
        {
          id: "a".repeat(16),
          label: "<b>Site</b>",
          scope: "write",
          created: 1,
          revoked: null,
          lastUsed: null,
        },
        {
          id: "b".repeat(16),
          label: "Old",
          scope: "read",
          created: 1,
          revoked: 2,
          lastUsed: 2,
        },
      ],
    };
    const requestAction = async (body) => {
      calls.push(body);
      return body.action === "publicApiCreateKey"
        ? { ok: true, key: "psk_secret", id: "c" }
        : { ok: true };
    };
    const reload = async () => draw(null, view, {}, requestAction, reload);
    await reload();
    assert.ok(!panel.hidden);
    const title = {
      en: "Developer API keys",
      fr: "Clés d’API pour développeurs",
      es: "Claves de API para desarrolladores",
    }[lang];
    assert.equal(
      w.document.getElementById("publicApiTitle").textContent,
      title,
    );
    assert.equal(w.document.querySelectorAll("#publicApiKeys li").length, 2);
    assert.equal(w.document.querySelector("#publicApiKeys b"), null);
    assert.equal(
      w.document.querySelectorAll("#publicApiKeys button").length,
      1,
    );
    w.document.getElementById("publicApiLabel").value = "New";
    w.document
      .getElementById("publicApiForm")
      .onsubmit({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      action: "publicApiCreateKey",
      label: "New",
      scope: "read",
    });
    assert.equal(
      w.document.getElementById("publicApiSecretValue").textContent,
      "psk_secret",
    );
    w.document.getElementById("publicApiSecretDone").onclick();
    assert.equal(
      w.document.getElementById("publicApiSecretValue").textContent,
      "",
    );
    w.document.querySelector("#publicApiKeys button").onclick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), {
      action: "publicApiRevokeKey",
      id: "a".repeat(16),
    });
    w.close();
  }
});

test("the headless SDK client subscribes, reads and withdraws against the real API", async () => {
  const { app, key, d } = fixture();
  const { key: apiKey } = await key("write");
  const origin = "https://app.example.test";
  const api = createRestockClient({
    apiUrl: origin + base,
    apiKey,
    fetch: async (url, init) => {
      const path = url.slice(origin.length);
      const call =
        init.method === "POST"
          ? request(app).post(path).send(JSON.parse(init.body))
          : request(app).get(path);
      const r = await call.set(init.headers);
      return new Response(r.text, { status: r.status });
    },
  });
  const { receipt } = await api.requestRestock({
    variantId: "gid://shopify/ProductVariant/43",
    email: inbox,
    confirmed: true,
  });
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  const [soldOut, shirt] = await api.variantStates(["43", "42"]);
  assert.deepEqual(
    [
      soldOut.mode,
      soldOut.waitlist.count,
      shirt.mode,
      shirt.offer.expectedShipDate,
    ],
    ["alert", 1, "preorder", eta],
  );
  await assert.rejects(
    api.requestRestock({ variantId: "44", email: inbox, confirmed: true }),
    (error) => error.code === "alert_unavailable",
  );
  await api.withdrawRestock({ receipt });
  assert.equal(d.one("select count(*) n from alerts").n, 0);
});

test("a key stops working when the shop is not permitted or has not accepted the terms", async () => {
  const { d, key, env } = fixture();
  const { key: secret } = await key("read");
  const gate = { permitted: true, accepted: true };
  const router = express.Router();
  features[0].feature.routes(router, {
    d,
    env,
    v: vault(Buffer.from(env.DATA_KEY, "base64")),
    permitted: () => gate.permitted,
    accepted: () => gate.accepted,
  });
  const app = express().use(router);
  const call = () =>
    request(app)
      .get("/v1")
      .set("Authorization", "Bearer " + secret);
  await call().expect(200);
  gate.accepted = false;
  await call().expect(403, { error: "agreement_required" });
  gate.permitted = false;
  await call().expect(401, { error: "unauthorized" });
});

// ---- Hardening ----

const fakeKey = (id = "A".repeat(16), secret = "A".repeat(43)) =>
  "psk_" + id + "." + secret;
const endpoints = [
  ["get", ""],
  ["get", "/variants?ids=42"],
  ["get", "/products/77"],
  ["get", "/offers"],
  ["get", "/waitlist"],
  ["post", "/restock-signups"],
  ["post", "/restock-signups/withdraw"],
];
const signupOf = (email = inbox) => ({
  variantId: "43",
  email,
  confirmed: true,
});

test("every endpoint enforces the key and its scope", async () => {
  const { app, key, get, post } = fixture();
  const read = (await key("read")).key;
  const write = (await key("write")).key;
  const call = (method, path, secret) =>
    method === "get"
      ? get(path, secret)
      : post(
          path,
          secret,
          path.endsWith("withdraw") ? { receipt: "A".repeat(43) } : signupOf(),
        );
  for (const [method, path] of endpoints) {
    // No key, a malformed key, an unknown key: the same 401 everywhere.
    const bare = await request(app)[method](base + path);
    assert.equal(bare.status, 401, path);
    assert.deepEqual(bare.body, { error: "unauthorized" });
    assert.equal(bare.get("www-authenticate"), 'Bearer realm="prestockit"');
    assert.equal((await call(method, path, "nonsense")).status, 401, path);
    assert.equal((await call(method, path, fakeKey())).status, 401, path);
    // A read only key reaches every GET and no POST.
    const limited = await call(method, path, read);
    if (method === "get") assert.equal(limited.status, 200, path);
    else {
      assert.equal(limited.status, 403, path);
      assert.deepEqual(limited.body, { error: "read_only_key" });
    }
    // A write key reaches everything.
    const full = await call(method, path, write);
    assert.equal(full.status, method === "get" ? 200 : 202, path);
  }
  // Unknown paths and methods say nothing without a key, and 404 with one.
  await request(app)
    .get(base + "/subscribers")
    .expect(401);
  await get("/subscribers", write).expect(404, { error: "not_found" });
  await request(app)
    .delete(base + "/restock-signups")
    .set("Authorization", "Bearer " + write)
    .expect(404);
  // No endpoint takes the store from the caller.
  await get("?shop=" + other, read).expect(200);
  assert.equal((await get("?shop=" + other, read)).body.shop, shop);
  await get("/variants?ids=42&shop=" + other, read).expect(400);
});

test("a key never reaches another shop on any endpoint", async () => {
  const { key, get, post, d } = fixture();
  const mine = (await key("write")).key;
  const theirs = (await key("write", "other")).key;
  // The other shop holds a signup for its own variant 43.
  const signup = await post("/restock-signups", theirs, signupOf()).expect(202);
  assert.equal(d.one("select shop from alerts").shop, other);
  // Products, offers and waitlist counts of one shop are invisible to the other.
  await get("/products/90", mine).expect(404);
  await get("/products/77", theirs).expect(404);
  assert.deepEqual((await get("/offers", theirs).expect(200)).body.offers, []);
  assert.equal((await get("/offers", mine).expect(200)).body.offers.length, 1);
  assert.deepEqual(
    (await get("/waitlist", mine).expect(200)).body.variants,
    [],
  );
  assert.equal(
    (await get("/waitlist", theirs).expect(200)).body.variants[0].count,
    1,
  );
  const [state] = (await get("/variants?ids=43", mine).expect(200)).body
    .variants;
  assert.equal(state.waitlist.count, 0);
  assert.equal(state.productId, "78");
  // A receipt is bound to the shop of the key that presents it.
  await post("/restock-signups/withdraw", mine, {
    receipt: signup.body.receipt,
  }).expect(202);
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  // A signup lands in the key's shop, whatever the variant ID says.
  await post("/restock-signups", mine, signupOf()).expect(202);
  assert.deepEqual(
    d.all("select shop from alerts order by shop").map((row) => row.shop),
    [shop, other],
  );
  assert.equal((await get("", theirs)).body.shop, other);
});

test("the stored digest cannot be turned back into a key, and a digest is not a key", async () => {
  const { key, get, d } = fixture();
  const created = await key("read");
  const row = d.one("select * from public_api_keys");
  const [id, secret] = created.key.slice(4).split(".");
  assert.deepEqual(Object.keys(row).sort(), [
    "created",
    "digest",
    "id",
    "label",
    "last_used",
    "revoked",
    "scope",
    "shop",
  ]);
  for (const value of Object.values(row))
    assert.ok(!String(value).includes(secret));
  // Someone who read the table cannot authenticate with what it holds.
  for (const guess of [
    row.digest.slice(0, 43),
    Buffer.from(row.digest, "hex").toString("base64url"),
  ])
    await get("", fakeKey(id, guess)).expect(401);
  // The secret of one key does not work under another key's identifier.
  const second = await key("read");
  await get("", fakeKey(second.id, secret)).expect(401);
  await get("", created.key).expect(200);
});

test("revoking, uninstalling and erasing stop a key on the very next request", async () => {
  const { key, get, post, admin, d } = fixture();
  const write = await key("write");
  // Warm every path a cache could sit on.
  await get("", write.key).expect(200);
  await get("/waitlist", write.key).expect(200);
  await admin({ action: "publicApiRevokeKey", id: write.id }).expect(200);
  for (const [method, path] of endpoints)
    assert.equal(
      (
        await (method === "get"
          ? get(path, write.key)
          : post(path, write.key, signupOf()))
      ).status,
      401,
      path,
    );
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  // Uninstall: the store row goes and the keys with it.
  const next = await key("read");
  await get("", next.key).expect(200);
  d.run("delete from stores where shop=?", shop);
  assert.equal(
    d.one("select count(*) n from public_api_keys where shop=?", shop).n,
    0,
  );
  await get("", next.key).expect(401);
  // The erase hook removes keys even where the cascade did not.
  const lone = fixture();
  const kept = await lone.key("read");
  features[0].feature.erase.shop({ d: lone.d, shop });
  await lone.get("", kept.key).expect(401);
  assert.equal(
    (await lone.get("", (await lone.key("read", "other")).key)).status,
    200,
  );
});

test("a key is accepted in the Authorization header only", async () => {
  const { app, key } = fixture();
  const { key: secret } = await key("read");
  for (const name of ["key", "api_key", "apiKey", "access_token", "token"])
    await request(app)
      .get(base + "?" + name + "=" + encodeURIComponent(secret))
      .expect(401);
  for (const header of ["X-Api-Key", "X-PreStockIt-Key", "Cookie"])
    await request(app).get(base).set(header, secret).expect(401);
  // Case and scheme are exact. A cookie never authenticates.
  await request(app)
    .get(base)
    .set("Authorization", "bearer " + secret)
    .expect(401);
  await request(app)
    .get(base)
    .set("Authorization", "Bearer  " + secret)
    .expect(401);
  await request(app)
    .get(base)
    .set("Authorization", "Bearer " + secret)
    .expect(200);
});

test("there is no CORS policy: a browser can neither read an answer nor send a key", async () => {
  const { app, key } = fixture();
  const { key: secret } = await key("write");
  const origin = "https://shop.example.test";
  const preflight = await request(app)
    .options(base + "/restock-signups")
    .set("Origin", origin)
    .set("Access-Control-Request-Method", "POST")
    .set("Access-Control-Request-Headers", "authorization, content-type");
  // The preflight fails: no Authorization header may be sent cross-origin.
  assert.equal(preflight.status, 401);
  const answers = [
    preflight,
    await request(app)
      .get(base)
      .set("Origin", origin)
      .set("Authorization", "Bearer " + secret),
    await request(app).get(base).set("Origin", origin),
    await request(app)
      .post(base + "/restock-signups")
      .set("Origin", origin)
      .set("Authorization", "Bearer " + secret)
      .send(signupOf()),
  ];
  for (const answer of answers) {
    for (const name of Object.keys(answer.headers))
      assert.doesNotMatch(name, /^access-control-/i);
    assert.equal(answer.get("cache-control"), "no-store");
    assert.equal(answer.get("x-content-type-options"), "nosniff");
    assert.equal(answer.get("x-robots-tag"), "noindex, nofollow");
    assert.match(answer.get("content-security-policy"), /default-src 'none'/);
    assert.equal(answer.get("set-cookie"), undefined);
  }
});

test("bodies are limited, strictly validated, and never echoed", async () => {
  const { app, key, post, get, d } = fixture();
  const { key: secret } = await key("write");
  const marker = "zq" + randomBytes(6).toString("hex");
  // Over the 4 kB body limit: refused before the API, nothing stored.
  const big = await post("/restock-signups", secret, {
    ...signupOf(),
    locale: "en",
    padding: marker + "x".repeat(5000),
  });
  assert.equal(big.status, 413);
  assert.ok(!big.text.includes(marker));
  // Malformed JSON, a non-JSON body, an array, and unknown fields.
  const raw = (body, type = "application/json") =>
    request(app)
      .post(base + "/restock-signups")
      .set("Authorization", "Bearer " + secret)
      .set("Content-Type", type)
      .send(body);
  const answers = [
    big,
    await raw('{"variantId":"43","email":"' + marker + "@example.test"),
    await raw("variantId=43&email=" + marker + "@example.test", "text/plain"),
    await raw(
      "variantId=43&confirmed=true&email=" + inbox,
      "application/x-www-form-urlencoded",
    ),
    await raw(JSON.stringify([signupOf()])),
    await post("/restock-signups", secret, {
      ...signupOf(),
      [marker]: true,
    }),
    await post("/restock-signups", secret, signupOf(marker + "@@example")),
    await post("/restock-signups", secret, {
      ...signupOf(),
      variantId: marker,
    }),
    await post("/restock-signups", secret, {
      ...signupOf(),
      email: "a".repeat(250) + "@example.test",
    }),
    await post("/restock-signups", secret, {
      ...signupOf(),
      requestedUnits: 2,
    }),
    await post("/restock-signups/withdraw", secret, { receipt: marker }),
    await get("/variants?ids=" + marker, secret),
    await get("/variants?ids=42,42", secret),
    await get(
      "/variants?ids=" +
        Array(51)
          .fill(0)
          .map((_, n) => n + 1),
      secret,
    ),
    await get("/variants", secret),
    await get("/variants?ids=42&" + marker + "=1", secret),
    await get("/products/" + marker, secret),
    await get("/products/gid://shopify/Product/77", secret),
    await get("/offers?limit=0", secret),
    await get("/offers?limit=101", secret),
    await get("/offers?after=" + marker, secret),
    await get("/waitlist?limit=" + marker, secret),
  ];
  for (const answer of answers.slice(1)) {
    assert.ok([400, 404].includes(answer.status), String(answer.status));
    // Error bodies are a fixed code. Nothing the caller sent comes back.
    assert.ok(!answer.text.includes(marker));
    // Malformed JSON is refused by the app's body parser, before the API,
    // with a plain "Bad Request". Everything else is a JSON error code.
    if (answer === answers[1]) assert.equal(answer.text, "Bad Request");
    else assert.deepEqual(Object.keys(answer.body), ["error"]);
  }
  assert.equal(d.one("select count(*) n from alerts").n, 0);
});

// Everything in an answer that may differ between two requests without
// saying anything about the address.
function shape(answer) {
  const headers = { ...answer.headers };
  for (const name of ["date", "etag", "ratelimit"]) {
    assert.ok(headers[name], name);
    delete headers[name];
  }
  const body = { ...answer.body };
  assert.match(body.receipt, /^[A-Za-z0-9_-]{43}$/);
  body.receipt = "";
  return { status: answer.status, headers, body, length: answer.text.length };
}

test("a signup answers identically for a new, a known, a withdrawn and a suppressed address", async () => {
  const { key, post, get, d } = fixture();
  const { key: secret } = await key("write");
  const signup = () => post("/restock-signups", secret, signupOf());
  const seen = [];
  const receipts = [];
  const record = async (label) => {
    const started = Date.now();
    const answer = await signup();
    assert.ok(Date.now() - started >= 45, label);
    seen.push([label, shape(answer)]);
    receipts.push(answer.body.receipt);
    return answer.body.receipt;
  };
  const first = await record("new");
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  await record("already subscribed");
  await record("already subscribed again");
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  // Withdrawn by the buyer, then asked for again.
  await post("/restock-signups/withdraw", secret, { receipt: first }).expect(
    202,
  );
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  await record("withdrawn");
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  // Already notified once: the request is renewed.
  d.run("update alerts set sent=?", Date.now() - 60000);
  await record("notified earlier");
  // Suppressed after a hard bounce: nothing new is stored.
  const { code } = d.one("select code from alerts");
  d.run("update alerts set sent=?", Date.now() - 60000);
  d.run(
    "INSERT INTO mail_jobs(shop,job,kind,alert_code,delay_key,state,started,updated,attempts) VALUES(?,?,?,?,?,?,?,?,?)",
    shop,
    "job-1",
    "restock",
    code,
    null,
    "bounced",
    Date.now(),
    Date.now(),
    1,
  );
  const before = JSON.stringify(d.all("select * from alerts"));
  await record("suppressed");
  assert.equal(JSON.stringify(d.all("select * from alerts")), before);
  // Five recent requests from one address: quietly ignored, same answer.
  d.run("delete from mail_jobs");
  d.run("update alerts set sent=null");
  await record("known again");

  const [, expected] = seen[0];
  assert.equal(expected.status, 202);
  assert.deepEqual(Object.keys(expected.body), ["accepted", "receipt"]);
  for (const [label, got] of seen) assert.deepEqual(got, expected, label);
  // No receipt repeats, so a receipt says nothing about an earlier request.
  assert.equal(new Set(receipts).size, receipts.length);
  // The read endpoints give counts only.
  const waitlist = (await get("/waitlist", secret).expect(200)).text;
  const variants = (await get("/variants?ids=43", secret).expect(200)).text;
  const product = (await get("/products/78", secret).expect(200)).text;
  for (const text of [waitlist, variants, product]) {
    assert.ok(!text.includes(inbox));
    assert.ok(!text.includes("@"));
    for (const receipt of receipts) assert.ok(!text.includes(receipt));
  }
});

test("withdrawal answers identically for a live, a used and an unknown receipt", async () => {
  const { key, post } = fixture();
  const { key: secret } = await key("write");
  const { body } = await post("/restock-signups", secret, signupOf()).expect(
    202,
  );
  const answers = [];
  for (const receipt of [body.receipt, body.receipt, "Z".repeat(43)]) {
    const started = Date.now();
    const answer = await post("/restock-signups/withdraw", secret, { receipt });
    assert.ok(Date.now() - started >= 45);
    const headers = { ...answer.headers };
    for (const name of ["date", "ratelimit"]) delete headers[name];
    answers.push({ status: answer.status, text: answer.text, headers });
  }
  assert.equal(answers[0].status, 202);
  assert.equal(answers[0].text, '{"accepted":true}');
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], answers[0]);
});

test("the store's hourly signup quota answers 429 with Retry-After for every address alike", async () => {
  const { key, post, d } = fixture();
  const { key: secret } = await key("write");
  await post("/restock-signups", secret, signupOf()).expect(202);
  // 499 more requests in the last hour, for other variants.
  const now = Date.now();
  for (let n = 0; n < 499; n++) {
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://test.invalid/p',0,'DENY',0,1,?,0)`,
      shop,
      String(9000 + n),
      "gid://shopify/Product/" + (9000 + n),
    );
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
      shop,
      String(9000 + n),
      "r" + n,
      "sealed",
      "c" + n,
      now,
    );
  }
  // The address that is already enrolled gets the same refusal as a new one.
  const full = await post("/restock-signups", secret, signupOf());
  assert.equal(full.status, 429);
  assert.deepEqual(full.body, { error: "rate_limited" });
  assert.equal(full.get("retry-after"), "60");
});

test("failed authentications are limited per caller address, and a forged header does not help", async () => {
  // As deployed today: Express trusts no proxy, so the address is the peer.
  const { app, key, get } = fixture();
  const { key: secret } = await key("read");
  let last;
  for (let n = 0; n < 31; n++)
    last = await request(app)
      .get(base)
      // A different key identifier and a different claimed address each time.
      .set("X-Forwarded-For", "198.51.100." + n)
      .set("Forwarded", "for=198.51.100." + n)
      .set("X-Real-IP", "198.51.100." + n)
      .set(
        "Authorization",
        "Bearer " + fakeKey(randomBytes(12).toString("base64url")),
      );
  assert.equal(last.status, 429);
  assert.deepEqual(last.body, { error: "rate_limited" });
  assert.ok(Number(last.get("retry-after")) > 0);
  assert.match(last.get("ratelimit"), /limit=30, remaining=0/);
  assert.equal(last.get("www-authenticate"), undefined);
  // Requests without any key count against the same budget.
  assert.equal((await request(app).get(base)).status, 429);
  // The peer is shared by every caller here, so a valid key is not locked out.
  await get("", secret).expect(200);

  // With a trusted proxy the address is the caller's own. Over its budget
  // it is refused before its key is looked at, valid or not.
  const strict = fixture();
  const good = (await strict.key("read")).key;
  const router = express.Router();
  features[0].feature.routes(router, {
    d: strict.d,
    env: strict.env,
    v: vault(Buffer.from(strict.env.DATA_KEY, "base64")),
    permitted: () => true,
    accepted: () => true,
  });
  const proxied = express().set("trust proxy", 1).use(router);
  const from = (address, authorization) =>
    request(proxied)
      .get("/v1")
      .set("X-Forwarded-For", address)
      .set("Authorization", "Bearer " + authorization);
  await from("203.0.113.7", good).expect(200);
  for (let n = 0; n < 30; n++)
    // The left part is whatever the client claims. Only the entry the
    // trusted proxy appended (the last one) identifies the caller.
    assert.equal(
      (
        await from(
          "198.51.100." + n + ", 203.0.113.7",
          fakeKey(randomBytes(12).toString("base64url")),
        )
      ).status,
      401,
    );
  const blocked = await from("192.0.2.1, 203.0.113.7", good);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.get("retry-after")) > 0);
  // Another address is unaffected, and valid requests never use up a budget.
  for (let n = 0; n < 40; n++) await from("203.0.113.8", good).expect(200);
  await from("203.0.113.8", fakeKey()).expect(401);
});

test("a failed authentication never locks out the key it names", async () => {
  const { key, get } = fixture();
  const real = await key("read");
  const wrong = fakeKey(real.id, "B".repeat(43));
  let last;
  for (let n = 0; n < 31; n++) last = await get("", wrong);
  assert.equal(last.status, 429);
  // The owner of the key is not affected by someone guessing its secret.
  await get("", real.key).expect(200);
});

test("nothing a caller sends, and no key, address or receipt, is ever logged", async (t) => {
  const lines = [];
  for (const method of ["log", "info", "warn", "error", "debug"])
    t.mock.method(console, method, (...parts) => lines.push(parts.join(" ")));
  const { key, get, post, d } = fixture();
  const read = (await key("read")).key;
  const write = (await key("write")).key;
  const { body } = await post("/restock-signups", write, signupOf()).expect(
    202,
  );
  await post("/restock-signups", read, signupOf()).expect(403);
  await post("/restock-signups", write, { ...signupOf(), extra: 1 }).expect(
    400,
  );
  await post("/restock-signups/withdraw", write, {
    receipt: body.receipt,
  }).expect(202);
  await get("/variants?ids=nope", read).expect(400);
  await get("", fakeKey()).expect(401);
  await get("?key=" + read, "nonsense").expect(401);
  // An unexpected failure is reported by its class name only.
  d.run("alter table public_api_keys rename to public_api_keys_gone");
  const broken = await get("", read);
  assert.equal(broken.status, 500);
  assert.deepEqual(broken.body, { error: "internal" });
  d.run("alter table public_api_keys_gone rename to public_api_keys");
  assert.ok(lines.some((line) => line.startsWith("Public API failed ")));
  const output = lines.join("\n");
  for (const secret of [
    read,
    write,
    read.split(".")[1],
    write.split(".")[1],
    body.receipt,
    inbox,
    "nope",
  ])
    assert.ok(!output.includes(secret));
});

test("the gates hold through the real staging configuration", async (t) => {
  fakeShopify(t);
  const { signingGate, acceptanceReview } = await import("../../agreement.js");
  const { createKey } = await import("./keys.js");
  const qa = "themelizard.myshopify.com";
  const env = {
    NODE_ENV: "staging",
    ACCEPTANCE_MODE: "test",
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_PUBLIC_API: "1",
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const { app, d } = build(env, () => ({}), { features });
  for (const name of [qa, shop])
    d.run(
      "insert into stores(shop,token) values(?,?)",
      name,
      v.seal(name, { accessToken: "offline", expires: Date.now() + 3600000 }),
    );
  const permitted = createKey(d, qa, "QA", "read", Date.now()).key;
  const outside = createKey(d, shop, "Elsewhere", "read", Date.now()).key;
  const call = (secret) =>
    request(app)
      .get(base)
      .set("Authorization", "Bearer " + secret);
  // A real key of a shop this environment does not serve looks unknown.
  await call(outside).expect(401, { error: "unauthorized" });
  // The permitted shop has not accepted the agreement yet.
  await call(permitted).expect(403, { error: "agreement_required" });
  for (const path of ["/variants?ids=1", "/offers", "/waitlist"])
    await request(app)
      .get(base + path)
      .set("Authorization", "Bearer " + permitted)
      .expect(403, { error: "agreement_required" });
  await request(app)
    .post(base + "/restock-signups")
    .set("Authorization", "Bearer " + permitted)
    .send(signupOf())
    .expect(403, { error: "agreement_required" });
  await signingGate(env, d, v)
    .forShop(qa)
    .handle(
      qa,
      {
        owner: {
          id: "1",
          email: "owner@example.test",
          account_owner: true,
          email_verified: true,
        },
      },
      "agreementStart",
      {
        authorized: true,
        reviewedShop: qa,
        revision: acceptanceReview(true).revision,
      },
    );
  const ok = await call(permitted).expect(200);
  assert.equal(ok.body.shop, qa);
  await call(outside).expect(401);
});

test("the documentation states the limits the code enforces", async () => {
  const { limits } = await import("./index.js");
  const { keyLimit, revokedRetention } = await import("./keys.js");
  const doc = readFileSync(
    new URL("../../docs/api.md", import.meta.url),
    "utf8",
  );
  assert.ok(doc.includes("product.next"));
  assert.ok(doc.includes("/products/77?after=<cursor>"));
  assert.ok(doc.includes(limits.reads + " requests per minute"));
  assert.ok(doc.includes(limits.writes + " requests per minute"));
  assert.ok(
    doc.includes(limits.failures + " failed authentications per minute"),
  );
  assert.ok(doc.includes("at least " + limits.floor + " ms"));
  assert.ok(doc.includes("hold " + keyLimit + " active keys"));
  assert.ok(doc.includes("for " + revokedRetention / 86400000 + " days"));
  // Every route and every error code appears in the document.
  const source = readFileSync(new URL("./index.js", import.meta.url), "utf8");
  for (const [, path] of source.matchAll(/router\.(?:get|post)\(\s*"([^"]+)"/g))
    assert.ok(
      doc.includes(path.replace(":id", "{productId}")),
      "undocumented route " + path,
    );
  for (const [, code] of source.matchAll(/error: "([a-z_]+)"/g))
    assert.ok(doc.includes("`" + code + "`"), "undocumented code " + code);
  // No endpoint that lists or returns buyers is documented or routed.
  assert.doesNotMatch(
    source,
    /router\.\w+\(\s*"[^"]*(subscriber|buyer|email)/i,
  );
});

test("with double opt-in the answer says so, for every address alike, and nothing is enrolled", async () => {
  const both = (await loadFeatures(new URL("..", import.meta.url))).filter(
    ({ name }) => name === "public-api" || name === "signup",
  );
  const { key, post, d } = fixture({
    features: both,
    env: { FEATURE_SIGNUP: "1" },
  });
  const { key: secret } = await key("write");
  // With confirmation switched off the answer has no such field.
  d.run(
    "insert into signup_settings(shop,confirm,updated) values(?,'off',1)",
    shop,
  );
  const plain = await post("/restock-signups", secret, signupOf()).expect(202);
  assert.deepEqual(Object.keys(plain.body), ["accepted", "receipt"]);
  await post("/restock-signups/withdraw", secret, {
    receipt: plain.body.receipt,
  }).expect(202);
  // The default ("eu") holds a request whose country is unknown, and the
  // API passes no country, so it behaves like the strict setting here.
  d.run("update signup_settings set confirm='eu' where shop=?", shop);
  const seen = [];
  for (const label of ["new", "held already"]) {
    const answer = await post("/restock-signups", secret, signupOf());
    assert.equal(answer.status, 202, label);
    assert.deepEqual(Object.keys(answer.body), [
      "accepted",
      "receipt",
      "confirm",
    ]);
    assert.equal(answer.body.confirm, true);
    // The reference of the held request never leaves the server.
    assert.ok(!("confirmation" in answer.body));
    seen.push(shape(answer));
  }
  assert.deepEqual(seen[1], seen[0]);
  // Nothing is an alert until the buyer opens the emailed link.
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  assert.equal(d.one("select count(*) n from signup_pending").n, 1);
});

test("at a plan limit the API offers and accepts nothing new, like the storefront", async () => {
  const both = (await loadFeatures(new URL("..", import.meta.url))).filter(
    ({ name }) => name === "public-api" || name === "plans",
  );
  const { key, post, get, d } = fixture({
    features: both,
    env: { FEATURE_PLANS: "1" },
  });
  const { key: secret } = await key("write");
  // No verified plan yet: nothing is limited.
  let [shirt, mug] = (await get("/variants?ids=42,43", secret).expect(200)).body
    .variants;
  assert.deepEqual([shirt.mode, mug.mode], ["preorder", "alert"]);
  d.run(
    "insert into plans_state(shop,snapshot,checked) values(?,?,?)",
    shop,
    JSON.stringify({ limits: { orders: 0, alerts: 0 } }),
    // Verified just now: a snapshot older than a day never pauses a store.
    Date.now(),
  );
  [shirt, mug] = (
    await get("/variants?ids=42,43", secret).expect(200)
  ).body.variants;
  assert.equal(shirt.offer, null);
  assert.notEqual(shirt.mode, "preorder");
  assert.deepEqual(mug.waitlist, { enabled: false, open: false, count: 0 });
  assert.deepEqual((await get("/offers", secret).expect(200)).body.offers, []);
  assert.equal(
    (await get("/products/77", secret).expect(200)).body.product.preorderActive,
    false,
  );
  await post("/restock-signups", secret, signupOf()).expect(409, {
    error: "alert_unavailable",
  });
  assert.equal(d.one("select count(*) n from alerts").n, 0);
});
