// Shared test fixture for features/support, features/milestones and
// features/switch. Builds the real app with a fake Shopify client and a
// recording mail transport. Nothing here reaches the network.
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";

export const shop = "demo.myshopify.com";
const all = await loadFeatures(new URL("..", import.meta.url));

// options.graphql(query, variables) may answer a Shopify Admin query with a
// data object. Unanswered queries outside the three the app always makes
// fail the test.
export function fixture(t, names, env = {}, options = {}) {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
  const calls = [];
  globalThis.fetch = async (url, { body }) => {
    if (new URL(url).hostname !== shop) throw Error("Unexpected request");
    const { query, variables } = JSON.parse(body);
    calls.push(query);
    const custom = await options.graphql?.(query, variables);
    if (custom) return Response.json({ data: custom });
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
  const features = all.filter(({ name }) => names.includes(name));
  const staff = {
    owner: true,
    scope: "read_inventory,write_products,write_purchase_options,read_orders",
    ...options.staff,
  };
  const sent = [];
  // Set mail.status or mail.fail to model a throttle or a lost response.
  const mail = { status: 200, fail: false };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token !== "t") throw Error("Invalid session token");
        return {
          sub: "1",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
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
              account_owner: staff.owner,
              email_verified: true,
            },
            associated_user_scope: staff.scope,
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
  const key = randomBytes(32);
  const { app, d, work } = build(
    {
      DB_PATH: ":memory:",
      DATA_KEY: key.toString("base64"),
      APP_URL: "https://test.invalid",
      SHOPIFY_API_KEY: "fixture",
      SHOPIFY_API_SECRET: "fixture",
      ...env,
    },
    () => api,
    {
      features,
      deliver: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
        if (mail.fail) throw Error("network");
        return {
          ok: mail.status === 200,
          status: mail.status,
          json: async () => ({ id: "provider-" + sent.length }),
        };
      },
    },
  );
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    vault(key).seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const admin = (body, token = "t") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("x-fixture", signed ? "signed" : "no")
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Event-Id", "e-" + randomBytes(6).toString("hex"))
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .send(payload);
  return { app, d, work, admin, hook, sent, mail, calls, features };
}

export function variant(d, id, fields = {}) {
  const row = {
    title: "Variant " + id,
    url: "https://demo.example/products/p-" + id,
    stock: 0,
    policy: "DENY",
    plan: null,
    eta: null,
    ...fields,
  };
  d.run(
    "insert into items(shop,id,title,url,stock,policy,plan,eta) values(?,?,?,?,?,?,?,?)",
    shop,
    String(id),
    row.title,
    row.url,
    row.stock,
    row.policy,
    row.plan,
    row.eta,
  );
}
