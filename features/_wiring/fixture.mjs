// Test support for the cross-feature tests in this directory: one built app
// with several real features switched on at once, one fake Shopify that all
// of them read, and fake mail. Nothing here reaches the network.
//
// The fake order book is the cancellation feature's (features/cancellation/
// fixture.mjs): cancelling, editing and refunding change the same orders
// that the other features' queries below read back.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";
import {
  customer,
  merchant,
  order,
  sessionToken,
  shop,
  shopify,
} from "../cancellation/fixture.mjs";

export { customer, merchant, order, sessionToken, shop };
export const buyer = merchant; // the one inbox a test build may mail
const all = await loadFeatures(new URL("..", import.meta.url));
export const featureNames = all.map(({ name }) => name);
export const flagOf = (name) =>
  all.find((item) => item.name === name).feature.flag;

const money = (cents, currency) => ({
  amount: (cents / 100).toFixed(2),
  currencyCode: currency,
});
const both = (cents, currency) => ({
  shopMoney: money(cents, currency),
  presentmentMoney: money(cents, currency),
});

// What the other features ask Shopify about an order, answered from the
// shared order book. o.deposit = { schedule, mandate } marks an order sold
// with a deposit. A line's variant is line.variant (numeric ID).
function responders(fake, state) {
  const find = (gid) => fake.store.get(String(gid).split("/").pop());
  const gid = (o) => "gid://shopify/Order/" + o.id;
  const sum = (o, kind) =>
    o.transactions.reduce(
      (total, tx) =>
        tx.status === "SUCCESS" &&
        (tx.kind === "REFUND") === (kind === "REFUND")
          ? total + tx.amount
          : total,
      0,
    );
  const total = (o) => fake.total(o);
  const lines = (o, map) => ({
    nodes: o.lines.map(map),
    pageInfo: { hasNextPage: false, endCursor: null },
  });
  const plan = (l) =>
    l.sellingPlan && {
      sellingPlanId: l.sellingPlan.sellingPlanId,
      name: l.sellingPlan.name,
    };
  return {
    OrderMailOrder: ({ id }) => {
      const o = find(id);
      return {
        shop: { name: "Demo Store" },
        order: o && {
          id: gid(o),
          name: o.name,
          email: state.email,
          test: o.test,
          cancelledAt: o.cancelledAt,
          customerLocale: state.locale,
          totalReceivedSet: {
            presentmentMoney: money(sum(o, "SALE"), o.currency),
          },
          totalOutstandingSet: {
            presentmentMoney: money(
              Math.max(0, total(o) - fake.net(o)),
              o.currency,
            ),
          },
          lineItems: lines(o, (l) => ({
            name: l.name,
            currentQuantity: l.currentQuantity,
            sellingPlan: plan(l),
          })),
        },
      };
    },
    QuantityCapsOrder: ({ id }) => {
      const o = find(id);
      return {
        order: o && {
          id: gid(o),
          createdAt: new Date(state.placed).toISOString(),
          cancelledAt: o.cancelledAt,
          lineItems: lines(o, (l) => ({
            currentQuantity: l.currentQuantity,
            variant: l.variant
              ? { id: "gid://shopify/ProductVariant/" + l.variant }
              : null,
            sellingPlan: plan(l),
          })),
        },
      };
    },
    QuantityCapsSweep: () => ({
      orders: { nodes: [], pageInfo: { hasNextPage: false } },
    }),
    QuantityCapsGuard: ({ id }) => ({
      productVariant: {
        id,
        inventoryPolicy: "CONTINUE",
        metafield: state.guards.has(id)
          ? { value: state.guards.get(id) }
          : null,
      },
    }),
    QuantityCapsSet: ({ metafields }) => {
      for (const field of metafields)
        state.guards.set(field.ownerId, field.value);
      return {
        metafieldsSet: {
          metafields: metafields.map(({ key, value }) => ({ key, value })),
          userErrors: [],
        },
      };
    },
    DepositsOrder: ({ id }) => {
      const o = find(id);
      const owed =
        o && (o.cancelledAt ? 0 : Math.max(0, total(o) - fake.net(o)));
      return {
        order: o && {
          id: gid(o),
          cancelledAt: o.cancelledAt,
          totalPriceSet: both(total(o), o.currency),
          totalReceivedSet: both(sum(o, "SALE"), o.currency),
          totalRefundedSet: both(sum(o, "REFUND"), o.currency),
          totalOutstandingSet: both(owed, o.currency),
          paymentTerms: o.deposit?.schedule
            ? {
                paymentSchedules: {
                  nodes: [
                    {
                      id: o.deposit.schedule,
                      dueAt: new Date(state.placed).toISOString(),
                      completedAt: owed ? null : "2026-12-26T10:00:00Z",
                    },
                  ],
                },
              }
            : null,
          lineItems: lines(o, (l) => ({
            currentQuantity: l.currentQuantity,
            sellingPlan: plan(l),
          })),
          transactions: o.transactions.map((tx) => ({
            id: tx.id,
            kind: tx.kind,
            status: tx.status,
            createdAt: new Date(state.placed).toISOString(),
            errorCode: null,
          })),
        },
      };
    },
    DepositsMandate: ({ id }) => ({
      order: {
        paymentCollectionDetails: {
          vaultedPaymentMethods: find(id)?.deposit?.mandate
            ? [{ id: find(id).deposit.mandate }]
            : [],
        },
      },
    }),
    // A balance charge. It lands as a new successful payment.
    DepositsCollect: ({ id }) => {
      const o = find(id);
      o.transactions.push({
        id: "gid://shopify/OrderTransaction/c" + o.transactions.length,
        kind: "SALE",
        status: "SUCCESS",
        gateway: "bogus",
        amount: Math.max(0, total(o) - fake.net(o)),
        parent: null,
      });
      return {
        orderCreateMandatePayment: {
          job: { id: "gid://shopify/Job/c1" },
          paymentReferenceId: "ref",
          userErrors: [],
        },
      };
    },
    FlowOrder: ({ id }) => {
      const o = find(id);
      return {
        order: o && {
          id: gid(o),
          createdAt: new Date(state.placed).toISOString(),
          cancelledAt: o.cancelledAt,
          cancelReason: o.cancelledAt ? "CUSTOMER" : null,
          lineItems: lines(o, (l) => ({
            quantity: l.quantity,
            sellingPlan: plan(l),
          })),
        },
      };
    },
    FlowTrigger: (variables) => {
      state.triggers.push(variables);
      return { flowTriggerReceive: { userErrors: [] } };
    },
    KlaviyoOrder: ({ id }) => {
      const o = find(id);
      return {
        order: o && {
          id: gid(o),
          name: o.name,
          email: state.email,
          phone: null,
          test: o.test,
          cancelledAt: o.cancelledAt,
          createdAt: new Date(state.placed).toISOString(),
          currencyCode: o.currency,
          lineItems: {
            nodes: o.lines.map((l) => ({
              title: l.name,
              quantity: l.quantity,
              sellingPlan: plan(l),
              variant: l.variant
                ? { id: "gid://shopify/ProductVariant/" + l.variant }
                : null,
              product: {
                id: "gid://shopify/Product/9",
                onlineStoreUrl: "https://" + shop + "/products/lamp",
              },
              originalUnitPriceSet: {
                shopMoney: { amount: (l.price / 100).toFixed(2) },
              },
            })),
          },
        },
      };
    },
    // billing.js and the dashboard load.
    Store: () => ({ shop: { id: "gid://shopify/Shop/1" } }),
  };
}

// names: the features to load (their flags are switched on unless env says
// otherwise). orders: the order book. options: as the cancellation fake
// takes them, plus env, and http: { "host.name": (url, init) => Response }
// for any other outbound request.
export function wired(t, names, orders = [], options = {}) {
  for (const name of names) assert.ok(featureNames.includes(name), name);
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    CANCELLATION_POLL_MS: "0",
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "PreStockIt <mail@example.test>",
    QA_INBOX: buyer,
    ...Object.fromEntries(names.map((name) => [flagOf(name), "1"])),
    ...options.env,
  };
  const fake = shopify(orders, options);
  const state = {
    email: buyer,
    locale: "en-US",
    placed: Date.now() - 60000,
    guards: new Map(),
    triggers: [],
    unexpected: [],
  };
  const answers = { ...responders(fake, state), ...options.shopify };
  const mail = [];
  const requests = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, init = {}) => {
    const { hostname } = new URL(url);
    if (hostname === shop) {
      const { query, variables } = JSON.parse(init.body);
      const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
      if (answers[name]) {
        requests.push({ name, variables });
        return Response.json({ data: await answers[name](variables, query) });
      }
      try {
        return await fake.fetch(url, init);
      } catch {
        // A feature's own worker step that no test here is about.
        state.unexpected.push(name);
        return new Response("", { status: 500 });
      }
    }
    if (hostname === "api.resend.com") {
      mail.push(JSON.parse(init.body));
      return Response.json({ id: "mail-" + mail.length });
    }
    const handler = options.http?.[hostname];
    if (!handler) throw Error("Unexpected request to " + hostname);
    return handler(url, init);
  };
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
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
              account_owner: true,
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
  // Feature mail (ctx.mail.send) and built-in mail land in the same list.
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail.push(JSON.parse(init.body));
    return Response.json({ id: "mail-" + mail.length });
  };
  const { app, d, work } = build(env, () => api, {
    features: all.filter(({ name }) => names.includes(name)),
    deliver,
  });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  // Selling plan 501 was created by this app. Plan 999 belongs to another.
  d.run("insert into plans(shop,plan) values(?,'501')", shop);
  let event = 0;
  const hook = (topic, payload) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + ++event)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", "signed")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(payload));
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  const proxy = (path, body) =>
    request(app)
      .post("/proxy/" + path + "?shop=" + shop + "&signature=good")
      .send(body);
  return {
    app,
    d,
    v,
    env,
    work,
    fake,
    state,
    mail,
    lines,
    requests,
    hook,
    admin,
    proxy,
    count: (name) =>
      fake.count(name) + requests.filter((r) => r.name === name).length,
  };
}
