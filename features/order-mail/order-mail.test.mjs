import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { verifyLink, signLink } from "../../feature-kit.js";
import { cancellation, manageLink } from "./manage.js";
import { confirmation, translations, localeOf } from "./copy.js";
import { readFileSync } from "node:fs";
import { digest, orderQuery, settle } from "./index.js";

const shop = "demo.myshopify.com";
const buyer = "buyer@example.test";
const orderId = "gid://shopify/Order/5001";
const link =
  "https://demo.myshopify.com/apps/stock-options/f/cancellation/m/5001.sig";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "order-mail",
);
const money = (amount, currencyCode = "USD") => ({
  presentmentMoney: { amount, currencyCode },
});

function sampleOrder(change = {}) {
  return {
    id: orderId,
    name: "#1001",
    email: buyer,
    test: true,
    cancelledAt: null,
    customerLocale: "en-US",
    totalReceivedSet: money("65.00"),
    totalOutstandingSet: money("0.00"),
    lineItems: {
      nodes: [
        {
          name: "Lamp · Brass",
          currentQuantity: 2,
          sellingPlan: {
            name: "Preorder · ships 2099-03-05",
            sellingPlanId: "gid://shopify/SellingPlan/2",
          },
          discountedTotalSet: money("40.00"),
        },
        {
          name: "Foreign plan",
          currentQuantity: 1,
          sellingPlan: {
            name: "Preorder · ships 2099-03-05",
            sellingPlanId: "gid://shopify/SellingPlan/3",
          },
          discountedTotalSet: money("5.00"),
        },
        {
          name: "Candle",
          currentQuantity: 1,
          sellingPlan: null,
          discountedTotalSet: money("20.00"),
        },
      ],
      pageInfo: { hasNextPage: false },
    },
    ...change,
  };
}

// Nothing here reaches the network: Shopify and Resend are both replaced.
function fixture(t, { flag = "1", extra = {}, manage = null } = {}) {
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "PreStockIt <mail@test.invalid>",
    QA_INBOX: buyer,
    ...(flag === null ? {} : { FEATURE_ORDER_MAIL: flag }),
    ...extra,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const api = {
    session: {
      decodeSessionToken: async () => {
        throw Error("No session in this test");
      },
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async () => false },
  };
  const state = {
    order: sampleOrder(),
    reads: 0,
    sent: [],
    provider: () => Response.json({ id: "mail-1" }),
    shopify: null,
    linkCalls: [],
  };
  const original = { fetch: globalThis.fetch, load: cancellation.load };
  t.after(() => {
    globalThis.fetch = original.fetch;
    cancellation.load = original.load;
  });
  // The cancellation team's module is stubbed. null means "not installed".
  cancellation.load = async () =>
    manage && {
      flag: "FEATURE_CANCELLATION",
      manageLink: async (ctx, target, id) => {
        state.linkCalls.push([ctx.feature, target, id]);
        return typeof manage === "function" ? manage(ctx, target, id) : manage;
      },
    };
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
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
    if (/OrderMailOrder/.test(query)) {
      state.reads++;
      if (state.shopify) return state.shopify(variables);
      assert.equal(variables.id, orderId);
      return Response.json({
        data: { shop: { name: "Demo <Store>" }, order: state.order },
      });
    }
    throw Error("Unexpected Shopify request");
  };
  const { app, d, work } = build(env, () => api, {
    features,
    deliver: async (url, options) => {
      assert.equal(url, "https://api.resend.com/emails");
      state.sent.push(options);
      return state.provider();
    },
  });
  for (const name of [shop, "other.myshopify.com"])
    d.run(
      "insert into stores(shop,token) values(?,?)",
      name,
      v.seal(name, {
        accessToken: "offline-secret",
        refreshToken: "refresh",
        expires: Date.now() + 3600000,
      }),
    );
  d.run("insert into plans values(?,'2'),('other.myshopify.com','3')", shop);
  const hook = (topic, payload, { signed = true, event = "event-1" } = {}) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", event)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(payload));
  const paid = (options) =>
    hook(
      "orders/paid",
      {
        id: 5001,
        admin_graphql_api_id: orderId,
        email: buyer,
        customer: { id: 77, email: buyer },
        shipping_address: { address1: "1 Private Road" },
      },
      options,
    );
  const rows = () => d.all("select * from order_mail_jobs where shop=?", shop);
  // Make every queued row due again, as if the backoff had passed.
  const due = () => d.run("update order_mail_jobs set retry=0");
  const mail = (index = 0) => JSON.parse(state.sent[index].body);
  return { app, d, v, env, work, hook, paid, rows, due, mail, state, lines };
}

test("a paid preorder order sends one confirmation with items, date, charge and manage link", async (t) => {
  const x = fixture(t, {
    manage: link,
    extra: { FEATURE_CANCELLATION: "1" },
  });
  await x.paid().expect(200);
  // The webhook only records. Nothing is read or sent yet.
  assert.equal(x.state.reads, 0);
  assert.equal(x.state.sent.length, 0);
  const [queued] = x.rows();
  assert.equal(queued.state, "pending");
  // At rest: no order ID, address or email in clear text.
  assert.doesNotMatch(JSON.stringify(queued), /5001|buyer@|Private/);
  await x.work();
  assert.equal(x.state.sent.length, 1);
  const m = x.mail();
  assert.deepEqual(m.to, [buyer]);
  assert.equal(m.subject, "Your preorder is confirmed · #1001");
  assert.match(m.text, /2 × Lamp · Brass · expected to ship March 5, 2099$/m);
  // Shopify's per-line amount leaves out discount codes and order-level
  // discounts, so it is neither requested nor shown, even when present.
  assert.doesNotMatch(orderQuery, /discounted|originalTotal|Price/);
  assert.doesNotMatch(m.text + m.html, /40\.00/);
  assert.deepEqual(m.text.match(/\$[\d.]+/g), ["$65.00"]);
  assert.match(m.text, /Charged: \$65\.00/);
  assert.doesNotMatch(m.text, /Still to pay/);
  // Lines on another shop's plan or without a plan are not preorder items.
  assert.doesNotMatch(m.text, /Foreign plan|Candle/);
  assert.match(m.text, /Other items in this order are not preorders/);
  assert.ok(m.text.includes("Manage or cancel your preorder: " + link));
  assert.match(m.text, /full refund to your original payment method/);
  assert.ok(m.html.includes('href="' + link + '"'));
  assert.ok(m.html.includes("Demo &lt;Store&gt;"));
  assert.doesNotMatch(m.html, /<Store>/);
  // The cancellation module gets the numeric ID and its own feature scope.
  assert.deepEqual(x.state.linkCalls, [["cancellation", shop, "5001"]]);
  // Resolved: sealed content is gone, only digests and the state remain.
  const [done] = x.rows();
  assert.equal(done.state, "sent");
  assert.equal(done.order_ref, null);
  assert.equal(done.message, null);
  // A redelivered event and later passes never send a second message.
  await x.paid({ event: "event-2" }).expect(200);
  x.due();
  await x.work();
  assert.equal(x.rows().length, 1);
  assert.equal(x.state.sent.length, 1);
  // No buyer value was logged.
  assert.doesNotMatch(x.lines.join("\n"), /buyer@|#1001|5001|Lamp/);
});

test("without the cancellation module, or with its flag off, the email has no link", async (t) => {
  const absent = fixture(t);
  await absent.paid().expect(200);
  await absent.work();
  assert.doesNotMatch(absent.mail().text, /https:|cancel/i);
  assert.doesNotMatch(absent.mail().html, /href/);
  assert.equal(absent.rows()[0].state, "sent");

  const off = fixture(t, { manage: link });
  await off.paid().expect(200);
  await off.work();
  assert.deepEqual(off.state.linkCalls, []);
  assert.doesNotMatch(off.mail().text, /https:/);
});

test("a failing or unsafe manage link degrades to no link", async (t) => {
  for (const manage of [
    () => {
      throw Error("broken");
    },
    "http://insecure.example/manage",
    'https://x.example/"><script>',
    { url: link },
    null,
  ]) {
    const x = fixture(t, {
      manage: manage ?? (() => null),
      extra: { FEATURE_CANCELLATION: "1" },
    });
    await x.paid().expect(200);
    await x.work();
    assert.equal(x.state.sent.length, 1);
    assert.doesNotMatch(x.mail().text + x.mail().html, /https?:|script/);
  }
});

test("manageLink scopes its token helpers to the cancellation feature", async (t) => {
  const load = cancellation.load;
  t.after(() => (cancellation.load = load));
  const env = { DATA_KEY: "k", FEATURE_CANCELLATION: "1" };
  cancellation.load = async () => ({
    flag: "FEATURE_CANCELLATION",
    manageLink: (ctx, target, id) =>
      "https://" + target + "/m/" + id + "." + ctx.token.sign([target, id]),
  });
  const url = await manageLink({ env }, shop, orderId);
  const signature = url.split(".").at(-1);
  assert.ok(verifyLink(env, "cancellation", [shop, "5001"], signature));
  assert.notEqual(signature, signLink(env, "order-mail", [shop, "5001"]));
  assert.equal(await manageLink({ env }, shop, "not-an-order"), null);
  assert.equal(
    await manageLink({ env: { DATA_KEY: "k" } }, shop, "5001"),
    null,
  );
  cancellation.load = async () => {
    throw Error("missing");
  };
  assert.equal(await manageLink({ env }, shop, "5001"), null);
});

test("the confirmation follows the buyer's language and shows a remaining balance", async (t) => {
  for (const [locale, subject, date, charged, due] of [
    [
      "fr-CA",
      /^Votre précommande est confirmée · #1001$/,
      /5 mars 2099/,
      /Montant débité/,
      /Reste à payer/,
    ],
    [
      "es",
      /^Tu reserva está confirmada · #1001$/,
      /5 de marzo de 2099/,
      /Importe cobrado/,
      /Pendiente de pago/,
    ],
    [
      "de",
      /^Your preorder is confirmed · #1001$/,
      /March 5, 2099/,
      /Charged/,
      /Still to pay/,
    ],
  ]) {
    const x = fixture(t);
    x.state.order = sampleOrder({
      customerLocale: locale,
      totalReceivedSet: money("10.00", "EUR"),
      totalOutstandingSet: money("30.00", "EUR"),
    });
    await x.paid().expect(200);
    await x.work();
    const m = x.mail();
    assert.match(m.subject, subject);
    assert.match(m.text, date);
    assert.match(m.text, charged);
    assert.match(m.text, due);
    assert.ok(m.html.startsWith('<div lang="' + localeOf(locale) + '"'));
  }
  // Every language has every string.
  const keys = Object.keys(translations.en).sort();
  for (const l of ["fr", "es"])
    assert.deepEqual(Object.keys(translations[l]).sort(), keys);
  // A plan name without a date still lists the item.
  const { text } = confirmation("en", {
    store: "S",
    order: "#1",
    lines: [{ title: "A\nB", count: 1, ships: null }],
    others: false,
    charged: null,
    outstanding: null,
    manage: "javascript:alert(1)",
  });
  assert.match(text, /1 × A B · ship date to be confirmed/);
  assert.doesNotMatch(text, /javascript|Charged/);
});

for (const [label, change, state] of [
  [
    "an order without a preorder line",
    { lineItems: { nodes: [sampleOrder().lineItems.nodes[2]], pageInfo: {} } },
    "unaffected",
  ],
  [
    "an order whose preorder line was removed",
    {
      lineItems: {
        nodes: [{ ...sampleOrder().lineItems.nodes[0], currentQuantity: 0 }],
        pageInfo: {},
      },
    },
    "unaffected",
  ],
  ["a cancelled order", { cancelledAt: "2099-01-01T00:00:00Z" }, "inactive"],
  ["an order without an email address", { email: null }, "no_contact"],
  ["a real order outside production", { test: false }, "blocked"],
  [
    "a buyer who is not the QA inbox outside production",
    { email: "someone@example.test" },
    "blocked",
  ],
])
  test("no confirmation for " + label, async (t) => {
    const x = fixture(t);
    x.state.order = sampleOrder(change);
    await x.paid().expect(200);
    await x.work();
    assert.equal(x.state.sent.length, 0);
    const [row] = x.rows();
    assert.equal(row.state, state);
    assert.equal(row.order_ref, null);
    assert.equal(row.message, null);
    x.due();
    await x.work();
    assert.equal(x.state.sent.length, 0);
  });

test("long orders are read page by page", async (t) => {
  const x = fixture(t);
  const [preorder, , plain] = sampleOrder().lineItems.nodes;
  x.state.shopify = ({ after }) =>
    Response.json({
      data: {
        shop: { name: "Demo" },
        order: sampleOrder({
          lineItems: after
            ? { nodes: [preorder], pageInfo: { hasNextPage: false } }
            : {
                nodes: [plain],
                pageInfo: { hasNextPage: true, endCursor: "c1" },
              },
        }),
      },
    });
  await x.paid().expect(200);
  await x.work();
  assert.equal(x.state.reads, 2);
  assert.match(x.mail().text, /Lamp · Brass/);
});

test("an unsigned or malformed event queues nothing", async (t) => {
  const x = fixture(t);
  await x.paid({ signed: false }).expect(401);
  await x
    .hook("orders/paid", { admin_graphql_api_id: "gid://shopify/Product/1" })
    .expect(200);
  await x.hook("orders/paid", { id: 1 }).expect(200);
  assert.deepEqual(x.rows(), []);
  await x.work();
  assert.equal(x.state.sent.length, 0);
});

test("with the flag off the feature is inert", async (t) => {
  for (const flag of ["0", null]) {
    const x = fixture(t, { flag });
    // No built-in handler and no enabled feature: the topic is refused.
    await x.paid().expect(400);
    assert.deepEqual(x.rows(), []);
    // A row queued while the feature was on is not sent after switching off.
    x.d.run(
      "insert into order_mail_jobs(shop,key,order_tag,order_ref,created,updated) values(?,?,?,?,?,?)",
      shop,
      "k",
      "t",
      x.v.seal(shop, orderId),
      Date.now(),
      Date.now(),
    );
    await x.work();
    assert.equal(x.state.reads, 0);
    assert.equal(x.state.sent.length, 0);
  }
});

test("a provider throttle is retried with the identical payload and key", async (t) => {
  const x = fixture(t, { manage: link, extra: { FEATURE_CANCELLATION: "1" } });
  x.state.provider = () => new Response("{}", { status: 429 });
  await x.paid().expect(200);
  await x.work();
  assert.equal(x.state.sent.length, 1);
  assert.equal(x.rows()[0].state, "pending");
  assert.ok(x.rows()[0].message);
  // Not due yet: the backoff holds the row.
  await x.work();
  assert.equal(x.state.sent.length, 1);
  // The order and the link change before the retry. The message does not.
  x.state.order = sampleOrder({ name: "#CHANGED", email: buyer });
  cancellation.load = async () => null;
  x.state.provider = () => Response.json({ id: "mail-2" });
  x.due();
  await x.work();
  assert.equal(x.state.sent.length, 2);
  assert.equal(x.state.sent[1].body, x.state.sent[0].body);
  assert.equal(
    x.state.sent[1].headers["Idempotency-Key"],
    x.state.sent[0].headers["Idempotency-Key"],
  );
  assert.equal(x.state.reads, 1);
  assert.equal(x.rows()[0].state, "sent");
  assert.equal(x.rows()[0].message, null);
});

test("an unconfirmed submission is repeated only under the same key, then left uncertain", async (t) => {
  const x = fixture(t);
  x.state.provider = () => {
    throw Error("connection reset");
  };
  await x.paid().expect(200);
  for (let pass = 0; pass < 8; pass++) {
    await x.work();
    x.due();
  }
  const keys = new Set(x.state.sent.map((r) => r.headers["Idempotency-Key"]));
  assert.equal(keys.size, 1);
  assert.equal(new Set(x.state.sent.map((r) => r.body)).size, 1);
  assert.equal(x.state.sent.length, 6);
  const [row] = x.rows();
  assert.equal(row.state, "uncertain");
  assert.equal(row.message, null);
  const count = x.state.sent.length;
  x.state.provider = () => Response.json({ id: "late" });
  x.due();
  await x.work();
  assert.equal(x.state.sent.length, count);
});

test("a permanent provider refusal and a Shopify outage both stop cleanly", async (t) => {
  const refused = fixture(t);
  refused.state.provider = () => new Response("{}", { status: 422 });
  await refused.paid().expect(200);
  await refused.work();
  assert.equal(refused.rows()[0].state, "failed");
  refused.due();
  await refused.work();
  assert.equal(refused.state.sent.length, 1);

  const outage = fixture(t);
  outage.state.shopify = () => new Response("{}", { status: 500 });
  await outage.paid().expect(200);
  // An outage far longer than six tries does not drop the confirmation.
  for (let pass = 0; pass < 40; pass++) {
    await outage.work();
    const [row] = outage.rows();
    assert.equal(row.state, "pending");
    // The wait grows, but never beyond half an hour.
    const wait = row.retry - Date.now();
    assert.ok(wait > 0 && wait <= 30 * 60000, "wait " + wait);
    if (pass === 0) assert.ok(wait <= 60000);
    outage.due();
  }
  assert.equal(outage.state.reads, 40);
  assert.equal(outage.state.sent.length, 0);
  // Only the end of the provider window closes the row.
  outage.d.run("update order_mail_jobs set created=created-23*3600000");
  await outage.work();
  assert.equal(outage.state.reads, 40);
  assert.equal(outage.rows()[0].state, "expired");
  assert.equal(outage.rows()[0].order_ref, null);
});

test("a confirmation queued during a long outage is sent when Shopify returns", async (t) => {
  const x = fixture(t);
  x.state.shopify = () => new Response("{}", { status: 500 });
  await x.paid().expect(200);
  for (let pass = 0; pass < 10; pass++) {
    await x.work();
    x.due();
  }
  assert.equal(x.rows()[0].state, "pending");
  assert.equal(x.state.sent.length, 0);
  x.state.shopify = null;
  await x.work();
  assert.equal(x.state.sent.length, 1);
  assert.equal(x.rows()[0].state, "sent");
});

test("provider retries are spread over hours and stop after six submissions", async (t) => {
  const x = fixture(t);
  x.state.provider = () => new Response("{}", { status: 429 });
  await x.paid().expect(200);
  const waits = [];
  for (let pass = 0; pass < 8; pass++) {
    await x.work();
    const [row] = x.rows();
    if (row.state === "pending")
      waits.push(Math.round((row.retry - Date.now()) / 60000));
    x.due();
  }
  assert.deepEqual(waits, [1, 10, 60, 240, 720]);
  assert.equal(x.state.sent.length, 6);
  // A definite throttle every time: nothing was delivered.
  assert.equal(x.rows()[0].state, "failed");
  assert.equal(x.rows()[0].message, null);
});

test("an order that is briefly unreadable is looked up again", async (t) => {
  const x = fixture(t);
  let missing = true;
  x.state.shopify = () =>
    Response.json({
      data: { shop: { name: "Demo" }, order: missing ? null : sampleOrder() },
    });
  await x.paid().expect(200);
  await x.work();
  assert.equal(x.rows()[0].state, "pending");
  missing = false;
  x.due();
  await x.work();
  assert.equal(x.state.sent.length, 1);
});

test("a confirmation older than the provider window is never sent", async (t) => {
  const x = fixture(t);
  await x.paid().expect(200);
  x.d.run("update order_mail_jobs set created=created-24*3600000");
  await x.work();
  assert.equal(x.state.sent.length, 0);
  assert.equal(x.rows()[0].state, "expired");
});

test("customers/redact clears queued content by order and by customer, flag on or off", async (t) => {
  for (const payload of [
    { customer: { id: 77 }, orders_to_redact: [] },
    { customer: { id: 999 }, orders_to_redact: [5001] },
  ])
    for (const flag of ["1", "0"]) {
      const x = fixture(t, { flag });
      // Queued while the feature was on. The hooks ignore the flag.
      x.d.run(
        "insert into order_mail_jobs(shop,key,order_tag,customer_tag,order_ref,message,created,updated) values(?,?,?,?,?,?,?,?)",
        shop,
        digest(x.env, "order", shop, orderId),
        digest(x.env, "order", shop, orderId),
        digest(x.env, "customer", shop, 77),
        x.v.seal(shop, orderId),
        x.v.seal(shop, { to: buyer }),
        Date.now(),
        Date.now(),
      );
      await x
        .hook("customers/redact", { shop_domain: shop, ...payload })
        .expect(200);
      const [row] = x.rows();
      assert.equal(row.state, "erased");
      assert.equal(row.order_ref, null);
      assert.equal(row.message, null);
      // Idempotent.
      await x
        .hook("customers/redact", { shop_domain: shop, ...payload })
        .expect(200);
      x.due();
      await x.work();
      assert.equal(x.state.sent.length, 0);
      if (flag === "1") {
        // A late redelivery of the paid event cannot queue the order again.
        await x.paid({ event: "late" }).expect(200);
        assert.equal(x.rows().length, 1);
        assert.equal(x.rows()[0].state, "erased");
      }
    }
  // Another customer's request, or another shop's, leaves the row alone.
  const x = fixture(t);
  await x.paid().expect(200);
  await x
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 78 },
      orders_to_redact: [5002],
    })
    .expect(200);
  assert.equal(x.rows()[0].state, "pending");
  assert.ok(x.rows()[0].order_ref);
});

test("uninstall removes every row through the store cascade", async (t) => {
  const x = fixture(t);
  await x.paid().expect(200);
  x.d.run("delete from stores where shop=?", shop);
  assert.deepEqual(x.d.all("select * from order_mail_jobs"), []);
});

test("retention deletes old rows and clears stale content with the flag off", async (t) => {
  const x = fixture(t, { flag: "0" });
  const day = 86400000;
  const add = (key, age, state = "sent", sealed = null) =>
    x.d.run(
      "insert into order_mail_jobs(shop,key,order_tag,order_ref,message,state,created,updated) values(?,?,?,?,?,?,?,?)",
      shop,
      key,
      key,
      sealed,
      sealed,
      state,
      Date.now() - age * day,
      Date.now() - age * day,
    );
  add("old", 31);
  add("recent", 29);
  add("stuck", 3, "pending", x.v.seal(shop, orderId));
  add("fresh", 0, "pending", x.v.seal(shop, orderId));
  await x.work();
  const rows = Object.fromEntries(x.rows().map((r) => [r.key, r]));
  assert.deepEqual(Object.keys(rows).sort(), ["fresh", "recent", "stuck"]);
  assert.equal(rows.stuck.state, "expired");
  assert.equal(rows.stuck.order_ref, null);
  assert.equal(rows.stuck.message, null);
  assert.equal(rows.fresh.state, "pending");
  assert.equal(x.state.reads, 0);
  assert.equal(x.state.sent.length, 0);
});

test("an order that is not paid in full at checkout still gets its confirmation and link", async (t) => {
  const x = fixture(t, {
    manage: link,
    extra: { FEATURE_CANCELLATION: "1" },
  });
  const created = (options) =>
    x.hook(
      "orders/create",
      { id: 5001, admin_graphql_api_id: orderId, customer: { id: 77 } },
      options,
    );
  // A deposit order: Shopify sends orders/create and no orders/paid.
  x.state.order = sampleOrder({
    totalReceivedSet: money("13.00"),
    totalOutstandingSet: money("52.00"),
  });
  await created().expect(200);
  const [queued] = x.rows();
  assert.doesNotMatch(JSON.stringify(queued), /5001|buyer@/);
  // The payment may still be settling: nothing is read before the wait.
  assert.ok(queued.retry >= queued.created + settle - 1000);
  await x.work();
  assert.equal(x.state.reads, 0);
  x.due();
  await x.work();
  assert.equal(x.state.sent.length, 1);
  assert.match(x.mail().text, /Charged: \$13\.00/);
  assert.match(x.mail().text, /Still to pay: \$52\.00/);
  assert.ok(x.mail().text.includes("Manage or cancel your preorder: " + link));
  // The later paid event, and a redelivered create, send nothing more.
  await x.paid({ event: "event-2" }).expect(200);
  await created({ event: "event-3" }).expect(200);
  x.due();
  await x.work();
  assert.equal(x.rows().length, 1);
  assert.equal(x.state.sent.length, 1);
});

test("a paid event makes a waiting order due at once, and never shortens a backoff", async (t) => {
  const x = fixture(t);
  await x
    .hook("orders/create", { id: 5001, admin_graphql_api_id: orderId })
    .expect(200);
  await x.paid({ event: "event-2" }).expect(200);
  assert.equal(x.rows().length, 1);
  assert.ok(x.rows()[0].retry <= Date.now());
  await x.work();
  assert.equal(x.state.sent.length, 1);

  // A row that already failed once keeps its backoff when paid arrives late.
  const y = fixture(t);
  y.state.shopify = () => new Response("", { status: 502 });
  await y
    .hook("orders/create", { id: 5001, admin_graphql_api_id: orderId })
    .expect(200);
  y.due();
  await y.work();
  const [waiting] = y.rows();
  assert.equal(waiting.attempt, 1);
  await y.paid({ event: "event-2" }).expect(200);
  assert.equal(y.rows()[0].retry, waiting.retry);
});

test("the email names the link exactly as the storefront promises it, in every language", () => {
  for (const [locale, file] of [
    ["en", "en.default"],
    ["fr", "fr"],
    ["es", "es"],
  ]) {
    const storefront = JSON.parse(
      readFileSync(
        new URL(
          `../../extensions/preorder/locales/${file}.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const promised = JSON.stringify(storefront);
    assert.ok(
      promised.includes(translations[locale].manage),
      locale + ": " + translations[locale].manage,
    );
  }
});

test("with FEATURE_I18N the confirmation is written in the order's language, in any of the app's languages", async (t) => {
  for (const [locale, subject, date, charged] of [
    [
      "de-DE",
      /^Deine Vorbestellung ist bestätigt · #1001$/,
      /5\. März 2099/,
      /Abgebucht/,
    ],
    ["ja", /^ご予約注文を承りました · #1001$/, /2099年3月5日/, /お支払い済み/],
    // The reviewed three keep their own wording.
    [
      "fr-CA",
      /^Votre précommande est confirmée · #1001$/,
      /5 mars 2099/,
      /Montant débité/,
    ],
    // No wording for Greek, no customer language readable, no shop
    // language known: English.
    ["el", /^Your preorder is confirmed · #1001$/, /March 5, 2099/, /Charged/],
  ]) {
    const x = fixture(t, { extra: { FEATURE_I18N: "1" } });
    x.state.order = sampleOrder({ customerLocale: locale });
    await x.paid().expect(200);
    await x.work();
    const m = x.mail();
    assert.match(m.subject, subject);
    assert.match(m.text, date);
    assert.match(m.text, charged);
  }
});
