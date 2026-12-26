import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import * as meter from "./meter.js";
import { pacing, queries } from "./index.js";
import { warning } from "./copy.js";

// Whether server.js consults the limit gate, as meter.js detected it.
const wired = meter.wiring.enforced;

const shop = "plans-fixture.myshopify.com";
const shopGid = "gid://shopify/Shop/11";
const day = 86400000;
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "plans",
);
const flat = (handle, amount) => ({
  handle,
  price: { __typename: "FlatRatePrice", active: true, currency: "USD", amount },
  discount: null,
  usage: null,
});
const flatMeter = (handle, perUnit) => ({
  handle,
  price: {
    __typename: "TieredPrice",
    active: true,
    currency: "USD",
    tiersMode: "VOLUME",
    tiers: [{ upTo: null, amountPerUnit: perUnit, amount: "0" }],
  },
  discount: null,
  usage: null,
});
const usageMeters = {
  lite: [
    flatMeter("preorder_order_overage", "0.2"),
    flatMeter("restock_alert_overage", "0.01"),
  ],
  pro: [
    flatMeter("preorder_order_overage", "0.1"),
    flatMeter("restock_alert_overage", "0.008"),
  ],
};
const subscriptionFor = (handle, amount, extra = {}) => ({
  shop: { id: shopGid, myshopifyDomain: shop },
  billingPeriod: "EVERY_30_DAYS",
  cancelAtEndOfCycle: false,
  trialEndsAt: null,
  pendingUpdate: null,
  currentBillingCycle: {
    startTime: new Date(Date.now() - 5 * day).toISOString(),
    endTime: new Date(Date.now() + 25 * day).toISOString(),
  },
  // A tier that offers overage carries both usage meters at one flat rate.
  // billing.js offers overage only for a meter the subscription really has.
  items: [flat(handle, amount), ...(usageMeters[handle] ?? [])],
  ...extra,
});
const order = (
  id,
  { plan = "900", test: isTest = false, at = Date.now() } = {},
) => ({
  id: "gid://shopify/Order/" + id,
  test: isTest,
  createdAt: new Date(at).toISOString(),
  lineItems: {
    nodes: [
      { sellingPlan: null },
      {
        sellingPlan: plan && {
          sellingPlanId: "gid://shopify/SellingPlan/" + plan,
        },
      },
    ],
  },
});

// Everything external is faked here: Shopify Admin, the Partner API, the App
// Events API and the mail provider. Any other request fails the test.
function fixture(t, { flag = "1", plan = ["lite", "10"], extra = {} } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "client-id",
    SHOPIFY_API_SECRET: "client-secret",
    PARTNER_ID: "123",
    PARTNER_TOKEN: "partner-token",
    APP_ID: "456",
    APP_HANDLE: "prestockit",
    BETA_PLAN: "free",
    RESEND_API_KEY: "mail-key",
    MAIL_FROM: "PreStockIt <app@example.test>",
    QA_INBOX: "merchant@example.test",
    PLAN_TIERS: JSON.stringify({
      free: { orders: 2, alerts: 2 },
      lite: { orders: 5, alerts: 5 },
    }),
    ...(flag === null ? {} : { FEATURE_PLANS: flag }),
    ...extra,
  };
  const world = {
    subscription: plan && subscriptionFor(...plan),
    partnerDown: false,
    orders: new Map(),
    sweep: [],
    sweepReads: [],
    sweepFail: [],
    orderReads: [],
    pageSize: 25,
    ordersDown: false,
    eventStatus: [],
    events: [],
    tokens: 0,
    partner: 0,
    mail: [],
    hosts: new Set(),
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
          aud: "client-id",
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
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    world.hosts.add(hostname);
    const body = JSON.parse(init.body);
    if (hostname === "partners.shopify.com") {
      world.partner++;
      assert.equal(init.headers["X-Shopify-Access-Token"], "partner-token");
      assert.doesNotMatch(body.query, /mutation/);
      if (world.partnerDown) return Response.json({}, { status: 503 });
      return Response.json({
        data: { activeSubscription: world.subscription },
      });
    }
    if (hostname === "api.shopify.com") {
      if (pathname === "/auth/access_token") {
        world.tokens++;
        assert.deepEqual(body, {
          client_id: "client-id",
          client_secret: "client-secret",
          grant_type: "client_credentials",
        });
        return Response.json({
          access_token: "events-token",
          token_type: "Bearer",
        });
      }
      assert.equal(pathname, "/app/2026-10/events");
      assert.equal(init.headers.Authorization, "Bearer events-token");
      world.events.push(body);
      const status = world.eventStatus.shift() ?? 202;
      if (status === "lost") throw Error("socket hang up");
      return Response.json({ success: status === 202 }, { status });
    }
    assert.equal(hostname, shop);
    const { query, variables } = body;
    assert.match(
      query,
      /^\s*query\b/,
      "the plans feature never writes to Shopify",
    );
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
    if (/query Store\b/.test(query))
      return Response.json({ data: { shop: { id: shopGid } } });
    if (/PlansContact/.test(query))
      return Response.json({
        data: { shop: { email: "merchant@example.test" } },
      });
    // An order with `pages` has more lines than one read returns.
    const paged = (found, page) =>
      found?.pages
        ? {
            ...found,
            pages: undefined,
            lineItems: {
              nodes: found.pages[page] ?? [],
              pageInfo: {
                hasNextPage: page + 1 < found.pages.length,
                endCursor: String(page + 1),
              },
            },
          }
        : found;
    if (/PlansOrder/.test(query)) {
      assert.equal(query, queries.order);
      world.orderReads.push(variables);
      if (world.ordersDown)
        return Response.json({ errors: [{ message: "Access denied" }] });
      return Response.json({
        data: {
          order:
            paged(
              world.orders.get(variables.id.split("/").pop()),
              Number(variables.after ?? 0),
            ) ?? null,
        },
      });
    }
    if (/PlansSweep/.test(query)) {
      assert.equal(query, queries.sweep);
      if (world.ordersDown)
        return Response.json({ errors: [{ message: "Access denied" }] });
      // Like Shopify, only orders created at or after the filter time.
      const since = Date.parse(
        /^created_at:>='(\d{4}-[^']+)'$/.exec(variables.filter)?.[1],
      );
      assert.ok(Number.isSafeInteger(since), variables.filter);
      world.sweepReads.push({ since, after: variables.after });
      if (world.sweepFail.shift())
        return Response.json({ errors: [{ message: "Throttled" }] });
      const found = world.sweep.filter(
        (entry) => Date.parse(entry.createdAt) >= since,
      );
      const start = Number(variables.after ?? 0);
      return Response.json({
        data: {
          orders: {
            nodes: found
              .slice(start, start + world.pageSize)
              .map((entry) => paged(entry, 0)),
            pageInfo: {
              hasNextPage: found.length > start + world.pageSize,
              endCursor: String(start + world.pageSize),
            },
          },
        },
      });
    }
    throw Error("Unexpected Shopify request");
  };
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    world.mail.push(JSON.parse(init.body));
    return Response.json({ id: "mail-" + world.mail.length });
  };
  const { app, d, work } = build(env, () => api, { features, deliver });
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  d.run("insert into plans(shop,plan) values(?,'900')", shop);
  d.run("insert into items(shop,id,title) values(?,'1','Shirt')", shop);
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + topic)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  let jobs = 0;
  const alertSent = (accepted = true) => {
    const key = "job-" + ++jobs;
    d.run(
      "insert into alerts(shop,id,recipient,code,created) values(?,'1',?,?,?)",
      shop,
      key,
      key,
      Date.now(),
    );
    d.run(
      "insert into mail_jobs(shop,job,kind,state,alert_code,provider_tag,started,updated,attempts) values(?,?,?,?,?,?,?,?,1)",
      shop,
      key,
      "restock",
      accepted ? "accepted" : "processing",
      key,
      accepted ? "tag-" + key : null,
      Date.now(),
      Date.now(),
    );
    return key;
  };
  const used = (kind) =>
    d.one(
      "select count(*) n from plans_usage where shop=? and kind=?",
      shop,
      kind,
    ).n;
  const gate = (kind) => meter.planGate(d, env, shop, kind);
  return { app, d, work, env, world, admin, hook, alertSent, used, gate };
}
function silence(t) {
  const lines = [];
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  return lines;
}
const choose = (orders, alerts = "pause", cap = null) => ({
  action: "plansChoose",
  orders,
  alerts,
  cap,
});

test("order webhooks are verified, queued once and counted from Shopify's own order", async (t) => {
  const lines = silence(t);
  const { hook, work, world, used, d } = fixture(t);
  await hook("orders/create", { id: 501 }, false).expect(401);
  assert.equal(d.one("select count(*) n from plans_events").n, 0);
  world.orders.set("501", order("501"));
  world.orders.set("502", order("502", { plan: "111" }));
  world.orders.set("503", order("503", { test: true }));
  world.orders.set("504", order("504", { plan: null }));
  // The payload's own line items are never trusted: it only names the order.
  await hook("orders/create", {
    id: 501,
    line_items: [{ selling_plan_allocation: { selling_plan: { id: 1 } } }],
    email: "buyer@example.test",
  }).expect(200);
  await hook("orders/create", { id: 501 }).expect(200);
  await hook("orders/paid", { id: 501 }).expect(200);
  for (const id of [502, 503, 504, 505])
    await hook("orders/paid", { id }).expect(200);
  await hook("orders/create", { id: "not-an-order" }).expect(200);
  await hook("orders/create", {}).expect(200);
  assert.deepEqual(
    d
      .all("select order_id from plans_events order by order_id")
      .map((r) => r.order_id),
    ["501", "502", "503", "504", "505"],
  );
  assert.ok(
    !JSON.stringify(d.all("select * from plans_events")).includes("buyer"),
  );
  await work();
  // Only the real order with this app's selling plan counts.
  assert.equal(used("orders"), 1);
  assert.equal(
    d.one("select key from plans_usage where kind='orders'").key,
    "501",
  );
  assert.equal(d.one("select count(*) n from plans_events").n, 0);
  // A redelivered webhook after counting changes nothing.
  await hook("orders/paid", { id: 501 }).expect(200);
  await work();
  assert.equal(used("orders"), 1);
  assert.ok(!lines.some((line) => /buyer|501/.test(line)), lines.join("\n"));
});

test("the hourly sweep finds orders without a webhook, and alerts count once the provider accepted them", async (t) => {
  silence(t);
  const { work, world, used, alertSent, d } = fixture(t);
  world.sweep = Array.from({ length: 30 }, (_, i) =>
    order(String(700 + i), { plan: i % 2 ? "900" : "111" }),
  );
  alertSent();
  alertSent();
  alertSent(false);
  await work();
  // Two pages of 25 per pass cover all 30 orders: 15 use our plan.
  assert.equal(used("orders"), 15);
  assert.equal(used("alerts"), 2);
  assert.equal(d.one("select sweep_cursor c from plans_state").c, null);
  const partner = world.partner;
  world.sweep.push(order("800"));
  alertSent();
  await work();
  // Not yet due again, and the plan is not re-read on every pass.
  assert.equal(used("orders"), 15);
  assert.equal(used("alerts"), 3);
  assert.equal(world.partner, partner);
  d.run("update plans_state set swept=swept-?", 2 * 3600000);
  await work();
  assert.equal(used("orders"), 16);
  // Deleting the mail rows later (retention, a buyer's removal) keeps the count.
  d.run("delete from alerts where shop=?", shop);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
  await work();
  assert.equal(used("alerts"), 3);
});

test("a shop that cannot read orders is reported, not failed", async (t) => {
  const lines = silence(t);
  const { work, world, hook, admin, app } = fixture(t);
  world.ordersDown = true;
  await hook("orders/create", { id: 501 }).expect(200);
  for (let pass = 0; pass < 3; pass++) await work();
  await request(app).get("/health").expect(200);
  assert.ok(!lines.some((line) => /Feature tick failed/.test(line)));
  const { body } = await admin({ action: "plansRefresh" }).expect(200);
  assert.equal(body.plans.ordersUnavailable, true);
});

test("the choice is the owner's: unauthenticated, forged, staff and malformed requests change nothing", async (t) => {
  silence(t);
  const { admin, d, world } = fixture(t);
  await admin(choose("overage"), null).expect(401);
  await admin(choose("overage"), "forged").expect(401);
  await admin(choose("overage"), "staff").expect(403, {
    error: "staff_access",
  });
  for (const bad of [
    { action: "plansChoose" },
    { ...choose("overage"), cap: -1 },
    { ...choose("overage"), cap: "5" },
    { ...choose("always") },
    { ...choose("overage"), shop: "other.myshopify.com" },
    { ...choose("overage"), language: "de" },
  ])
    await admin(bad).expect(400);
  assert.equal(
    d.one("select count(*) n from plans_state where orders_mode='overage'").n,
    0,
  );
  // The plan cannot be verified: nothing is saved.
  world.partnerDown = true;
  assert.deepEqual((await admin(choose("overage")).expect(200)).body, {
    ok: false,
    reason: "unverified",
  });
  world.partnerDown = false;
  world.subscription = null;
  assert.deepEqual((await admin(choose("overage")).expect(200)).body, {
    ok: false,
    reason: "unverified",
  });
  // The free plan offers no overage, but pausing can always be chosen.
  world.subscription = subscriptionFor("free", "0");
  assert.deepEqual((await admin(choose("overage")).expect(200)).body, {
    ok: false,
    reason: "not_offered",
  });
  assert.equal(
    d.one("select count(*) n from plans_state where orders_mode='overage'").n,
    0,
  );
  assert.equal((await admin(choose("pause")).expect(200)).body.ok, true);
  // Only an order meter. The owner cannot accept an unknown alert rate.
  world.subscription = subscriptionFor("lite", "10", {
    items: [flat("lite", "10"), usageMeters.lite[0]],
  });
  assert.deepEqual((await admin(choose("pause", "overage")).expect(200)).body, {
    ok: false,
    reason: "not_offered",
  });
  world.subscription = subscriptionFor("lite", "10");
  const saved = (
    await admin({ ...choose("overage", "pause", 3), language: "fr" }).expect(
      200,
    )
  ).body;
  assert.equal(saved.ok, true);
  assert.equal(saved.plans.usage.orders.mode, "overage");
  assert.equal(saved.plans.usage.alerts.mode, "pause");
  assert.equal(saved.plans.cap, 3);
  assert.equal(saved.plans.language, "fr");
  const row = meter.state(d, shop);
  assert.equal(row.consent.orders, 0.2);
  assert.equal(row.consent.alerts, null);
  // Staff see usage but neither charges nor the cap.
  const staff = (await admin({ action: "plansRefresh" }, "staff").expect(200))
    .body.plans;
  assert.equal(staff.owner, false);
  assert.equal(staff.usage.orders.limit, 5);
  for (const key of ["next", "cap", "charges", "reported"])
    assert.equal(key in staff, false);
  await admin({ action: "plansRefresh", extra: 1 }).expect(400);
  await admin({ action: "plansRefresh" }, null).expect(401);
});

test("at the limit new preorders pause by default, and chosen overage is reported to Shopify exactly once per unit", async (t) => {
  silence(t);
  const { work, world, admin, used, gate, d, app } = fixture(t);
  const sold = (from, count) => {
    for (let i = 0; i < count; i++) world.sweep.push(order(String(from + i)));
    d.run("update plans_state set swept=NULL");
  };
  await work();
  sold(100, 5);
  await work();
  assert.equal(used("orders"), 5);
  // Default: pause. Only new preorders are affected.
  assert.deepEqual(gate("orders"), { allowed: false, reason: "limit" });
  assert.equal(gate("alerts").allowed, true);
  await request(app)
    .post("/proxy/f/plans/gate?shop=" + shop)
    .send({})
    .expect(401);
  await request(app)
    .post("/proxy/f/plans/gate?shop=" + shop + "&signature=good")
    .send({})
    .expect(200, { orders: false, alerts: true });
  // Orders that still arrive while paused are counted and free.
  sold(200, 1);
  await work();
  assert.equal(used("orders"), 6);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal(world.events.length, 0);

  assert.equal((await admin(choose("overage")).expect(200)).body.ok, true);
  assert.deepEqual(gate("orders"), { allowed: true, reason: "overage" });
  // The first event's response is lost, the second attempt is throttled.
  world.eventStatus = ["lost", 429];
  sold(300, 2);
  await work();
  assert.equal(used("orders"), 8);
  assert.equal(world.events.length, 1);
  assert.deepEqual(
    d
      .all("select state,attempts from plans_charges order by rowid")
      .map((row) => ({ ...row })),
    [
      { state: "retry", attempts: 1 },
      { state: "pending", attempts: 0 },
    ],
  );
  await work();
  assert.equal(world.events.length, 2);
  await work();
  await work();
  // Two units, two accepted events. The retries reused the same key.
  assert.equal(world.events.length, 4);
  assert.deepEqual(
    d.all("select state from plans_charges").map((r) => r.state),
    ["accepted", "accepted"],
  );
  const keys = world.events.map((event) => event.idempotency_key);
  assert.equal(keys[0], keys[1]);
  assert.equal(keys[1], keys[2]);
  assert.notEqual(keys[2], keys[3]);
  for (const event of world.events) {
    assert.deepEqual(Object.keys(event).sort(), [
      "attributes",
      "event_handle",
      "idempotency_key",
      "shop_id",
      "timestamp",
    ]);
    assert.equal(event.shop_id, shopGid);
    assert.equal(event.event_handle, "preorder_order_overage");
    assert.deepEqual(event.attributes, { value: 1 });
    assert.match(event.idempotency_key, /^ps_[0-9a-f]{48}$/);
    assert.ok(!Number.isNaN(Date.parse(event.timestamp)));
    // No order number or other buyer-linked value leaves the app. (The key
    // is random hex and the timestamp a time, so either can contain "300"
    // by chance: the key is checked against the stored rows instead.)
    const { idempotency_key: key, timestamp, ...rest } = event;
    assert.doesNotMatch(JSON.stringify(rest), /30[01]/);
    assert.ok(
      d.one("select 1 from plans_charges where id=? and key<>?", key, key),
    );
    assert.equal(
      timestamp,
      new Date(
        d.one("select at from plans_charges where id=?", key).at,
      ).toISOString(),
    );
  }
  assert.equal(world.tokens, 1);
  await work();
  assert.equal(world.events.length, 4);

  const view = (await admin({ action: "plansRefresh" }).expect(200)).body.plans;
  assert.equal(view.usage.orders.used, 8);
  assert.equal(view.usage.orders.level, "limit");
  assert.equal(view.usage.orders.paused, false);
  assert.equal(view.usage.orders.billedUnits, 2);
  assert.equal(view.next.amount, 10.4);
  assert.equal(view.next.plan, 10);
  assert.equal(view.next.overage, 0.4);
  assert.deepEqual(view.charges, { waiting: 0, unbilled: 0 });
  // Choosing to pause again stops further charges at once.
  await admin(choose("pause")).expect(200);
  assert.equal(gate("orders").allowed, false);
  sold(400, 1);
  await work();
  assert.equal(used("orders"), 9);
  assert.equal(world.events.length, 4);
  // Nothing but reads, usage events and the token request ever left.
  assert.deepEqual([...world.hosts].sort(), [
    "api.shopify.com",
    "partners.shopify.com",
    shop,
  ]);
});

test("a delayed webhook and sweep count pre-consent orders without billing them", async (t) => {
  silence(t);
  const { work, world, admin, d, hook, used } = fixture(t);
  const before = Date.now() - 60000;
  for (let i = 0; i < 5; i++)
    world.sweep.push(order(String(100 + i), { at: before - 3600000 }));
  await work();
  assert.equal(used("orders"), 5);
  await admin(choose("overage")).expect(200);
  world.orders.set("201", order("201", { at: before - 20 * 60000 }));
  await hook("orders/create", { id: 201 }).expect(200);
  world.sweep.push(order("202", { at: before }), order("203"));
  d.run("update plans_state set swept=NULL");
  await work();
  assert.equal(used("orders"), 8);
  assert.equal(world.events.length, 1);
  assert.deepEqual(
    d.all("select key from plans_charges").map((row) => row.key),
    ["203"],
  );
});

test("a refused usage event is never resent and is shown as not billed", async (t) => {
  silence(t);
  const { work, world, admin, d } = fixture(t);
  await work();
  await admin(choose("overage")).expect(200);
  for (let i = 0; i < 6; i++) world.sweep.push(order(String(100 + i)));
  d.run("update plans_state set swept=NULL");
  world.eventStatus = [403];
  await work();
  await work();
  assert.equal(world.events.length, 1);
  assert.equal(d.one("select state from plans_charges").state, "failed");
  const view = (await admin({ action: "plansRefresh" }).expect(200)).body.plans;
  assert.deepEqual(view.charges, { waiting: 0, unbilled: 1 });
  assert.equal(view.next.amount, 10);
  // A charge whose billing cycle has closed is dropped, never moved.
  d.run("update plans_charges set state='pending',period=period-1");
  await work();
  assert.equal(d.one("select state from plans_charges").state, "expired");
  assert.equal(world.events.length, 1);
});

test("the plan is never changed and a lost plan check keeps the last verified state", async (t) => {
  silence(t);
  const { work, world, admin, gate, d, used } = fixture(t, {
    plan: ["free", "0"],
  });
  await work();
  for (let i = 0; i < 2; i++) world.sweep.push(order(String(100 + i)));
  d.run("update plans_state set swept=NULL");
  await work();
  assert.equal(used("orders"), 2);
  assert.equal(gate("orders").allowed, false);
  const before = meter.state(d, shop).snapshot;
  assert.equal(before.tier, "free");
  world.partnerDown = true;
  d.run("update plans_state set checked=checked-?", 3600000);
  await work();
  assert.deepEqual(meter.state(d, shop).snapshot, before);
  // The merchant upgrades in Shopify. The app only reads the new plan.
  world.partnerDown = false;
  world.subscription = subscriptionFor("pro", "29", {
    currentBillingCycle: null,
    trialEndsAt: new Date(Date.now() + 14 * day).toISOString(),
  });
  const view = (await admin({ action: "plansRefresh" }).expect(200)).body.plans;
  assert.equal(view.tier, "pro");
  assert.equal(view.usage.orders.limit, 400);
  assert.ok(view.trial.ends > Date.now());
  assert.equal(view.next.trial, true);
  assert.equal(view.next.amount, 29);
  assert.equal(gate("orders").allowed, true);
  assert.deepEqual(
    view.tiers.map((tier) => [tier.tier, tier.price, tier.orders, tier.alerts]),
    [
      ["free", 0, 2, 2],
      ["lite", 10, 5, 5],
      ["pro", 29, 400, 3000],
      ["unlimited", 69, null, null],
    ],
  );
  assert.ok(view.capabilities.length > 10);
});

test("one warning email is sent at 80% and one at 100%, in the saved language, with no buyer data", async (t) => {
  silence(t);
  meter.wiring.enforced = true;
  t.after(() => (meter.wiring.enforced = wired));
  const { work, world, admin, alertSent, d } = fixture(t);
  await work();
  for (let i = 0; i < 3; i++) alertSent();
  await work();
  assert.equal(world.mail.length, 0);
  alertSent();
  await work();
  await work();
  assert.equal(world.mail.length, 1);
  assert.deepEqual(world.mail[0].to, ["merchant@example.test"]);
  // No language saved yet: all three.
  assert.match(world.mail[0].subject, /80% of the restock alerts/);
  assert.match(world.mail[0].text, /new alert signups pause/);
  assert.match(world.mail[0].text, /never changes automatically/);
  assert.match(world.mail[0].text, /ne change jamais automatiquement/);
  assert.match(world.mail[0].text, /nunca cambia automáticamente/);
  await admin({ ...choose("pause"), language: "es" }).expect(200);
  alertSent();
  await work();
  await work();
  assert.equal(world.mail.length, 2);
  assert.match(world.mail[1].subject, /todas las alertas de reposición/);
  assert.match(
    world.mail[1].text,
    /Las alertas ya en cola se envían igualmente/,
  );
  assert.doesNotMatch(world.mail[1].text, /never changes/);
  for (const mail of world.mail)
    assert.doesNotMatch(JSON.stringify(mail), /job-|buyer|tag-/);
  // The address is read from Shopify for the send and never stored.
  assert.doesNotMatch(
    JSON.stringify([
      d.all("select * from plans_state"),
      d.all("select * from feature_mail"),
    ]),
    /merchant@example\.test/,
  );
  alertSent();
  await work();
  assert.equal(world.mail.length, 2);
});

test("with the flag off the feature is inert, but erasure and retention still run", async (t) => {
  silence(t);
  for (const flag of [null, "0", "true"]) {
    const { admin, app, hook, work, world, d, gate, alertSent } = fixture(t, {
      flag,
    });
    await admin(choose("pause")).expect(400);
    await admin({ action: "plansRefresh" }).expect(400);
    await request(app)
      .post("/proxy/f/plans/gate?shop=" + shop + "&signature=good")
      .send({})
      .expect(404);
    await hook("orders/create", { id: 501 }).expect(400);
    const page = await request(app)
      .get("/?shop=" + shop)
      .expect(200);
    assert.ok(!page.text.includes("plansPanel"));
    const old = Date.now() - meter.RETENTION - day;
    d.run(
      "insert into plans_usage(shop,kind,key,at,recorded) values(?,?,?,?,?)",
      shop,
      "orders",
      "old",
      old,
      old,
    );
    for (const id of ["77", "78"])
      d.run(
        "insert into plans_usage(shop,kind,key,at,recorded) values(?,?,?,?,?)",
        shop,
        "orders",
        id,
        Date.now(),
        Date.now(),
      );
    world.sweep.push(order("900"));
    alertSent();
    await work();
    // No metering, no plan read, no usage event.
    assert.equal(world.partner, 0);
    assert.equal(world.events.length, 0);
    assert.deepEqual(
      d.all("select key from plans_usage order by key").map((r) => r.key),
      ["77", "78"],
    );
    assert.deepEqual(gate("orders"), { allowed: true, reason: "off" });
    await hook(
      "customers/redact",
      { shop_domain: shop, customer: { id: 3 }, orders_to_redact: [77] },
      false,
    ).expect(401);
    await hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 3 },
      orders_to_redact: [77],
    }).expect(200);
    const keys = d
      .all("select key from plans_usage order by key")
      .map((r) => r.key);
    assert.equal(keys.length, 2);
    assert.ok(keys.includes("78") && !keys.includes("77"));
    await hook("app/uninstalled", {}).expect(200);
    assert.equal(d.one("select count(*) n from plans_usage").n, 0);
  }
});

test("the dashboard load carries the plans view and never fails the dashboard", async (t) => {
  silence(t);
  const { d, env, world } = fixture(t);
  const feature = features[0].feature;
  const ctx = (staff, entitlement) => ({
    d,
    env,
    shop,
    now: Date.now(),
    staff,
    entitlement,
  });
  let reads = 0;
  const verified = async () => {
    reads++;
    return {
      allowed: true,
      tier: "lite",
      limits: { orders: 5, alerts: 5 },
      price: 10,
      cycle: { start: Date.now() - day, end: Date.now() + day },
      overage: { orders: 0.2, alerts: 0.01 },
      billingPeriod: "EVERY_30_DAYS",
      charge: { plan: 10 },
    };
  };
  const owner = await feature.load(ctx({ owner: { id: "1" } }, verified));
  assert.equal(owner.owner, true);
  assert.equal(owner.verified, true);
  assert.equal(owner.next.amount, 10);
  // A second load within a minute reuses the verified snapshot.
  const staff = await feature.load(ctx({}, verified));
  assert.equal(reads, 1);
  assert.equal(staff.owner, false);
  assert.equal(staff.next, undefined);
  d.run("update plans_state set checked=checked-?", 120000);
  const failing = await feature.load(
    ctx({ owner: { id: "1" } }, async () => {
      throw Error("Billing unavailable");
    }),
  );
  assert.equal(failing.verified, true);
  assert.equal(failing.tier, "lite");
  assert.equal(world.partner, 0);
});

// Shopify's published cost rules: an object costs 1 point, a connection costs
// 2 points plus `first` times everything selected for one of its nodes, and
// scalars are free. One query may never cost more than 1,000 points.
function queryCost(query) {
  const tokens = query.match(/[{}()]|[^{}()\s]+/g);
  let at = tokens.indexOf("{");
  const selection = () => {
    // tokens[at] is "{". Returns the cost of the fields inside it.
    let cost = 0;
    at++;
    while (tokens[at] !== "}") {
      const name = tokens[at++];
      let first = null;
      if (tokens[at] === "(") {
        const from = at;
        while (tokens[at] !== ")") at++;
        const size = /first:(\d+)/.exec(tokens.slice(from, ++at).join(""));
        if (size) first = Number(size[1]);
      }
      if (tokens[at] !== "{") continue;
      if (first == null) {
        cost += 1 + selection();
        continue;
      }
      // A connection: `nodes` is paid once per returned object.
      let perNode = 0;
      let once = 0;
      at++;
      while (tokens[at] !== "}") {
        const child = tokens[at++];
        if (tokens[at] !== "{") continue;
        if (child === "nodes" || child === "edges") perNode += 1 + selection();
        else once += 1 + selection();
      }
      at++;
      cost += 2 + once + first * perNode;
      void name;
    }
    at++;
    return cost;
  };
  return selection();
}

test("the order queries stay well under Shopify's 1,000-point limit for one query", () => {
  // The estimator itself, on the query Shopify rejected: 25 orders of 100
  // lines each.
  assert.equal(
    queryCost(
      "query($a:String){orders(first:25,after:$a){pageInfo{hasNextPage} nodes{id lineItems(first:100){nodes{sellingPlan{sellingPlanId}}}}}}",
    ),
    2 + 1 + 25 * (1 + 2 + 100 * 2),
  );
  assert.equal(queryCost("query{shop{email}}"), 1);
  const sizes = (query) =>
    [...query.matchAll(/first:(\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(sizes(queries.sweep), [25, 12]);
  assert.deepEqual(sizes(queries.order), [250]);
  for (const [name, query] of Object.entries(queries)) {
    const cost = queryCost(query);
    assert.ok(cost > 0 && cost <= 800, name + " costs " + cost + " points");
  }
  // The sweep must report truncated orders, and the single-order query must
  // be able to page through every line.
  assert.match(queries.sweep, /lineItems\(first:12\)\{pageInfo\{hasNextPage\}/);
  assert.match(
    queries.order,
    /lineItems\(first:250,after:\$after\)\{pageInfo\{hasNextPage endCursor\}/,
  );
});

test("a swept order with more lines than the sweep reads is read on its own, through every page of lines", async (t) => {
  silence(t);
  const { work, world, used, d } = fixture(t);
  const ours = {
    sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/900" },
  };
  const plain = { sellingPlan: null };
  const long = (id, pages) => {
    const { lineItems, ...rest } = order(id);
    void lineItems;
    return { ...rest, pages };
  };
  // Our plan is on a line the sweep's first 12 do not include.
  const late = long("901", [[plain], [plain], [plain, ours]]);
  // Our plan is among the first lines: counted by the sweep itself.
  const early = long("902", [[ours], [plain]]);
  // Many lines, none of them ours.
  const none = long("903", [[plain], [plain]]);
  for (const entry of [late, early, none]) {
    world.sweep.push(entry);
    world.orders.set(entry.id.split("/").pop(), entry);
  }
  await work();
  assert.equal(used("orders"), 1);
  assert.deepEqual(
    d
      .all("select order_id from plans_events order by order_id")
      .map((r) => r.order_id),
    ["901", "903"],
  );
  assert.equal(world.orderReads.length, 0);
  await work();
  assert.equal(used("orders"), 2);
  assert.deepEqual(
    d
      .all("select key from plans_usage where kind='orders' order by key")
      .map((r) => r.key),
    ["901", "902"],
  );
  assert.equal(d.one("select count(*) n from plans_events").n, 0);
  assert.deepEqual(
    world.orderReads.map((read) => [read.id.split("/").pop(), read.after]),
    [
      ["901", null],
      ["901", "1"],
      ["901", "2"],
      ["903", null],
      ["903", "1"],
    ],
  );
});

test("a failed sweep is read again from the last completed one, and a period boundary is not skipped", async (t) => {
  silence(t);
  const { work, world, used, d } = fixture(t);
  const hour = 3600000;
  const due = () => d.run("update plans_state set swept=swept-?", 2 * hour);
  const state = () => d.one("select * from plans_state");
  await work();
  const first = state();
  assert.equal(world.sweepReads.length, 1);
  assert.equal(first.sweep_done, first.sweep_started);
  // The very first sweep covers the current period.
  assert.equal(
    world.sweepReads[0].since,
    Date.parse(world.subscription.currentBillingCycle.startTime),
  );

  // An order arrives, its webhook is missed and the next sweep fails.
  world.sweep.push(order("611"));
  world.sweepFail.push(true);
  due();
  await work();
  assert.equal(used("orders"), 0);
  assert.equal(state().sweep_done, first.sweep_done);
  assert.equal(state().orders_failed, 1);
  // Not retried on every pass.
  await work();
  assert.equal(world.sweepReads.length, 2);
  // The retry starts from the sweep that completed, not from the failed one.
  due();
  // Pretend the failed attempt was long ago, as after hours of outage.
  d.run("update plans_state set sweep_started=sweep_started+?", 5 * hour);
  await work();
  assert.equal(world.sweepReads.length, 3);
  assert.equal(world.sweepReads[2].since, first.sweep_done - 600000);
  assert.equal(used("orders"), 1);
  assert.equal(state().orders_failed, 0);
  assert.ok(state().sweep_done > first.sweep_done);

  // A sweep that fails on its second page starts over, in full.
  world.pageSize = 1;
  world.sweep.push(order("612"), order("613"), order("614"));
  world.sweepFail.push(false, true);
  const before = state().sweep_done;
  due();
  await work();
  assert.equal(state().sweep_cursor, null);
  assert.equal(state().sweep_done, before);
  due();
  await work(); // pages 1 and 2
  assert.notEqual(state().sweep_cursor, null);
  assert.equal(state().sweep_done, before);
  await work(); // pages 3 and 4
  assert.equal(state().sweep_cursor, null);
  assert.ok(state().sweep_done > before);
  assert.equal(used("orders"), 4);
  for (const read of world.sweepReads.slice(3))
    assert.equal(read.since, before - 600000);

  // An order created after the last sweep of a period, just before the
  // period ended, is still found by the first sweep of the next period.
  world.pageSize = 25;
  const done = state().sweep_done;
  world.sweep.push(order("615", { at: done + 60000 }));
  world.subscription.currentBillingCycle = {
    startTime: new Date(done + 120000).toISOString(),
    endTime: new Date(done + 30 * day).toISOString(),
  };
  d.run("update plans_state set checked=0");
  due();
  // The clock of the app is the real one, so move the snapshot instead.
  const snapshot = JSON.parse(state().snapshot);
  snapshot.cycle = { start: done + 120000, end: done + 30 * day };
  d.run(
    "update plans_state set snapshot=?,checked=?",
    JSON.stringify(snapshot),
    Date.now(),
  );
  await work();
  assert.equal(world.sweepReads.at(-1).since, done - 600000);
  assert.ok(world.sweepReads.at(-1).since < snapshot.cycle.start);
  assert.equal(used("orders"), 5);
  // Counted in its own period, never billed.
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
});

test("the warning email never says paused while the storefront does not consult the gate", async (t) => {
  silence(t);
  meter.wiring.enforced = false;
  t.after(() => (meter.wiring.enforced = wired));
  const { work, world, alertSent } = fixture(t);
  await work();
  for (let i = 0; i < 5; i++) alertSent();
  await work();
  await work();
  assert.equal(world.mail.length, 1);
  assert.match(world.mail[0].subject, /all the restock alerts/);
  for (const phrase of [
    /Pausing at the limit is not switched on yet, so new alert signups continue and the extra alerts are not billed/,
    /La suspension à la limite n’est pas encore activée/,
    /La pausa al llegar al límite aún no está activada/,
  ])
    assert.match(world.mail[0].text, phrase);
  assert.doesNotMatch(
    world.mail[0].text,
    /are paused|sont suspendues|están en pausa/,
  );
  // Every language and both thresholds, for both kinds.
  for (const language of ["en", "fr", "es"])
    for (const kind of ["orders", "alerts"])
      for (const reached of [80, 100]) {
        const details = {
          kind,
          reached,
          used: 4,
          limit: 5,
          overage: false,
          unit: null,
          shop,
        };
        const open = warning(language, { ...details, enforced: false }).text;
        const closed = warning(language, { ...details, enforced: true }).text;
        assert.notEqual(open, closed);
        assert.doesNotMatch(
          open,
          /are paused|pause until|sont suspendues|están en pausa|se pausan/,
        );
        assert.match(closed, /pause|suspendues|pausa/);
      }
});

// ---------------------------------------------------------------------------
// Hardening: exactly-once counting, never billing on the wrong plan, and
// what a billing outage may and may not do.

// A usage meter as the Partner API reports it: its own subscription item,
// whose handle is the meter's event handle, with a TieredPrice.
const meterItem = (handle, perUnit) => ({
  handle,
  price: {
    __typename: "TieredPrice",
    active: true,
    currency: "USD",
    tiersMode: "VOLUME",
    tiers: [{ upTo: null, amountPerUnit: perUnit, amount: "0" }],
  },
  discount: null,
  usage: null,
});
const charges = (d) =>
  d
    .all("select state,attempts,unit from plans_charges order by rowid")
    .map((row) => ({ ...row }));

test("an order is one unit however often Shopify names it, and a later cancellation or edit changes neither the count nor the bill", async (t) => {
  silence(t);
  const { work, world, hook, admin, used, d } = fixture(t);
  await work();
  await admin(choose("overage")).expect(200);
  for (let i = 0; i < 5; i++) {
    world.orders.set(String(600 + i), order(String(600 + i)));
    await hook("orders/create", { id: 600 + i }).expect(200);
  }
  await work();
  assert.equal(used("orders"), 5);
  assert.equal(world.events.length, 0);
  // The sixth order is above the included five. Its create and paid
  // webhooks both arrive, each of them twice, and the sweep sees it too.
  world.orders.set("700", order("700"));
  world.sweep.push(order("700"));
  for (const topic of ["orders/create", "orders/create", "orders/paid"])
    await hook(topic, { id: 700 }).expect(200);
  await hook("orders/paid", { id: "700" }).expect(200);
  d.run("update plans_state set swept=NULL");
  await work();
  assert.equal(used("orders"), 6);
  assert.deepEqual(charges(d), [
    { state: "accepted", attempts: 1, unit: 2000 },
  ]);
  assert.equal(world.events.length, 1);
  // Redelivery and replay after it was counted and billed: nothing new.
  await hook("orders/create", { id: 700 }).expect(200);
  await hook("orders/paid", { id: 700 }).expect(200);
  d.run("update plans_state set swept=NULL,sweep_done=NULL");
  await work();
  await work();
  assert.equal(used("orders"), 6);
  assert.equal(d.one("select count(*) n from plans_charges").n, 1);
  assert.equal(world.events.length, 1);
  // The buyer cancels, and the merchant edits the order so that no preorder
  // line is left. The unit was the order being placed: the count stays, the
  // charge stays, and no correction (a negative value) is ever sent.
  world.orders.set("700", order("700", { plan: null }));
  await hook("orders/cancelled", { id: 700 });
  await hook("orders/paid", { id: 700 }).expect(200);
  d.run("update plans_state set swept=NULL,sweep_done=NULL");
  await work();
  assert.equal(used("orders"), 6);
  assert.equal(d.one("select count(*) n from plans_charges").n, 1);
  assert.equal(world.events.length, 1);
  assert.deepEqual(world.events[0].attributes, { value: 1 });
  // An order edited later so that it gains a preorder line counts once, in
  // the period it was created in.
  world.orders.set("710", order("710", { plan: null }));
  await hook("orders/create", { id: 710 }).expect(200);
  await work();
  assert.equal(used("orders"), 6);
  world.orders.set("710", order("710"));
  await hook("orders/paid", { id: 710 }).expect(200);
  await hook("orders/paid", { id: 710 }).expect(200);
  await work();
  await work();
  assert.equal(used("orders"), 7);
  assert.equal(world.events.length, 2);
  // An order from before the current billing cycle that is paid now is
  // counted in its own period and never billed.
  world.orders.set("720", order("720", { at: Date.now() - 40 * day }));
  await hook("orders/paid", { id: 720 }).expect(200);
  await work();
  assert.equal(used("orders"), 8);
  assert.equal(world.events.length, 2);
  assert.equal(d.one("select count(*) n from plans_charges").n, 2);
  // Every event carried its own key, each at most 64 characters.
  const keys = world.events.map((event) => event.idempotency_key);
  assert.equal(new Set(keys).size, keys.length);
  for (const key of keys) assert.ok(key.length <= 64);
});

test("the Free worker combines regular and initial waitlist alerts and never bills", async (t) => {
  silence(t);
  const { d, work, world, used, alertSent, gate } = fixture(t, {
    plan: ["free", "0"],
  });
  alertSent();
  const at = Date.now() - 100;
  d.run(
    `insert into feature_mail(shop,feature,key,body_tag,state,provider_tag,started,updated)
     values(?,'alert-triggers','wl.123','digest','accepted',?,?,?)`,
    shop,
    "f".repeat(64),
    at,
    at,
  );
  await work();
  await work();
  assert.equal(used("alerts"), 2);
  assert.equal(gate("alerts").reason, "limit");
  assert.equal(world.events.length, 0);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
});

test("an alert is one unit: delivery callbacks, replays and the buyer's later removal never count it twice, and delay notices are not metered", async (t) => {
  silence(t);
  const { work, world, admin, alertSent, used, d } = fixture(t);
  await work();
  await admin(choose("pause", "overage")).expect(200);
  const jobs = [];
  for (let i = 0; i < 6; i++) jobs.push(alertSent());
  await work();
  assert.equal(used("alerts"), 6);
  assert.equal(world.events.length, 1);
  assert.equal(world.events[0].event_handle, "restock_alert_overage");
  // A delivery callback touches the row again, and the reading position is
  // lost (as after a restore): the same jobs are read again.
  d.run("update mail_jobs set updated=updated+5000 where shop=?", shop);
  d.run("update plans_state set mail_updated=0,mail_job=''");
  await work();
  await work();
  assert.equal(used("alerts"), 6);
  assert.equal(d.one("select count(*) n from plans_charges").n, 1);
  assert.equal(world.events.length, 1);
  // A shipping delay notice and an owner's test message are not alerts.
  for (const [job, kind] of [
    ["delay-1", "delay"],
    ["test-1", "test"],
  ])
    d.run(
      "insert into mail_jobs(shop,job,kind,state,provider_tag,started,updated,attempts) values(?,?,?,'accepted',?,?,?,1)",
      shop,
      job,
      kind,
      "tag-" + job,
      Date.now() - 1000,
      Date.now() + 9000,
    );
  await work();
  assert.equal(used("alerts"), 6);
  assert.equal(world.events.length, 1);
  // The buyer is removed later: the mail row goes, the count and the charge
  // stay, and nothing is reversed.
  d.run("delete from alerts where shop=? and code=?", shop, jobs[5]);
  await work();
  assert.equal(used("alerts"), 6);
  assert.deepEqual(charges(d), [{ state: "accepted", attempts: 1, unit: 100 }]);
  // An alert whose mail row is removed BEFORE the worker reads it is never
  // counted: the only miss is in the merchant's favour.
  const lost = alertSent();
  d.run("delete from alerts where shop=? and code=?", shop, lost);
  await work();
  assert.equal(used("alerts"), 6);
  assert.equal(world.events.length, 1);
});

test("a merchant who upgrades is never billed overage that was decided on the old plan", async (t) => {
  silence(t);
  const { work, world, admin, used, gate, d } = fixture(t);
  await work();
  await admin(choose("overage")).expect(200);
  // The merchant upgrades to Pro in Shopify. That starts a new billing cycle
  // at once, and Shopify would bill any event sent now on Pro's meter. The
  // app's snapshot still says Lite for up to fifteen minutes.
  const upgraded = Date.now() - 1000;
  world.subscription = subscriptionFor("pro", "29", {
    currentBillingCycle: {
      startTime: new Date(upgraded).toISOString(),
      endTime: new Date(upgraded + 30 * day).toISOString(),
    },
  });
  assert.equal(meter.state(d, shop).snapshot.tier, "lite");
  for (let i = 0; i < 7; i++) world.sweep.push(order(String(100 + i)));
  d.run("update plans_state set swept=NULL");
  const partner = world.partner;
  await work();
  assert.equal(used("orders"), 7);
  // Two units were above Lite's five and were written as charges. Before
  // anything is sent the plan is read again, and they are dropped.
  assert.equal(world.partner, partner + 1);
  assert.deepEqual(charges(d), [
    { state: "expired", attempts: 0, unit: 2000 },
    { state: "expired", attempts: 0, unit: 2000 },
  ]);
  assert.equal(world.events.length, 0);
  assert.equal(world.tokens, 0);
  assert.equal(meter.state(d, shop).snapshot.tier, "pro");
  // On Pro the same store is far inside its included amount.
  assert.deepEqual(gate("orders"), { allowed: true, reason: "within" });
  for (let i = 0; i < 3; i++)
    world.sweep.push(order(String(200 + i), { at: Date.now() - 500 }));
  d.run("update plans_state set swept=NULL");
  await work();
  await work();
  assert.equal(world.events.length, 0);
  const view = (await admin({ action: "plansRefresh" }).expect(200)).body.plans;
  assert.equal(view.next.overage, 0);
  assert.deepEqual(view.charges, { waiting: 0, unbilled: 0 });
});

test("a charge is sent only after the plan was verified again: a billing outage delays it, and a price above the accepted one or a trial drops it", async (t) => {
  silence(t);
  pacing.verify = 0;
  t.after(() => (pacing.verify = 120000));
  const sell = (f, from, count) => {
    for (let i = 0; i < count; i++) f.world.sweep.push(order(String(from + i)));
    f.d.run("update plans_state set swept=NULL");
  };
  // 1. The Partner API is down when the unit is counted.
  const outage = fixture(t);
  await outage.work();
  await outage.admin(choose("overage", "pause", 0.2)).expect(200);
  outage.world.partnerDown = true;
  sell(outage, 100, 6);
  await outage.work();
  await outage.work();
  assert.deepEqual(charges(outage.d), [
    { state: "pending", attempts: 0, unit: 2000 },
  ]);
  assert.equal(outage.world.events.length, 0);
  // The waiting charge already counts toward the owner's cap of 0.20.
  assert.deepEqual(outage.gate("orders"), { allowed: false, reason: "limit" });
  const id = outage.d.one("select id from plans_charges").id;
  outage.world.partnerDown = false;
  await outage.work();
  assert.deepEqual(charges(outage.d), [
    { state: "accepted", attempts: 1, unit: 2000 },
  ]);
  assert.equal(outage.world.events.length, 1);
  assert.equal(outage.world.events[0].idempotency_key, id);

  // 2. Shopify now reports a higher unit price than the owner accepted.
  const dearer = fixture(t);
  await dearer.work();
  await dearer.admin(choose("overage")).expect(200);
  dearer.world.subscription.items = dearer.world.subscription.items.map(
    (item) =>
      item.handle === "preorder_order_overage"
        ? meterItem("preorder_order_overage", "0.50")
        : item,
  );
  sell(dearer, 100, 6);
  await dearer.work();
  assert.deepEqual(charges(dearer.d), [
    { state: "expired", attempts: 0, unit: 2000 },
  ]);
  assert.equal(dearer.world.events.length, 0);
  // And nothing more is billed until the owner accepts the new price.
  assert.deepEqual(dearer.gate("orders"), { allowed: false, reason: "limit" });
  sell(dearer, 200, 2);
  await dearer.work();
  assert.equal(dearer.d.one("select count(*) n from plans_charges").n, 1);
  assert.equal(dearer.world.events.length, 0);

  // 3. A lower price than the accepted one is billed (Shopify applies it).
  const cheaper = fixture(t);
  await cheaper.work();
  await cheaper.admin(choose("overage")).expect(200);
  cheaper.world.subscription.items = cheaper.world.subscription.items.map(
    (item) =>
      item.handle === "preorder_order_overage"
        ? meterItem("preorder_order_overage", "0.15")
        : item,
  );
  sell(cheaper, 100, 6);
  await cheaper.work();
  assert.equal(cheaper.world.events.length, 1);

  // 4. The store is in a free trial again (a plan change with trial days
  // left): Shopify bills no usage, so none is sent.
  const trial = fixture(t);
  await trial.work();
  await trial.admin(choose("overage")).expect(200);
  trial.world.subscription = subscriptionFor("lite", "10", {
    currentBillingCycle: null,
    trialEndsAt: new Date(Date.now() + 5 * day).toISOString(),
  });
  sell(trial, 100, 6);
  await trial.work();
  await trial.work();
  assert.equal(trial.world.events.length, 0);
  assert.equal(
    trial.d.one(
      "select count(*) n from plans_charges where state in('accepted','sending','retry')",
    ).n,
    0,
  );
});

test("a billing outage or an unknown subscription shape never pauses a store and never bills it", async (t) => {
  silence(t);
  const { work, world, admin, hook, used, gate, d } = fixture(t);
  await work();
  await admin(choose("overage")).expect(200);
  for (let i = 0; i < 5; i++) world.sweep.push(order(String(100 + i)));
  d.run("update plans_state set swept=NULL");
  await work();
  assert.deepEqual(gate("orders"), { allowed: true, reason: "overage" });
  // The tick re-reads the plan at most every five minutes per shop, so the
  // test asks through the dashboard's refresh instead.
  const recheck = () => admin({ action: "plansRefresh" }).expect(200);
  const sell = async (id) => {
    world.orders.set(String(id), order(String(id)));
    await hook("orders/create", { id }).expect(200);
  };

  // Shopify answers with an item this app does not know. billing.js refuses
  // the whole subscription, and the feature then has no verified plan:
  // nothing pauses, and nothing is billed.
  world.subscription.items.push(flat("some-new-add-on", "5"));
  await recheck();
  await sell(200);
  await work();
  assert.equal(meter.state(d, shop).snapshot, null);
  assert.deepEqual(gate("orders"), { allowed: true, reason: "unverified" });
  assert.equal(used("orders"), 6);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal(world.events.length, 0);

  // The shape is understood again.
  world.subscription.items.pop();
  await recheck();
  await work();
  assert.deepEqual(gate("orders"), { allowed: true, reason: "overage" });

  // The Partner API has been unreachable for more than a day. The last
  // snapshot is kept for display, but it no longer pauses or bills.
  world.partnerDown = true;
  d.run("update plans_state set checked=?", Date.now() - meter.FRESH - 60000);
  await sell(201);
  const mails = world.mail.length;
  await work();
  assert.equal(meter.state(d, shop).snapshot.tier, "lite");
  assert.deepEqual(gate("orders"), { allowed: true, reason: "stale" });
  assert.equal(used("orders"), 7);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal(world.events.length, 0);
  // No warning is sent about limits that cannot be verified.
  assert.equal(world.mail.length, mails);
  // The same holds for a store that chose to pause.
  d.run("update plans_state set orders_mode='pause'");
  assert.deepEqual(gate("orders"), { allowed: true, reason: "stale" });
  const view = meter.summary(d, { FEATURE_PLANS: "1" }, shop);
  assert.equal(view.usage.orders.paused, false);
  assert.equal(view.usage.orders.atLimit, false);
  assert.equal(view.stale, true);

  // Verified again: the owner's choice applies again.
  world.partnerDown = false;
  await recheck();
  assert.deepEqual(gate("orders"), { allowed: false, reason: "limit" });
});

test("each threshold warns once per billing cycle, and again in the next cycle", async (t) => {
  silence(t);
  const { work, world, admin, alertSent, d } = fixture(t);
  await work();
  for (let i = 0; i < 4; i++) alertSent();
  await work();
  await work();
  assert.equal(world.mail.length, 1);
  alertSent();
  alertSent();
  await work();
  await work();
  await work();
  assert.equal(world.mail.length, 2);
  assert.match(world.mail[0].subject, /80%/);
  assert.match(world.mail[1].subject, /all the restock alerts/);
  // A restart or a lost "warned" marker does not send either mail again:
  // the mail key is the threshold and the cycle.
  d.run("update plans_state set warned=NULL");
  await work();
  assert.equal(world.mail.length, 2);
  assert.equal(
    d.one("select count(*) n from feature_mail where feature='plans'").n,
    2,
  );
  // The next cycle starts where this one ended. The count starts again.
  const start = Date.now() - 1000;
  d.run("update plans_usage set at=at-?", 3 * day);
  world.subscription.currentBillingCycle = {
    startTime: new Date(start).toISOString(),
    endTime: new Date(start + 30 * day).toISOString(),
  };
  await admin({ action: "plansRefresh" }).expect(200);
  await work();
  await work();
  assert.equal(world.mail.length, 2);
  for (let i = 0; i < 4; i++) alertSent();
  await work();
  await work();
  assert.equal(world.mail.length, 3);
  assert.match(world.mail[2].subject, /80%/);
});

test("at a limit nothing that already exists is touched: subscribers, offers, queued mail and the plan itself", async (t) => {
  silence(t);
  meter.wiring.enforced = true;
  t.after(() => (meter.wiring.enforced = wired));
  const { work, world, alertSent, gate, d } = fixture(t, {
    plan: ["free", "0"],
  });
  await work();
  // Two alerts were sent (the Free fixture includes two) and two orders
  // placed, and one more alert is still queued.
  alertSent();
  alertSent();
  const queued = alertSent(false);
  for (let i = 0; i < 2; i++) world.sweep.push(order(String(100 + i)));
  d.run("update plans_state set swept=NULL");
  const dump = () =>
    JSON.stringify(
      ["alerts", "plans", "items"].map((table) =>
        d.all("select * from " + table + " order by 1,2"),
      ),
    );
  const before = dump();
  await work();
  await work();
  assert.equal(gate("orders").allowed, false);
  assert.equal(gate("alerts").allowed, false);
  // Subscribers, selling plans and catalog rows are exactly as they were.
  assert.equal(dump(), before);
  // The queued alert was not cancelled by the plans feature.
  assert.equal(
    d.one(
      "select count(*) n from mail_jobs where shop=? and job=?",
      shop,
      queued,
    ).n,
    1,
  );
  // When it is sent it is counted, above the limit, and stays free.
  d.run(
    "update mail_jobs set state='accepted',provider_tag='tag-late',updated=? where shop=? and job=?",
    Date.now() + 1000,
    shop,
    queued,
  );
  await work();
  assert.equal(
    d.one("select count(*) n from plans_usage where kind='alerts'").n,
    3,
  );
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal(world.events.length, 0);
  // The only requests that ever left were reads and the warning mail.
  assert.deepEqual([...world.hosts].sort(), ["partners.shopify.com", shop]);
});
