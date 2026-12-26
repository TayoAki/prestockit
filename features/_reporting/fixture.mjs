// Shared test fixture for the reporting features (digests, attribution,
// waitlist-import, subscribers). The loader skips directories that start
// with "_", so this is never treated as a feature. Nothing here reaches the
// network: Shopify, Resend and the session exchange are all faked.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { recipientDigest } from "../../alerts.js";

export const shop = "demo-reporting.myshopify.com";
export const ownerEmail = "owner@example.test";
const all = await loadFeatures(new URL("..", import.meta.url));

export function silence(t) {
  const lines = [];
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  return lines;
}

// names: the feature directories under test. flags: env overrides.
// orders(query, variables): optional fake for Shopify order queries.
export function fixture(t, names, { flags = {}, orders, extra = {} } = {}) {
  const lines = silence(t);
  const features = all.filter(({ name }) => names.includes(name));
  assert.equal(features.length, names.length);
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "PreStockIt <mail@example.test>",
    QA_INBOX: ownerEmail,
    ...Object.fromEntries(
      features.map(({ feature }) => [feature.flag, "1"]).filter(([k]) => k),
    ),
    ...flags,
    ...extra,
  };
  const key = Buffer.from(env.DATA_KEY, "base64");
  const v = vault(key);
  const owner = {
    id: "1",
    email: ownerEmail,
    account_owner: true,
    email_verified: true,
  };
  // Tokens: owner (everything), staff (edits and reports, not the owner),
  // viewer (cannot edit or read orders), forged.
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
          accessToken: "online-secret",
          onlineAccessInfo: {
            associated_user: sessionToken === "owner" ? owner : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: {
      validateHmac: async (query) => query.get("signature") === "good",
    },
  };
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const shopify = [];
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    shopify.push(query);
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
    if (/\borders\(/.test(query) || /\border\(/.test(query)) {
      if (!orders) throw Error("Unexpected order request");
      return Response.json({ data: await orders(query, variables) });
    }
    throw Error("Unexpected Shopify request");
  };
  // Every outbound email lands here instead of Resend.
  const sent = [];
  let mailStatus = 200;
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    sent.push({
      ...JSON.parse(init.body),
      idempotency: init.headers["Idempotency-Key"],
    });
    if (mailStatus !== 200) return new Response("{}", { status: mailStatus });
    return Response.json({ id: "mail-" + randomUUID() });
  };
  const { app, d, work } = build(env, () => api, { features, deliver });
  // dirty=0: the worker must not start a catalog sync against the fake shop.
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      // Far ahead, so tests that move the clock never trigger a refresh.
      expires: Date.now() + 3650 * 86400000,
    }),
  );
  const admin = (action, token = "owner", rest = {}) => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send({ action, ...rest });
  };
  let events = 0;
  const hook = (topic, payload, { signed = true, event } = {}) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", event ?? "event-" + ++events)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(payload));
  // A sold-out, published variant that can take restock requests.
  const item = (id, title = "Item " + id, stock = 0) =>
    d.run(
      "insert into items(shop,id,title,url,stock,policy) values(?,?,?,?,?,'DENY')",
      shop,
      id,
      title,
      "https://" + shop + "/products/p" + id,
      stock,
    );
  const digest = (email) => recipientDigest(env.DATA_KEY, shop, email);
  // A restock request written the way alerts.js writes it.
  const alert = (id, email, { created = Date.now(), sent = null } = {}) => {
    const code = "v2-" + randomUUID();
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,sent) values(?,?,?,?,?,?,?)",
      shop,
      id,
      digest(email),
      sent ? "" : v.seal(shop, email),
      code,
      created,
      sent,
    );
    return code;
  };
  return {
    app,
    d,
    v,
    env,
    work,
    admin,
    hook,
    item,
    alert,
    digest,
    sent,
    shopify,
    lines,
    failMail: (status) => (mailStatus = status),
  };
}
