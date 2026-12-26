// Test support: a built app with a fake Shopify Admin API and a fake mail
// provider. Nothing here reaches the network.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";

export const shop = "demo.myshopify.com";
export const merchant = "merchant@example.test";
export const customer = "gid://shopify/Customer/7";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "cancellation",
);

const cents = (value) => Math.round(Number(value) * 100);
const bag = (value, currency) => ({
  presentmentMoney: {
    amount: (value / 100).toFixed(2),
    currencyCode: currency,
  },
});

// One fake order. lines: [{ n, title, price, quantity, plan?, fulfilled? }].
// paid defaults to the whole total on one card payment.
export function order(id, lines, options = {}) {
  const total = lines.reduce((sum, l) => sum + cents(l.price) * l.quantity, 0);
  const paid = options.paid === undefined ? total : cents(options.paid);
  return {
    id: String(id),
    name: options.name ?? "#" + id,
    test: options.test ?? true,
    cancelledAt: options.cancelledAt ?? null,
    customer: "customer" in options ? options.customer : customer,
    currency: options.currency ?? "EUR",
    lines: lines.map((l) => ({
      id: "gid://shopify/LineItem/" + l.n,
      name: l.title,
      quantity: l.quantity,
      currentQuantity: l.quantity,
      unfulfilledQuantity: l.quantity - (l.fulfilled ?? 0),
      price: cents(l.price),
      sellingPlan: l.plan
        ? {
            sellingPlanId: "gid://shopify/SellingPlan/" + l.plan,
            name: "Preorder · ships 2027-03-01",
          }
        : null,
    })),
    transactions: paid
      ? [
          {
            id: "gid://shopify/OrderTransaction/" + id + "1",
            kind: "SALE",
            status: "SUCCESS",
            gateway: "bogus",
            amount: paid,
            parent: null,
          },
        ]
      : [],
  };
}

// faults: { [operation]: "lost" | "dropped" | "refused" | "denied" | "errored" | "failed" }
//   lost     the mutation is applied, the answer is a 502
//   dropped  the mutation is not applied, the answer is a 502
//   refused  userErrors, nothing applied
//   denied   ACCESS_DENIED at the GraphQL level, nothing applied
//   errored  the mutation is applied, the answer is an HTTP 200 with a
//            GraphQL-level INTERNAL_SERVER_ERROR
//   failed   the same answer, nothing applied
// options.afterCommit(order, refund): runs right after an edit is committed,
//   to play someone else changing the order before the next read.
// options.autoRefund: committing an edit refunds the difference by itself.
// options.slowJob: the cancel job stays unfinished until finishJobs().
export function shopify(orders, options = {}) {
  const store = new Map(orders.map((o) => [o.id, o]));
  const calls = [];
  const faults = { ...options.faults };
  const edits = new Map();
  const refundKeys = new Map();
  const jobs = new Map();
  const total = (o) =>
    o.lines.reduce((sum, l) => sum + l.price * l.currentQuantity, 0);
  const net = (o) =>
    o.transactions.reduce(
      (sum, tx) =>
        tx.status !== "SUCCESS"
          ? sum
          : tx.kind === "REFUND"
            ? sum - tx.amount
            : sum + tx.amount,
      0,
    );
  const refund = (o, parent, value, status = "SUCCESS") =>
    o.transactions.push({
      id: "gid://shopify/OrderTransaction/r" + o.transactions.length,
      kind: "REFUND",
      status,
      gateway: "bogus",
      amount: value,
      parent,
    });
  const cancelNow = (o) => {
    o.cancelledAt = "2026-12-26T10:00:00Z";
    const paid = net(o);
    if (paid > 0) refund(o, o.transactions[0].id, paid);
  };
  const find = (gid) => store.get(String(gid).split("/").pop());
  const view = (o) =>
    o && {
      id: "gid://shopify/Order/" + o.id,
      name: o.name,
      test: o.test,
      cancelledAt: o.cancelledAt,
      taxesIncluded: true,
      presentmentCurrencyCode: o.currency,
      createdAt: o.createdAt,
      netPaymentSet: bag(net(o), o.currency),
      currentTotalPriceSet: bag(total(o), o.currency),
      transactions: o.transactions.map((tx) => ({
        id: tx.id,
        kind: tx.kind,
        status: tx.status,
        gateway: tx.gateway,
        amountSet: bag(tx.amount, o.currency),
        parentTransaction: tx.parent ? { id: tx.parent } : null,
      })),
      lineItems: {
        nodes: o.lines.map((l) => ({
          id: l.id,
          name: l.name,
          quantity: l.quantity,
          currentQuantity: l.currentQuantity,
          unfulfilledQuantity: l.unfulfilledQuantity,
          sellingPlan: l.sellingPlan,
          discountedUnitPriceAfterAllDiscountsSet: bag(l.price, o.currency),
          taxLines: [],
        })),
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
  const operations = {
    CancellationOrder: ({ id }) => ({
      shop: { name: "Demo Store" },
      order: view(find(id)),
    }),
    CancellationOwner: ({ id }) => {
      const o = find(id);
      return {
        order: o && {
          id: "gid://shopify/Order/" + o.id,
          customer: o.customer ? { id: o.customer } : null,
        },
      };
    },
    CancellationCancel: ({ orderId }) => {
      const o = find(orderId);
      const job = "gid://shopify/Job/" + (jobs.size + 1);
      jobs.set(job, { done: !options.slowJob, order: o });
      if (!options.slowJob && !options.jobFails) cancelNow(o);
      return {
        orderCancel: {
          job: { id: job, done: false },
          orderCancelUserErrors: [],
        },
      };
    },
    CancellationJob: ({ id }) => ({
      job: jobs.has(id) ? { id, done: jobs.get(id).done } : null,
    }),
    CancellationEditBegin: ({ id }) => {
      const o = find(id);
      const calc = "gid://shopify/CalculatedOrder/" + (edits.size + 1);
      edits.set(calc, { order: o, zero: new Set(), saved: false });
      return {
        orderEditBegin: {
          calculatedOrder: {
            id: calc,
            lineItems: {
              nodes: o.lines.map((l) => ({
                id: l.id.replace("LineItem", "CalculatedLineItem"),
                quantity: l.currentQuantity,
              })),
            },
          },
          userErrors: [],
        },
      };
    },
    CancellationEditQuantity: ({ id, line }) => {
      edits.get(id).zero.add(line.replace("CalculatedLineItem", "LineItem"));
      return {
        orderEditSetQuantity: { calculatedOrder: { id }, userErrors: [] },
      };
    },
    CancellationEditCommit: ({ id }) => {
      const edit = edits.get(id);
      if (edit.saved)
        return {
          orderEditCommit: { order: null, userErrors: [{ field: ["id"] }] },
        };
      edit.saved = true;
      const o = edit.order;
      for (const l of o.lines)
        if (edit.zero.has(l.id)) {
          l.currentQuantity = 0;
          l.unfulfilledQuantity = 0;
        }
      const over = net(o) - total(o);
      if (options.autoRefund && over > 0) refund(o, o.transactions[0].id, over);
      options.afterCommit?.(o, (value, status) =>
        refund(o, o.transactions[0].id, value, status),
      );
      return {
        orderEditCommit: {
          order: { id: "gid://shopify/Order/" + o.id },
          userErrors: [],
        },
      };
    },
    CancellationRefund: ({ input }, query) => {
      const key = /@idempotent\(key:"([^"]+)"\)/.exec(query)[1];
      if (!refundKeys.has(key)) {
        refundKeys.set(key, JSON.stringify(input));
        const o = find(input.orderId);
        for (const tx of input.transactions)
          refund(
            o,
            tx.parentId,
            cents(tx.amount),
            options.pendingRefund ? "PENDING" : "SUCCESS",
          );
      } else assert.equal(refundKeys.get(key), JSON.stringify(input));
      return {
        refundCreate: {
          refund: { id: "gid://shopify/Refund/1" },
          userErrors: [],
        },
      };
    },
    CancellationShop: () => ({
      shop: { name: "Demo Store", contactEmail: merchant },
    }),
    CancellationLocale: () => ({
      shopLocales: [{ locale: options.locale ?? "en", primary: true }],
    }),
  };
  const refusals = {
    CancellationCancel: {
      orderCancel: { job: null, orderCancelUserErrors: [{ code: "INVALID" }] },
    },
    CancellationEditBegin: {
      orderEditBegin: { calculatedOrder: null, userErrors: [{ field: [] }] },
    },
    CancellationEditCommit: {
      orderEditCommit: { order: null, userErrors: [{ field: [] }] },
    },
    CancellationRefund: {
      refundCreate: { refund: null, userErrors: [{ field: [] }] },
    },
  };
  // The merchant's cancellation is the same orderCancel with a chosen reason.
  operations.CancellationCancelStaff = operations.CancellationCancel;
  refusals.CancellationCancelStaff = refusals.CancellationCancel;
  async function fetch(url, { body }) {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    if (!operations[name]) {
      // The built-in worker steps. They are not under test here.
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
    }
    calls.push({ name, variables, query });
    if (options.down) return new Response("", { status: 400 });
    const fault = faults[name];
    if (fault === "dropped") return new Response("", { status: 502 });
    if (fault === "denied")
      return Response.json({
        errors: [{ extensions: { code: "ACCESS_DENIED" } }],
      });
    if (fault === "refused") return Response.json({ data: refusals[name] });
    const internal = () =>
      Response.json({
        errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }],
      });
    if (fault === "failed") return internal();
    const data = operations[name](variables, query);
    if (fault === "lost") return new Response("", { status: 502 });
    if (fault === "errored") return internal();
    return Response.json({ data });
  }
  return {
    fetch,
    calls,
    faults,
    options,
    store,
    net,
    total,
    count: (name) => calls.filter((call) => call.name === name).length,
    finishJobs() {
      for (const job of jobs.values())
        if (!job.done) {
          job.done = true;
          if (!options.jobFails) cancelNow(job.order);
        }
    },
  };
}

// A Shopify customer account session token, signed like the real ones.
export function sessionToken(claims = {}, secret = "fixture") {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: claims.alg ?? "HS256", typ: "JWT" });
  const { alg, ...rest } = claims;
  const body = encode({
    dest: shop,
    aud: "fixture",
    exp: now + 300,
    nbf: now - 5,
    iat: now,
    jti: "nonce",
    sub: customer,
    ...rest,
  });
  return (
    head +
    "." +
    body +
    "." +
    createHmac("sha256", secret)
      .update(head + "." + body)
      .digest("base64url")
  );
}

export function fixture(t, orders, options = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_CANCELLATION: "1",
    CANCELLATION_POLL_MS: "0",
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "PreStockIt <mail@example.test>",
    QA_INBOX: merchant,
    ...options.env,
  };
  const fake = shopify(orders, options);
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = fake.fetch;
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const roles =
    options.scope ?? "write_products,write_purchase_options,read_orders";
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
            associated_user_scope: "read_inventory," + roles,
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
  const mail = [];
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail.push(JSON.parse(init.body));
    return Response.json({ id: "mail-" + mail.length });
  };
  const { app, d, work } = build(env, () => api, { features, deliver });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  // Selling plan 501 was created by this app. Plan 999 belongs to another.
  d.run("insert into plans(shop,plan) values(?,'501')", shop);
  const ctx = { d, env };
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + topic)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  const account = (path, orderId, token = sessionToken()) => {
    const call = request(app).post("/f/cancellation/account/" + path);
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(
      orderId === undefined
        ? {}
        : { orderId: "gid://shopify/Order/" + orderId },
    );
  };
  const row = (id) =>
    d.one(
      "select * from cancellation_requests where shop=? and order_id=?",
      shop,
      String(id),
    );
  return { app, d, v, work, env, ctx, fake, mail, lines, hook, account, row };
}
