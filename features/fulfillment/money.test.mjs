// Merchant cancel and refund from the fulfillment panel (parity row 34).
// They run the buyer cancellation engine, so the fake Shopify is the one of
// features/cancellation. Nothing here reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import {
  cancelOrder,
  migrateRequests,
  readOrder,
} from "../cancellation/engine.js";
import { assessRefunds } from "../cancellation/refund.js";
import { manageLink } from "../cancellation/link.js";
import { notice } from "../cancellation/page.js";
import { featureRecords } from "../_privacy/export.js";
import { merchant, order, shop, shopify } from "../cancellation/fixture.mjs";

const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "fulfillment" || name === "cancellation",
);
const editor =
  "write_products,write_purchase_options,write_orders,write_order_edits";
const day = 86400000;

function fixture(t, orders, options = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_FULFILLMENT: "1",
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
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, () => {});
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
      // The bearer value names the staff member's scopes in these tests.
      tokenExchange: async ({ sessionToken }) => ({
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
              "read_inventory," +
              (sessionToken === "reporter"
                ? "read_products,read_purchase_options,read_orders"
                : sessionToken === "catalog"
                  ? "write_products,write_purchase_options"
                  : sessionToken === "publisher"
                    ? "write_products,write_purchase_options,read_orders"
                    : editor),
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
    mail.push(JSON.parse(init.body));
    return Response.json({ id: "mail-" + mail.length });
  };
  const { app, d, work } = build(env, () => api, { features, deliver });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  // Selling plan 501 was created by this app.
  d.run("insert into plans(shop,plan) values(?,'501')", shop);
  const admin = (body, token = "editor") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const act = async (body, token) =>
    (await admin(body, token).expect(200)).body;
  const preview = (id) =>
    act({ action: "fulfillmentMoney", order: String(id) });
  const cancel = (id, expect, reason = "OTHER") =>
    act({ action: "fulfillmentCancel", order: String(id), reason, expect });
  const refund = (id, line, expect) =>
    act({
      action: "fulfillmentRefund",
      order: String(id),
      line: String(line),
      expect,
    });
  const hook = (topic, payload) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + topic + Math.random())
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", "signed")
      .send(payload);
  const requestRow = (id) =>
    d.one(
      "select * from cancellation_requests where shop=? and order_id=?",
      shop,
      String(id),
    );
  const refundRow = (id, line) =>
    d.one(
      "select * from cancellation_refunds where shop=? and order_id=? and line=?",
      shop,
      String(id),
      String(line),
    );
  return {
    app,
    d,
    v,
    env,
    work,
    fake,
    mail,
    admin,
    act,
    preview,
    cancel,
    refund,
    hook,
    requestRow,
    refundRow,
  };
}

const lamp = (id = 5001, extra) =>
  order(
    id,
    [{ n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 }],
    extra,
  );
const mixed = (id = 5002, extra) =>
  order(
    id,
    [
      { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 2, plan: 501 },
      { n: 2, title: "Cable", price: "5.00", quantity: 1 },
    ],
    extra,
  );
const writes = (fake) =>
  fake.calls
    .map((call) => call.name)
    .filter(
      (name) =>
        !["CancellationOrder", "CancellationJob", "CancellationShop"].includes(
          name,
        ) && name !== "CancellationLocale",
    );

test("cancel and refund need order and edit access, a valid body and the cancellation engine", async (t) => {
  const f = fixture(t, [lamp()]);
  const bodies = [
    { action: "fulfillmentMoney", order: "5001" },
    {
      action: "fulfillmentCancel",
      order: "5001",
      reason: "OTHER",
      expect: { mode: "full", amount: "40.00" },
    },
    { action: "fulfillmentRefund", order: "5001", line: "1", expect: "40.00" },
  ];
  for (const body of bodies) {
    await f.admin(body, null).expect(401);
    // Order access alone, or catalog access alone, is not enough.
    await f.admin(body, "reporter").expect(403, { error: "staff_access" });
    await f.admin(body, "catalog").expect(403, { error: "staff_access" });
    await f.admin(body, "publisher").expect(403, { error: "staff_access" });
    // The shop comes from the session, never from the body.
    await f.admin({ ...body, shop: "other.myshopify.com" }).expect(400);
    await f.admin({ ...body, order: "gid://shopify/Order/5001" }).expect(400);
  }
  const [, cancelBody, refundBody] = bodies;
  await f.admin({ ...cancelBody, reason: "FRAUD" }).expect(400);
  await f.admin({ ...cancelBody, expect: undefined }).expect(400);
  await f
    .admin({ ...cancelBody, expect: { mode: "full", amount: "40" } })
    .expect(400);
  await f.admin({ ...refundBody, expect: "-1.00" }).expect(400);
  await f.admin({ ...refundBody, line: "abc" }).expect(400);
  await f.admin({ ...refundBody, amount: "1.00" }).expect(400);
  assert.deepEqual(writes(f.fake), []);
  const load = async (token) =>
    (await f.act({ action: "load" }, token)).features.fulfillment;
  assert.equal((await load("publisher")).money.canAct, false);
  assert.equal((await load("editor")).canFulfill, false);
  assert.equal((await load("editor")).canAct, true);
  assert.deepEqual((await load("editor")).money, {
    enabled: true,
    canAct: true,
  });
  assert.deepEqual((await load("reporter")).money, {
    enabled: true,
    canAct: false,
  });
  assert.equal((await load("catalog")).money, undefined);

  // With the cancellation engine switched off there is no money action, and
  // the panel is told why. Nothing is read or written in Shopify.
  const off = fixture(t, [lamp()], { env: { FEATURE_CANCELLATION: "0" } });
  for (const body of bodies)
    assert.deepEqual(await off.act(body), {
      ok: false,
      reason: "cancellation_off",
    });
  assert.deepEqual(off.fake.calls, []);
  assert.deepEqual(
    (await off.act({ action: "load" })).features.fulfillment.money,
    { enabled: false, canAct: true },
  );
  assert.equal(off.d.one("select count(*) n from cancellation_requests").n, 0);
  assert.equal(off.d.one("select count(*) n from cancellation_refunds").n, 0);
});

test("the merchant cancels a preorder order once, with the refund the preview showed", async (t) => {
  const f = fixture(t, [lamp()]);
  const seen = await f.preview(5001);
  assert.deepEqual(seen, {
    ok: true,
    order: "5001",
    label: "#5001",
    cancel: {
      state: "eligible",
      mode: "full",
      lines: [{ title: "Lamp · Brass", quantity: 1, shipDate: "2027-03-01" }],
      amount: "40.00",
      currencyCode: "EUR",
    },
    refunds: {
      state: "ok",
      currencyCode: "EUR",
      lines: [
        {
          line: "1",
          title: "Lamp · Brass",
          quantity: 1,
          amount: "40.00",
          state: "ok",
        },
      ],
    },
  });
  // A preview changes nothing.
  assert.deepEqual(writes(f.fake), []);
  assert.equal(f.requestRow(5001), undefined);

  // What was confirmed is not what the order says now: nothing happens.
  for (const expect of [
    { mode: "full", amount: "39.00" },
    { mode: "partial", amount: "40.00" },
  ])
    assert.deepEqual(await f.cancel(5001, expect), {
      ok: true,
      state: "ineligible",
      reason: "changed",
    });
  assert.deepEqual(writes(f.fake), []);
  assert.equal(f.requestRow(5001), undefined);

  const done = await f.cancel(
    5001,
    { mode: "full", amount: "40.00" },
    "INVENTORY",
  );
  assert.deepEqual(done, {
    ok: true,
    state: "cancelled",
    status: "refunded",
    amount: "40.00",
    currencyCode: "EUR",
  });
  // One orderCancel, with the merchant's reason and note, refunding to the
  // original payment methods, restocking and notifying the buyer.
  assert.deepEqual(writes(f.fake), ["CancellationCancelStaff"]);
  const call = f.fake.calls.find((c) => c.name === "CancellationCancelStaff");
  assert.deepEqual(call.variables, {
    orderId: "gid://shopify/Order/5001",
    reason: "INVENTORY",
    staffNote: "Cancelled by the merchant through PreStockIt",
  });
  assert.match(
    call.query,
    /orderCancel\(orderId:\$orderId,reason:\$reason,restock:true,notifyCustomer:true,refundMethod:\{originalPaymentMethodsRefund:true\},staffNote:\$staffNote\)/,
  );
  assert.match(call.query, /\$reason:OrderCancelReason!/);
  const stored = f.fake.store.get("5001");
  assert.ok(stored.cancelledAt);
  assert.equal(f.fake.net(stored), 0);
  const row = f.requestRow(5001);
  assert.equal(row.source, "merchant");
  assert.equal(row.state, "done");
  assert.equal(row.refund_state, "verified");
  // The other features were told once, like for a buyer cancellation.
  assert.equal(row.announced, 1);

  // Again, from the panel or from the buyer's link: nothing is sent.
  assert.deepEqual(await f.cancel(5001, { mode: "full", amount: "40.00" }), {
    ok: true,
    state: "cancelled",
    status: "refunded",
    amount: "40.00",
    currencyCode: "EUR",
  });
  const link = new URL(manageLink({ d: f.d, env: f.env }, shop, "5001"));
  await request(f.app).post(link.pathname).expect(303);
  assert.deepEqual(writes(f.fake), ["CancellationCancelStaff"]);
  assert.equal(f.fake.net(stored), 0);
  const after = await f.preview(5001);
  assert.deepEqual(after.cancel, {
    state: "refunded",
    mode: "full",
    source: "merchant",
    amount: "40.00",
    currencyCode: "EUR",
  });
  assert.deepEqual(
    after.refunds.lines.map((line) => line.reason),
    ["cancelled"],
  );

  // The team already saw the result: no merchant notice for its own action.
  await f.work();
  assert.deepEqual(f.mail, []);
  assert.equal(f.requestRow(5001).notice, "skipped");
});

test("in a mixed order the merchant removes the preorder lines and refunds exactly their amount", async (t) => {
  const f = fixture(t, [mixed()]);
  const seen = await f.preview(5002);
  assert.equal(seen.cancel.mode, "partial");
  assert.equal(seen.cancel.amount, "80.00");
  const done = await f.cancel(5002, { mode: "partial", amount: "80.00" });
  assert.deepEqual(done, {
    ok: true,
    state: "cancelled",
    status: "refunded",
    amount: "80.00",
    currencyCode: "EUR",
  });
  assert.deepEqual(writes(f.fake), [
    "CancellationEditBegin",
    "CancellationEditQuantity",
    "CancellationEditCommit",
    "CancellationRefund",
  ]);
  const commit = f.fake.calls.find((c) => c.name === "CancellationEditCommit");
  assert.equal(
    commit.variables.staffNote,
    "Cancelled by the merchant through PreStockIt",
  );
  const refund = f.fake.calls.find((c) => c.name === "CancellationRefund");
  assert.match(refund.query, /@idempotent\(key:"[a-f0-9-]{36}"\)/);
  assert.deepEqual(refund.variables.input, {
    orderId: "gid://shopify/Order/5002",
    notify: true,
    note: "Cancelled by the merchant through PreStockIt",
    currency: "EUR",
    transactions: [
      {
        orderId: "gid://shopify/Order/5002",
        parentId: "gid://shopify/OrderTransaction/50021",
        kind: "REFUND",
        gateway: "bogus",
        amount: "80.00",
      },
    ],
  });
  const stored = f.fake.store.get("5002");
  assert.equal(stored.cancelledAt, null);
  assert.equal(f.fake.net(stored), 500);
  assert.equal(f.requestRow(5002).source, "merchant");
});

test("a merchant cancellation whose answer is lost is settled by reading, never sent again", async (t) => {
  const f = fixture(t, [lamp()], {
    faults: { CancellationCancelStaff: "lost" },
    slowJob: true,
  });
  const first = await f.cancel(5001, { mode: "full", amount: "40.00" });
  assert.deepEqual(first, {
    ok: true,
    state: "pending",
    status: "in_progress",
    amount: "40.00",
    currencyCode: "EUR",
  });
  delete f.fake.faults.CancellationCancelStaff;
  // While it is unsettled every other way in is told to wait.
  assert.equal((await f.preview(5001)).cancel.state, "in_progress");
  assert.equal(
    (await f.cancel(5001, { mode: "full", amount: "40.00" })).state,
    "pending",
  );
  assert.deepEqual(await f.refund(5001, 1, "40.00"), {
    ok: true,
    state: "ineligible",
    reason: "try_again",
  });
  assert.deepEqual(writes(f.fake), ["CancellationCancelStaff"]);
  // Shopify finishes the job. The worker reads with the app's own token.
  f.fake.finishJobs();
  await f.work();
  assert.equal(f.requestRow(5001).state, "done");
  assert.equal((await f.preview(5001)).cancel.state, "refunded");
  assert.deepEqual(writes(f.fake), ["CancellationCancelStaff"]);
  assert.equal(f.fake.net(f.fake.store.get("5001")), 0);

  // A request Shopify certainly did not run changes nothing and can be
  // made again deliberately.
  const denied = fixture(t, [lamp()], {
    faults: { CancellationCancelStaff: "denied" },
  });
  assert.deepEqual(
    await denied.cancel(5001, { mode: "full", amount: "40.00" }),
    { ok: true, state: "ineligible", reason: "try_again" },
  );
  assert.equal(denied.fake.store.get("5001").cancelledAt, null);
  delete denied.fake.faults.CancellationCancelStaff;
  assert.equal(
    (await denied.cancel(5001, { mode: "full", amount: "40.00" })).status,
    "refunded",
  );
  assert.equal(denied.fake.count("CancellationCancelStaff"), 2);

  // Shopify unreachable for the first read: nothing recorded, nothing sent.
  const down = fixture(t, [lamp()], { down: true });
  assert.deepEqual(await down.preview(5001), {
    ok: false,
    reason: "shopify_unavailable",
  });
  assert.deepEqual(await down.cancel(5001, { mode: "full", amount: "40.00" }), {
    ok: false,
    reason: "shopify_unavailable",
  });
  assert.equal(down.requestRow(5001), undefined);
});

test("a buyer cancellation and a merchant cancellation never both act on one order", async (t) => {
  const f = fixture(t, [lamp(), lamp(5003)]);
  // The buyer first.
  const link = new URL(manageLink({ d: f.d, env: f.env }, shop, "5001"));
  await request(f.app).post(link.pathname).expect(303);
  assert.equal(f.requestRow(5001).source, "link");
  const seen = await f.preview(5001);
  assert.equal(seen.cancel.state, "refunded");
  assert.equal(seen.cancel.source, "link");
  assert.equal(
    (await f.cancel(5001, { mode: "full", amount: "40.00" })).state,
    "cancelled",
  );
  assert.deepEqual(writes(f.fake), ["CancellationCancel"]);
  // The buyer path still sends its own request, word for word.
  const call = f.fake.calls.find((c) => c.name === "CancellationCancel");
  assert.deepEqual(call.variables, {
    orderId: "gid://shopify/Order/5001",
    staffNote: "Cancelled by the buyer through PreStockIt",
  });
  // The buyer's cancellation still sends the merchant its notice.
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.match(f.mail[0].subject, /A buyer cancelled a preorder/);
  // Cancelled in Shopify admin, outside the app.
  f.fake.store.get("5003").cancelledAt = "2026-12-01T00:00:00Z";
  assert.equal((await f.preview(5003)).cancel.state, "cancelled");
  assert.deepEqual(await f.cancel(5003, { mode: "full", amount: "40.00" }), {
    ok: true,
    state: "already_cancelled",
  });
  assert.deepEqual(writes(f.fake), ["CancellationCancel"]);
});

test("a preorder line is refunded once without cancelling anything", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "prestockit-money-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "app.sqlite");
  const f = fixture(t, [mixed()], { env: { DB_PATH: file } });
  // The amount confirmed must be the amount decided from the fresh read.
  assert.deepEqual(await f.refund(5002, 1, "79.00"), {
    ok: true,
    state: "ineligible",
    reason: "changed",
  });
  // Only this app's preorder lines.
  assert.deepEqual(await f.refund(5002, 2, "5.00"), {
    ok: true,
    state: "ineligible",
    reason: "no_preorder",
  });
  assert.deepEqual(writes(f.fake), []);
  assert.equal(f.refundRow(5002, 1), undefined);

  const done = await f.refund(5002, 1, "80.00");
  assert.deepEqual(done, {
    ok: true,
    state: "refunded",
    amount: "80.00",
    currencyCode: "EUR",
  });
  assert.deepEqual(writes(f.fake), ["CancellationRefund"]);
  const call = f.fake.calls.find((c) => c.name === "CancellationRefund");
  assert.match(call.query, /@idempotent\(key:"[a-f0-9-]{36}"\)/);
  // Money only: no refundLineItems, so the line stays on the order.
  assert.deepEqual(call.variables.input, {
    orderId: "gid://shopify/Order/5002",
    notify: true,
    note: "Refunded by the merchant through PreStockIt",
    currency: "EUR",
    transactions: [
      {
        orderId: "gid://shopify/Order/5002",
        parentId: "gid://shopify/OrderTransaction/50021",
        kind: "REFUND",
        gateway: "bogus",
        amount: "80.00",
      },
    ],
  });
  const stored = f.fake.store.get("5002");
  assert.equal(stored.cancelledAt, null);
  assert.deepEqual(
    stored.lines.map((line) => line.currentQuantity),
    [2, 1],
  );
  assert.equal(f.fake.net(stored), 500);
  const row = f.refundRow(5002, 1);
  assert.equal(row.source, "merchant");
  assert.equal(row.state, "done");
  assert.equal(row.refund_state, "verified");
  // No buyer data is stored with it.
  assert.deepEqual(
    Object.keys(row).filter((key) => /label|name|email/.test(key)),
    [],
  );

  // Again: the same answer, and nothing is sent.
  assert.deepEqual(await f.refund(5002, 1, "80.00"), done);
  assert.deepEqual(writes(f.fake), ["CancellationRefund"]);
  const seen = await f.preview(5002);
  assert.deepEqual(seen.refunds.lines, [
    {
      line: "1",
      title: "Lamp · Brass",
      quantity: 2,
      amount: "80.00",
      state: "refunded",
    },
  ]);
  // The order can still be cancelled. The buyer then gets back only what
  // is still paid for the preorder lines: nothing here.
  assert.equal(seen.cancel.state, "eligible");
  assert.equal(seen.cancel.amount, "0.00");

  // The data request export names the refund, and redaction removes it.
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const records = () =>
    featureRecords(db, f.env.DATA_KEY, shop, {
      email: "buyer@example.test",
      orders: ["5002"],
    });
  const exported = records().records.cancellation.find(
    (record) => record.kind === "line_refund",
  );
  assert.equal(exported.refundAmount, "80.00");
  assert.equal(exported.requestedFrom, "merchant");
  assert.doesNotMatch(JSON.stringify(exported), /refund_key|[a-f0-9-]{36}/);
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "buyer@example.test" },
      orders_to_redact: [5002],
    })
    .expect(200);
  assert.equal(f.refundRow(5002, 1), undefined);
  assert.deepEqual(records(), { records: {}, incomplete: [] });
});

test("a line refund is refused when the full amount is not there to refund", async (t) => {
  const f = fixture(t, [
    // Only a deposit was paid.
    lamp(5001, { paid: "10.00" }),
    // A real order outside production.
    lamp(5003, { test: false }),
    lamp(5004, { cancelledAt: "2026-12-01T00:00:00Z" }),
  ]);
  const state = async (id) => {
    const seen = await f.preview(id);
    return seen.refunds.lines.map((line) => line.reason ?? line.state);
  };
  assert.deepEqual(await state(5001), ["not_paid"]);
  assert.deepEqual(await state(5003), ["unavailable"]);
  assert.deepEqual(await state(5004), ["cancelled"]);
  for (const [id, reason] of [
    [5001, "not_paid"],
    [5003, "unavailable"],
    [5004, "cancelled"],
    [5999, "not_found"],
  ])
    assert.deepEqual(await f.refund(id, 1, "40.00"), {
      ok: true,
      state: "ineligible",
      reason,
    });
  assert.deepEqual(writes(f.fake), []);
  assert.equal(f.d.one("select count(*) n from cancellation_refunds").n, 0);
  // In production a real order can be refunded.
  const real = await readOrder(async (query, variables) => {
    const answer = await f.fake.fetch("https://" + shop + "/graphql", {
      body: JSON.stringify({ query, variables }),
    });
    return (await answer.json()).data;
  }, "5003");
  assert.deepEqual(
    assessRefunds(
      f.d,
      { NODE_ENV: "production" },
      shop,
      "5003",
      real,
    ).lines.map((line) => line.state),
    ["ok"],
  );
});

test("a line refund whose answer is lost is confirmed by reading and can never refund twice", async (t) => {
  // Applied by Shopify, answer lost.
  const f = fixture(t, [mixed()], { faults: { CancellationRefund: "lost" } });
  assert.deepEqual(await f.refund(5002, 1, "80.00"), {
    ok: true,
    state: "in_progress",
    amount: "80.00",
    currencyCode: "EUR",
  });
  delete f.fake.faults.CancellationRefund;
  const stored = f.fake.store.get("5002");
  assert.equal(f.fake.net(stored), 500);
  // A buyer cannot cancel while the amount paid is unsettled.
  assert.deepEqual(
    await cancelOrder(
      { d: f.d, env: f.env, v: f.v },
      shop,
      "5002",
      "link",
      async () => assert.fail("nothing is read for it"),
    ),
    { state: "ineligible", reason: "try_again" },
  );
  assert.equal((await f.preview(5002)).cancel.reason, "try_again");
  // The next look reads the order, finds the refund and sends nothing.
  assert.equal((await f.refund(5002, 1, "80.00")).state, "refunded");
  assert.equal(f.fake.count("CancellationRefund"), 1);
  assert.equal(f.fake.net(stored), 500);

  // Never reached Shopify. The worker reads, and after a minute repeats the
  // identical request under the same idempotency key.
  const g = fixture(t, [mixed()], {
    faults: { CancellationRefund: "dropped" },
  });
  assert.equal((await g.refund(5002, 1, "80.00")).state, "in_progress");
  delete g.fake.faults.CancellationRefund;
  await g.work();
  assert.equal(g.fake.count("CancellationRefund"), 1);
  assert.equal(g.refundRow(5002, 1).state, "pending");
  g.d.run("update cancellation_refunds set sent=sent-61000,checked=0");
  await g.work();
  assert.equal(g.fake.count("CancellationRefund"), 2);
  const [first, second] = g.fake.calls.filter(
    (c) => c.name === "CancellationRefund",
  );
  assert.equal(first.query, second.query);
  assert.deepEqual(first.variables, second.variables);
  assert.equal(g.refundRow(5002, 1).refund_state, "verified");
  assert.equal(g.fake.net(g.fake.store.get("5002")), 500);
  // The refund webhook only marks the row for a fresh read.
  await g.hook("refunds/create", { id: 1, order_id: 5002 }).expect(200);
  await g.work();
  assert.equal(g.fake.count("CancellationRefund"), 2);

  // Applied, but the answer was a GraphQL-level error: it is repeated with
  // the same key, and Shopify (the fake) refunds once.
  const h = fixture(t, [mixed()], {
    faults: { CancellationRefund: "errored" },
  });
  assert.equal((await h.refund(5002, 1, "80.00")).state, "in_progress");
  delete h.fake.faults.CancellationRefund;
  h.d.run("update cancellation_refunds set sent=sent-61000,checked=0");
  await h.work();
  assert.equal(h.refundRow(5002, 1).refund_state, "verified");
  assert.equal(h.fake.net(h.fake.store.get("5002")), 500);
  assert.equal(h.fake.count("CancellationRefund"), 1);

  // Never applied and never confirmed: after the retry window it is left
  // for the merchant to check, and the app does not refund that line again.
  const k = fixture(t, [mixed()], {
    faults: { CancellationRefund: "dropped" },
  });
  assert.equal((await k.refund(5002, 1, "80.00")).state, "in_progress");
  k.d.run(
    "update cancellation_refunds set created=created-?,sent=sent-?,checked=0",
    31 * 60000,
    31 * 60000,
  );
  await k.work();
  assert.equal(k.refundRow(5002, 1).state, "review");
  delete k.fake.faults.CancellationRefund;
  assert.deepEqual(await k.refund(5002, 1, "80.00"), {
    ok: true,
    state: "needs_review",
    reason: "refund_unconfirmed",
    amount: "80.00",
    currencyCode: "EUR",
  });
  assert.equal(k.fake.count("CancellationRefund"), 1);
  assert.equal(k.fake.net(k.fake.store.get("5002")), 8500);
});

test("a line refund the gateway has not resolved reserves its amount and is not called arrived", async (t) => {
  // Shopify creates the refund, the gateway leaves it pending.
  const f = fixture(t, [mixed()], { pendingRefund: true });
  assert.deepEqual(await f.refund(5002, 1, "80.00"), {
    ok: true,
    state: "refund_pending",
    amount: "80.00",
    currencyCode: "EUR",
  });
  const stored = f.fake.store.get("5002");
  const credit = stored.transactions.find((tx) => tx.kind === "REFUND");
  assert.equal(credit.status, "PENDING");
  // Reading again proves nothing while it is pending, and sends nothing.
  f.d.run("update cancellation_refunds set recheck=1");
  await f.work();
  assert.equal(f.refundRow(5002, 1).state, "done");
  assert.equal(f.refundRow(5002, 1).refund_state, "pending");
  // Any status the gateway may still complete counts the same way.
  for (const status of ["AWAITING_RESPONSE", "UNKNOWN"]) {
    credit.status = status;
    f.d.run("update cancellation_refunds set recheck=1");
    await f.work();
    assert.equal(f.refundRow(5002, 1).refund_state, "pending");
  }
  assert.deepEqual(writes(f.fake), ["CancellationRefund"]);
  // Only the successful transaction proves it.
  credit.status = "SUCCESS";
  await f.hook("refunds/create", { order_id: 5002 }).expect(200);
  await f.work();
  assert.equal(f.refundRow(5002, 1).refund_state, "verified");
  assert.deepEqual(writes(f.fake), ["CancellationRefund"]);

  // The answer is lost and the gateway has not resolved the refund: the
  // read finds it on the order, so it is never requested a second time.
  const g = fixture(t, [mixed()], {
    pendingRefund: true,
    faults: { CancellationRefund: "lost" },
  });
  assert.equal((await g.refund(5002, 1, "80.00")).state, "in_progress");
  delete g.fake.faults.CancellationRefund;
  g.d.run("update cancellation_refunds set sent=sent-120000");
  await g.work();
  assert.equal(g.refundRow(5002, 1).state, "done");
  assert.equal(g.refundRow(5002, 1).refund_state, "pending");
  assert.deepEqual(writes(g.fake), ["CancellationRefund"]);

  // A refund made elsewhere that the gateway may still complete is not
  // money this app can refund again.
  for (const status of ["PENDING", "AWAITING_RESPONSE", "UNKNOWN"]) {
    const order = mixed();
    order.transactions.push({
      id: "gid://shopify/OrderTransaction/elsewhere",
      kind: "REFUND",
      status,
      gateway: "bogus",
      amount: 1000,
      parent: order.transactions[0].id,
    });
    const h = fixture(t, [order]);
    assert.deepEqual(await h.refund(5002, 1, "80.00"), {
      ok: true,
      state: "ineligible",
      reason: "not_paid",
    });
    assert.deepEqual(writes(h.fake), []);
  }
});

test("a refund Shopify certainly refused changes nothing and can be asked again", async (t) => {
  for (const [fault, reason] of [
    ["refused", "refused"],
    ["denied", "try_again"],
  ]) {
    const f = fixture(t, [mixed()], { faults: { CancellationRefund: fault } });
    assert.deepEqual(await f.refund(5002, 1, "80.00"), {
      ok: true,
      state: "not_completed",
      reason,
      amount: "80.00",
      currencyCode: "EUR",
    });
    assert.equal(f.fake.net(f.fake.store.get("5002")), 8500);
    assert.equal(f.refundRow(5002, 1).state, "failed");
    assert.equal((await f.preview(5002)).refunds.lines[0].state, "ok");
    delete f.fake.faults.CancellationRefund;
    assert.equal((await f.refund(5002, 1, "80.00")).state, "refunded");
    assert.equal(f.fake.net(f.fake.store.get("5002")), 500);
    // A new deliberate request has its own key.
    const keys = f.fake.calls
      .filter((c) => c.name === "CancellationRefund")
      .map((c) => /key:"([^"]+)"/.exec(c.query)[1]);
    assert.equal(new Set(keys).size, 2);
  }
});

test("line refunds expire with the cancellation records", async (t) => {
  // Retention runs on the first worker pass after a start.
  for (const [age, kept] of [
    [179, true],
    [181, false],
  ]) {
    const f = fixture(t, [mixed()]);
    await f.refund(5002, 1, "80.00");
    f.d.run(
      "update cancellation_refunds set updated=?",
      Date.now() - age * day,
    );
    await f.work();
    assert.equal(Boolean(f.refundRow(5002, 1)), kept);
  }
});

test("a table from before merchant cancellations accepts the new source and keeps its rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`pragma foreign_keys=ON;
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    INSERT INTO stores VALUES('${shop}');
    CREATE TABLE cancellation_requests(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK(source IN('link','account')),
      mode TEXT NOT NULL CHECK(mode IN('full','partial')),
      state TEXT NOT NULL CHECK(state IN('pending','done','failed','review')),
      step TEXT NOT NULL CHECK(step IN('cancel_sent','cancel_job','edit','commit_sent','committed','refund_sent','complete')),
      reason TEXT,
      targets TEXT NOT NULL CHECK(json_valid(targets)),
      job TEXT,
      owed_before TEXT NOT NULL,
      refund_amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      refund_state TEXT NOT NULL DEFAULT 'none' CHECK(refund_state IN('none','pending','verified')),
      refund_key TEXT,
      refund_plan TEXT,
      refund_attempts INTEGER NOT NULL DEFAULT 0,
      refund_started INTEGER,
      label TEXT NOT NULL,
      notice TEXT NOT NULL DEFAULT 'pending' CHECK(notice IN('pending','sent','skipped')),
      recheck INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      sent INTEGER NOT NULL,
      checked INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,order_id));
    INSERT INTO cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refund_amount,currency,label,created,sent,checked,updated)
      VALUES('${shop}','1','request-1','account','partial','pending','commit_sent','[]','0.00','12.50','EUR','sealed',1,2,3,4);`);
  migrateRequests(db);
  migrateRequests(db);
  const [row] = db.prepare("select * from cancellation_requests").all();
  assert.deepEqual(
    { ...row },
    {
      shop,
      order_id: "1",
      id: "request-1",
      source: "account",
      mode: "partial",
      state: "pending",
      step: "commit_sent",
      reason: null,
      targets: "[]",
      job: null,
      owed_before: "0.00",
      refunded_before: "0",
      total_before: null,
      removed: null,
      refund_amount: "12.50",
      currency: "EUR",
      refund_state: "none",
      refund_key: null,
      refund_plan: null,
      refund_attempts: 0,
      refund_started: null,
      label: "sealed",
      notice: "pending",
      recheck: 0,
      created: 1,
      sent: 2,
      checked: 3,
      updated: 4,
      announced: 0,
      authority_checked: 0,
    },
  );
  db.exec(
    `INSERT INTO cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refund_amount,currency,label,created,sent,checked,updated)
      VALUES('${shop}','2','request-2','merchant','full','pending','cancel_sent','[]','0.00','1.00','EUR','sealed',1,2,3,4)`,
  );
  assert.throws(() =>
    db.exec(
      `INSERT INTO cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refund_amount,currency,label,created,sent,checked,updated)
        VALUES('${shop}','3','request-3','other','full','pending','cancel_sent','[]','0.00','1.00','EUR','sealed',1,2,3,4)`,
    ),
  );
  assert.equal(
    db
      .prepare(
        "select count(*) n from sqlite_master where name='cancellation_requests_work'",
      )
      .get().n,
    1,
  );
  assert.equal(
    db
      .prepare("select count(*) n from sqlite_master where name like '%_copy'")
      .get().n,
    0,
  );
  db.close();
});

test("a merchant cancellation only mails the merchant when its refund needs a check", async (t) => {
  for (const lang of ["en", "fr", "es"]) {
    const staff = notice(
      lang,
      {
        source: "merchant",
        mode: "full",
        state: "review",
        refund_state: "pending",
        refund_amount: "40.00",
        currency: "EUR",
      },
      "#5001",
    );
    const buyer = notice(
      lang,
      {
        source: "link",
        mode: "full",
        state: "review",
        refund_state: "pending",
        refund_amount: "40.00",
        currency: "EUR",
      },
      "#5001",
    );
    assert.notEqual(staff.subject, buyer.subject);
    assert.match(staff.subject, /#5001/);
    assert.match(staff.text, /PreStockIt/);
    // The note about buyer self-service belongs to buyer cancellations.
    assert.equal(staff.text.split("\n\n").length, 2);
    assert.equal(buyer.text.split("\n\n").length, 3);
  }
  // A merchant cancellation that ends in review is mailed.
  const f = fixture(t, [lamp()]);
  await f.cancel(5001, { mode: "full", amount: "40.00" });
  f.d.run(
    "update cancellation_requests set state='review',reason='refund_unverified',notice='pending'",
  );
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.match(f.mail[0].subject, /Check the refund for a cancelled preorder/);
});

test("every money message the panel can show exists in three languages", () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const source = [
    "money.js",
    "../cancellation/engine.js",
    "../cancellation/refund.js",
  ]
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  // Reasons an action or a preview can give for doing nothing.
  const reasons = new Set(
    [...source.matchAll(/reason: "([a-z_]+)"/g)].map((match) => match[1]),
  );
  for (const reason of [
    "cancellation_off",
    "order_not_found",
    "shopify_unavailable",
    "scope",
    "changed",
    "not_paid",
    "refused",
    "try_again",
    "fulfilled",
    "no_preorder",
    "unavailable",
    "not_found",
    "cancelled",
    "nothing_paid",
    "refund_unavailable",
  ])
    reasons.add(reason);
  // Reasons kept on a row for review are shown through its status word.
  for (const stored of [
    "refund_refused",
    "refund_unverified",
    "refund_unconfirmed",
    "order_changed",
    // Told to the buyer with state "pending" (engine outcome). The panel
    // shows the row's status word, "needs_review".
    "refund_review",
  ])
    reasons.delete(stored);
  for (const reason of reasons)
    assert.equal(
      html.split(" m_" + reason + ":").length - 1,
      3,
      "m_" + reason + " in en, fr and es",
    );
  for (const state of [
    "cancelled",
    "already_cancelled",
    "refunded",
    "refund_pending",
    "in_progress",
    "pending",
    "needs_review",
    "not_completed",
  ])
    assert.equal(
      html.split(" ms_" + state + ":").length - 1,
      3,
      "ms_" + state + " in en, fr and es",
    );
  for (const key of [
    "moneyOpen",
    "moneyOff",
    "moneyUnknown",
    "cancelFull",
    "cancelPartial",
    "cancelGo",
    "refundGo",
    "refundHelp",
    "confirmGo",
    "fulfill",
    "helpFulfill",
    "notifyLabel",
    "trackOne",
    "trackBad",
  ])
    assert.equal(html.split(" " + key + ":").length - 1, 3, key);
});

test("the panel cancels and refunds from the order row, on the second click only", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const { window } = new JSDOM("<main id=wrap></main>" + html, {
    runScripts: "dangerously",
  });
  const calls = [];
  let cancelled = false;
  let refunded = false;
  const requestAction = async (body) => {
    calls.push(JSON.parse(JSON.stringify(body)));
    if (body.action === "orders")
      return {
        rows: [
          {
            id: "gid://shopify/Order/5",
            label: "#5",
            adminUrl: "https://admin.shopify.com/store/demo/orders/5",
          },
        ],
      };
    if (body.action === "fulfillmentMoney")
      return {
        ok: true,
        order: "5",
        label: "#5",
        cancel: cancelled
          ? {
              state: "refunded",
              mode: "partial",
              source: "merchant",
              amount: "80.00",
              currencyCode: "EUR",
            }
          : {
              state: "eligible",
              mode: "partial",
              lines: [{ title: "Lamp", quantity: 2, shipDate: null }],
              amount: "80.00",
              currencyCode: "EUR",
            },
        refunds: {
          state: "ok",
          currencyCode: "EUR",
          lines: [
            {
              line: "11",
              title: "Lamp",
              quantity: 2,
              amount: "80.00",
              state: refunded ? "refunded" : "ok",
            },
            {
              line: "12",
              title: "Shade",
              quantity: 1,
              amount: "9.00",
              state: "ineligible",
              reason: "not_paid",
            },
          ],
        },
      };
    if (body.action === "fulfillmentRefund") {
      refunded = true;
      return {
        ok: true,
        state: "refunded",
        amount: "80.00",
        currencyCode: "EUR",
      };
    }
    if (body.action === "fulfillmentCancel") {
      cancelled = true;
      return {
        ok: true,
        state: "cancelled",
        status: "refunded",
        amount: "80.00",
        currencyCode: "EUR",
      };
    }
    throw Error("Unexpected action");
  };
  const el = (id) => window.document.getElementById(id);
  const draw = (money, canFulfill = true) =>
    window.psFeatures.fulfillment(
      el("wrap"),
      { canAct: true, canFulfill, jobs: [], money },
      {},
      requestAction,
      async () => {},
    );
  const tick = () => new Promise((done) => setTimeout(done, 15));
  const buttons = (text) =>
    [...el("fulfillmentOrders").querySelectorAll("button")].filter((button) =>
      text.test(button.textContent),
    );
  const loadOrders = async () => {
    el("fulfillmentLoadOrders").click();
    await tick();
  };

  // Staff without edit access: no money control and no note.
  draw({ enabled: true, canAct: false });
  await loadOrders();
  assert.equal(buttons(/Cancel or refund/).length, 0);
  assert.equal(el("fulfillmentMoneyNote").hidden, true);
  // The cancellation engine is off: no control, and the panel says why.
  draw({ enabled: false, canAct: true });
  await loadOrders();
  assert.equal(buttons(/Cancel or refund/).length, 0);
  assert.equal(el("fulfillmentMoneyNote").hidden, false);
  assert.match(
    el("fulfillmentMoneyNote").textContent,
    /buyer cancellation is switched off/,
  );

  draw({ enabled: true, canAct: true }, false);
  assert.equal(el("fulfillmentLoadBatches").closest("fieldset").hidden, true);
  assert.equal(el("fulfillmentApply").closest("fieldset").hidden, true);
  assert.equal(el("fulfillmentMoneyNote").hidden, true);
  await loadOrders();
  assert.equal(
    el("fulfillmentOrders").querySelector("input[type=checkbox]"),
    null,
  );
  const [open] = buttons(/Cancel or refund/);
  open.click();
  await tick();
  const text = () => el("fulfillmentOrders").textContent;
  assert.match(
    text(),
    /Remove the preorder items from the order and refund €80\.00/,
  );
  assert.match(text(), /Less than this line’s amount/);
  // Refund: the first click only arms the button.
  const [refund] = buttons(/^Refund €80\.00$/);
  refund.click();
  await tick();
  assert.match(refund.textContent, /^Confirm: Refund €80\.00$/);
  assert.equal(calls.filter((c) => c.action === "fulfillmentRefund").length, 0);
  refund.click();
  await tick();
  assert.deepEqual(
    calls.filter((c) => c.action === "fulfillmentRefund"),
    [{ action: "fulfillmentRefund", order: "5", line: "11", expect: "80.00" }],
  );
  // The view is read again after the action and shows the result.
  assert.match(text(), /€80\.00 refunded to the original payment method/);
  assert.equal(buttons(/^Refund €80\.00$/).length, 0);

  // Cancel, with a reason, also on the second click.
  const reason = el("fulfillmentOrders").querySelector("select");
  reason.value = "INVENTORY";
  const [cancel] = buttons(/^Cancel and refund €80\.00$/);
  cancel.click();
  await tick();
  assert.equal(calls.filter((c) => c.action === "fulfillmentCancel").length, 0);
  cancel.click();
  await tick();
  assert.deepEqual(
    calls.filter((c) => c.action === "fulfillmentCancel"),
    [
      {
        action: "fulfillmentCancel",
        order: "5",
        reason: "INVENTORY",
        expect: { mode: "partial", amount: "80.00" },
      },
    ],
  );
  assert.equal(buttons(/^Cancel and refund/).length, 0);
  draw({ enabled: true, canAct: false });
  assert.equal(buttons(/Cancel or refund/).length, 0);
  assert.equal(el("fulfillmentApply").closest("fieldset").hidden, false);
  window.close();
});

test("the panel starts a mark-as-fulfilled job with the notification choice and tracking", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const { window } = new JSDOM("<main id=wrap></main>" + html, {
    runScripts: "dangerously",
  });
  const calls = [];
  const requestAction = async (body) => {
    calls.push(JSON.parse(JSON.stringify(body)));
    if (body.action === "orders")
      return {
        rows: [5, 6].map((id) => ({
          id: "gid://shopify/Order/" + id,
          label: "#" + id,
          adminUrl: "https://admin.shopify.com/store/demo/orders/" + id,
        })),
      };
    return {
      ok: true,
      total: body.orders?.length ?? 1,
      counts: { planned: 0, done: 1 },
      finished: true,
      results: [],
    };
  };
  const el = (id) => window.document.getElementById(id);
  window.psFeatures.fulfillment(
    el("wrap"),
    { canAct: true, canFulfill: true, jobs: [] },
    {},
    requestAction,
    async () => {},
  );
  const tick = () => new Promise((done) => setTimeout(done, 15));
  assert.equal(el("fulfillmentShipFields").hidden, true);
  el("fulfillmentKind").value = "fulfill";
  el("fulfillmentKind").onchange();
  assert.equal(el("fulfillmentShipFields").hidden, false);
  el("fulfillmentLoadOrders").click();
  await tick();
  const boxes = [
    ...el("fulfillmentOrders").querySelectorAll("input[type=checkbox]"),
  ];
  for (const box of boxes) {
    box.checked = true;
    box.onchange();
  }
  // Tracking belongs to one parcel: two orders are refused before anything
  // is recorded.
  el("fulfillmentTrackNumber").value = "1Z999";
  el("fulfillmentApply").click();
  assert.equal(el("fulfillmentConfirm").hidden, true);
  assert.match(el("fulfillmentStatus").textContent, /one parcel/);
  boxes[1].checked = false;
  boxes[1].onchange();
  el("fulfillmentTrackUrl").value = "javascript:alert(1)";
  el("fulfillmentApply").click();
  assert.equal(el("fulfillmentConfirm").hidden, true);
  el("fulfillmentTrackUrl").value = "https://track.example.test/1Z999";
  el("fulfillmentTrackCompany").value = "UPS";
  el("fulfillmentNotify").checked = false;
  el("fulfillmentApply").click();
  assert.equal(el("fulfillmentConfirm").hidden, false);
  el("fulfillmentConfirm").click();
  await new Promise((done) => setTimeout(done, 50));
  const begun = calls.find((call) => call.action === "fulfillmentStart");
  assert.equal(begun.kind, "fulfill");
  assert.deepEqual(begun.orders, ["5"]);
  assert.equal(begun.notify, false);
  assert.deepEqual(begun.tracking, {
    number: "1Z999",
    company: "UPS",
    url: "https://track.example.test/1Z999",
  });
  window.close();
});
