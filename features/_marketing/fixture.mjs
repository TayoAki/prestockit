// Test fixture shared by the klaviyo, omnisend and mailchimp tests. It builds
// the real app with a fake Shopify client, a fake Shopify GraphQL fetch and a
// recording provider transport. Nothing here can reach the network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { recipientDigest } from "../../alerts.js";
import { setTransport } from "./http.js";

export const shop = "demo.myshopify.com";
const all = await loadFeatures(new URL("..", import.meta.url));

// The signup feature's consent record (features/signup/core.js), as far as
// the consent adapter reads it. The marketing tests load only their own
// feature, so the fixture creates the table the signup feature would.
export const consentTable = `CREATE TABLE IF NOT EXISTS signup_profiles(
  shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
  code TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,
  name TEXT,consent TEXT,created INTEGER NOT NULL,ended INTEGER,
  consent_at INTEGER,PRIMARY KEY(shop,code))`;

// What the dashboard "load" action reads from Shopify.
function builtIn(query) {
  if (/webhookSubscriptions/.test(query))
    return {
      webhookSubscriptions: {
        nodes: [{ id: "1", uri: "https://test.invalid/hooks/inventory" }],
      },
    };
  if (/accessScopes/.test(query))
    return { currentAppInstallation: { accessScopes: [] } };
  if (/productVariants/.test(query))
    return { productVariants: { nodes: [], pageInfo: { hasNextPage: false } } };
  return null;
}

// respond(call) answers one provider request: { status, body?, headers? },
// or throws to simulate a network failure.
export function fixture(t, name, { flags = {}, respond, shopify } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ["FEATURE_" + name.toUpperCase()]: "1",
    ...flags,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (!["owner", "staff"].includes(token)) throw Error("Bad token");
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
            associated_user: {
              id: sessionToken === "owner" ? "1" : "2",
              email: sessionToken + "@example.test",
              account_owner: sessionToken === "owner",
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
  // Provider transport: record every call, answer from respond().
  const calls = [];
  const state = { respond: respond ?? (() => ({ status: 200, body: {} })) };
  const restore = setTransport(async (url, init) => {
    const call = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    const answer = await state.respond(call);
    return new Response(
      answer.body === undefined ? null : JSON.stringify(answer.body),
      { status: answer.status, headers: answer.headers },
    );
  });
  // Shopify Admin GraphQL: only the queries a test declares.
  const fetch = globalThis.fetch;
  const shopifyState = { handler: shopify ?? (() => null) };
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    const data =
      (await shopifyState.handler(query, variables)) ?? builtIn(query);
    if (data) return Response.json({ data });
    throw Error("Unexpected Shopify request");
  };
  t.after(() => {
    restore();
    globalThis.fetch = fetch;
  });
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));

  const { app, d, work } = build(env, () => api, {
    features: all.filter((feature) => feature.name === name),
  });
  // dirty=0: the worker has no catalog to sync, so it goes straight on.
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload, { signed = true } = {}) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + randomBytes(4).toString("hex"))
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  const recipient = (email) => recipientDigest(env.DATA_KEY, shop, email);
  let variants = 0;
  return {
    app,
    d,
    v,
    env,
    work,
    admin,
    hook,
    calls,
    lines,
    recipient,
    answer: (fn) => (state.respond = fn),
    shopify: (fn) => (shopifyState.handler = fn),
    load: async () => (await admin({ action: "load" }).expect(200)).body,
    // One sold-out variant with an open restock request.
    signup(email, { consent, created = Date.now() - 1000, id } = {}) {
      id ??= String(9000 + ++variants);
      d.run(
        `insert or ignore into items(shop,id,title,url,stock,product_gid,eta)
         values(?,?,?,?,0,?,?)`,
        shop,
        id,
        "Linen Shirt " + id,
        "https://demo.example/products/linen-shirt",
        "gid://shopify/Product/77",
        "2030-05-01",
      );
      const code = "v2-" + randomBytes(8).toString("hex");
      d.run(
        "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
        shop,
        id,
        recipient(email),
        v.seal(shop, email),
        code,
        created,
      );
      if (consent) this.consent(email, consent === true ? created : consent);
      return { id, code };
    },
    // A consent record as the signup feature writes it. "withdrawn" is what
    // a withdrawal leaves behind there: no record.
    consent(email, at = Date.now() - 1000, state = "subscribed") {
      d.run(consentTable);
      d.run(
        "delete from signup_profiles where shop=? and recipient=?",
        shop,
        recipient(email),
      );
      if (state === "subscribed")
        d.run(
          "insert into signup_profiles(shop,code,id,recipient,consent,created,consent_at) values(?,?,'0',?,?,?,?)",
          shop,
          "consent-" + randomBytes(8).toString("hex"),
          recipient(email),
          v.seal(shop, { at, source: "storefront_signup_form" }),
          at,
          at,
        );
    },
  };
}
