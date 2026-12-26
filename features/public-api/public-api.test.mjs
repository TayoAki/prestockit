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

function fixture({ flag = "1", owner = true, env: extra = {} } = {}) {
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
  const { app, d, work } = build(env, () => api, { features });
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
