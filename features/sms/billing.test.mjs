// Billing text message segments through Shopify (usage.js): the SMS feature
// and the plans feature together, with Twilio, Shopify Admin, the Partner
// API and the App Events API all faked. Nothing here reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { pacing as plansPacing } from "../plans/index.js";
import { createSms } from "./index.js";
import { pacing } from "./usage.js";
import { consentVersion } from "./messages.js";

const shop = "demo.myshopify.com";
const shopGid = "gid://shopify/Shop/11";
const account = "AC" + "a".repeat(32);
const service = "MG" + "b".repeat(32);
const phone = "+14155550123";
const day = 86400000;
const minute = 60000;
// The SMS clock: the last 17:00 UTC (13:00 in New York, 10:00 in Los
// Angeles), so quiet hours never hold a text whatever time the suite runs.
// It is at most a day behind the real clock the plans feature uses, which
// is inside the billing cycle below and inside the plan's freshness window.
const noon = (() => {
  const date = new Date();
  const today = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    17,
  );
  return today <= Date.now() - 2 * 3600000 ? today : today - day;
})();
const loaded = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "sms" || name === "plans",
);

const flat = (handle, amount) => ({
  handle,
  price: { __typename: "FlatRatePrice", active: true, currency: "USD", amount },
  discount: null,
  usage: null,
});
const meterItem = (handle, perUnit, usage = null) => ({
  handle,
  price: {
    __typename: "TieredPrice",
    active: true,
    currency: "USD",
    tiersMode: "VOLUME",
    tiers: [{ upTo: null, amountPerUnit: perUnit, amount: "0" }],
  },
  discount: null,
  usage,
});
// One billing cycle for the whole file: a changed plan in the same cycle
// must not look like a new cycle.
const cycleTimes = {
  startTime: new Date(Date.now() - 5 * day).toISOString(),
  endTime: new Date(Date.now() + 25 * day).toISOString(),
};
// A Lite subscription. `sms` is the price of the segment meter, or null for
// a plan without one.
const subscription = (sms = "0.025", extra = {}) => ({
  shop: { id: shopGid, myshopifyDomain: shop },
  billingPeriod: "EVERY_30_DAYS",
  cancelAtEndOfCycle: false,
  trialEndsAt: null,
  pendingUpdate: null,
  currentBillingCycle: cycleTimes,
  items: [
    flat("lite", "10"),
    meterItem("preorder_order_overage", "0.2"),
    meterItem("restock_alert_overage", "0.01"),
    ...(sms ? [meterItem("sms_segment", sms)] : []),
  ],
  ...extra,
});

async function fixture(t, { plans = "1", sub = subscription() } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://app.test.invalid",
    SHOPIFY_API_KEY: "client-id",
    SHOPIFY_API_SECRET: "client-secret",
    TWILIO_ACCOUNT_SID: account,
    TWILIO_AUTH_TOKEN: "twilio-auth-token-fixture",
    TWILIO_MESSAGING_SERVICE_SID: service,
    SMS_QA_PHONE: phone,
    FEATURE_SMS: "1",
    PARTNER_ID: "123",
    PARTNER_TOKEN: "partner-token",
    APP_ID: "456",
    APP_HANDLE: "prestockit",
    BETA_PLAN: "free",
    ...(plans ? { FEATURE_PLANS: plans } : {}),
  };
  const world = {
    now: noon,
    subscription: sub,
    posts: [],
    counter: 0,
    // Segments the carrier reports per message SID (default 1).
    segments: new Map(),
    live: new Set(),
    events: [],
    eventStatus: [],
  };
  const saved = { ...pacing };
  const verify = plansPacing.verify;
  // Every pass may write a batch and verify the plan.
  pacing.batch = 0;
  plansPacing.verify = 0;
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    Object.assign(pacing, saved);
    plansPacing.verify = verify;
  });
  const transport = async (url, options) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, "api.twilio.com");
    if (options.method === "GET") {
      const found = /\/Messages\/(SM[0-9a-f]{32})\.json$/.exec(pathname);
      assert.ok(found, "only the message resource is read here");
      return Response.json({
        sid: found[1],
        status: "sent",
        num_segments: String(world.segments.get(found[1]) ?? 1),
      });
    }
    world.posts.push(new URLSearchParams(options.body));
    return Response.json(
      {
        sid: "SM" + String(++world.counter).padStart(32, "0"),
        status: "accepted",
        num_segments: "0",
      },
      { status: 201 },
    );
  };
  globalThis.fetch = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    const body = JSON.parse(init.body);
    if (hostname === "partners.shopify.com") {
      assert.doesNotMatch(body.query, /mutation/);
      if (world.subscription === "down")
        return Response.json({}, { status: 503 });
      return Response.json({
        data: { activeSubscription: world.subscription },
      });
    }
    if (hostname === "api.shopify.com") {
      if (pathname === "/auth/access_token")
        return Response.json({ access_token: "events-token" });
      assert.equal(pathname, "/app/2026-10/events");
      world.events.push(body);
      const status = world.eventStatus.shift() ?? 202;
      if (status === "lost") throw Error("socket hang up");
      return Response.json({ success: status === 202 }, { status });
    }
    assert.equal(hostname, shop);
    const { query, variables } = body;
    assert.match(query, /^\s*query\b/, "nothing is written to Shopify");
    const data = (value) => Response.json({ data: value });
    if (/webhookSubscriptions/.test(query))
      return data({
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
        },
      });
    if (/accessScopes/.test(query))
      return data({ currentAppInstallation: { accessScopes: [] } });
    if (/query Store\b/.test(query)) return data({ shop: { id: shopGid } });
    if (/SmsShop/.test(query))
      return data({
        shop: { name: "Demo", primaryDomain: { host: "shop.example.com" } },
      });
    if (/PlansContact/.test(query))
      return data({ shop: { email: "merchant@example.test" } });
    if (/ConfirmAvailability/.test(query))
      return data({
        nodes: variables.ids.map((id) =>
          world.live.has(id.split("/").pop())
            ? {
                id,
                sellableOnlineQuantity: 3,
                inventoryItem: { tracked: true },
                product: {
                  status: "ACTIVE",
                  requiresSellingPlan: false,
                  onlineStoreUrl: "https://shop.example.com/products/mug",
                  publishedAt: "2026-01-01T00:00:00Z",
                },
              }
            : null,
        ),
      });
    if (/productVariants/.test(query))
      return data({
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      });
    throw Error("Unexpected Shopify request");
  };
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "client-id",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online-secret",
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
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const features = loaded.map((item) =>
    item.name === "sms"
      ? { ...item, feature: createSms({ transport, clock: () => world.now }) }
      : item,
  );
  const { app, d, work } = build(env, () => api, { features });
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
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer owner").send(body);
  const settings = {
    action: "smsSave",
    enabled: true,
    restock: true,
    confirm: false,
    capUsd: 5,
    linkMode: "app",
  };
  // One waiting signup for a variant that is then restocked.
  const waiting = async (id) => {
    d.run(
      `insert into items(shop,id,title,url,stock,policy) values(?,?,?,?,?,'DENY')
       on conflict(shop,id) do update set stock=excluded.stock`,
      shop,
      id,
      "Blue mug",
      "https://shop.example.com/products/mug?variant=" + id,
      0,
    );
    await request(app)
      .post("/proxy/f/sms/subscribe?shop=" + shop + "&signature=good")
      .send({ id, phone, consent: consentVersion, locale: "en" })
      .expect(202);
    d.run("update items set stock=3 where shop=? and id=?", shop, id);
    world.live.add(id);
  };
  // Send what is waiting, then let the carrier's segment count arrive.
  const sendAll = async () => {
    await work();
    world.now += 2 * minute;
    await work();
  };
  const all = (query, ...values) =>
    d.all(query, ...values).map((row) => ({ ...row }));
  const view = async () =>
    (await admin({ action: "load" }).expect(200)).body.features;
  // A text that already left, as the send path records it.
  const sent = (mid, fields = {}) => {
    const row = {
      segments: 1,
      cost_micros: 25000,
      state: "sent",
      counted: 1,
      started: world.now,
      ...fields,
    };
    d.run(
      `insert into sms_messages(mid,shop,kind,ref,tag,payload,country,segments,cost_micros,period,charged,state,sid,started,created,updated,counted,announced)
       values(?,?,'restock','11','tag','sealed','US',?,?,?,1,?,?,?,?,?,?,1)`,
      mid,
      shop,
      row.segments,
      row.cost_micros,
      new Date(row.started).toISOString().slice(0, 7),
      row.state,
      "SM" + mid.padStart(32, "0"),
      row.started,
      row.started,
      row.started,
      row.counted,
    );
  };
  const verdicts = () =>
    Object.fromEntries(
      all("select mid,bill from sms_messages order by mid").map((row) => [
        row.mid,
        row.bill,
      ]),
    );
  return {
    env,
    world,
    app,
    d,
    work,
    admin,
    settings,
    waiting,
    sendAll,
    all,
    view,
    sent,
    verdicts,
  };
}

test("with plans off, a plan without the segment meter or a trial, texts go out as before and nothing is billed", async (t) => {
  // Plans off: no verdict is written and the panel says nothing of billing.
  const off = await fixture(t, { plans: null });
  await off.admin(off.settings).expect(200);
  await off.waiting("11");
  await off.sendAll();
  await off.work();
  assert.equal(off.world.posts.length, 1);
  assert.deepEqual(
    off.all("select state,charged,counted,bill from sms_messages"),
    [{ state: "sent", charged: 1, counted: 1, bill: null }],
  );
  assert.equal(off.d.one("select count(*) n from plans_charges").n, 0);
  const plain = (await off.view()).sms;
  assert.equal(plain.billing, null);
  assert.equal(plain.spentUsd, 0.025);
  assert.equal(
    off.d.one("select bill_micros from sms_settings").bill_micros,
    null,
  );

  // Plans on, but the subscription has no segment meter.
  const bare = await fixture(t, { sub: subscription(null) });
  await bare.admin(bare.settings).expect(200);
  await bare.waiting("11");
  await bare.sendAll();
  await bare.work();
  assert.equal(bare.world.posts.length, 1);
  assert.deepEqual(bare.all("select state,bill from sms_messages"), [
    { state: "sent", bill: "-no_meter" },
  ]);
  assert.equal(
    bare.d.one("select count(*) n from plans_charges where kind='sms'").n,
    0,
  );
  assert.equal(bare.world.events.length, 0);
  assert.deepEqual((await bare.view()).sms.billing, {
    active: false,
    reason: "no_meter",
  });

  // A trial: Shopify bills no usage, so the text is free and the panel
  // says so.
  const trial = await fixture(t, {
    sub: subscription("0.025", {
      trialEndsAt: new Date(Date.now() + 3 * day).toISOString(),
    }),
  });
  await trial.admin(trial.settings).expect(200);
  await trial.waiting("11");
  await trial.sendAll();
  await trial.work();
  assert.equal(trial.world.posts.length, 1);
  assert.deepEqual(trial.verdicts(), {
    [trial.d.one("select mid from sms_messages").mid]: "-trial",
  });
  assert.equal(trial.world.events.length, 0);
  assert.deepEqual((await trial.view()).sms.billing, {
    active: false,
    reason: "trial",
  });
});

test("segments are billed once, as one usage event per batch, with the carrier's count", async (t) => {
  const f = await fixture(t);
  const { world, d, work } = f;
  // Saving the settings accepts the meter's price, read at that moment.
  await f.admin(f.settings).expect(200);
  assert.deepEqual(
    { ...d.one("select bill_micros,bill_at from sms_settings") },
    { bill_micros: 25000, bill_at: noon },
  );
  await f.waiting("11");
  await f.waiting("12");
  await work();
  assert.equal(world.posts.length, 2);
  // Nothing is billed on the app's own estimate.
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  // The carrier billed the second text as two segments.
  world.segments.set("SM" + "2".padStart(32, "0"), 2);
  world.now += 2 * minute;
  await work();
  // The intent row and the marks exist before any request to Shopify.
  assert.equal(world.events.length, 0);
  const [batch] = f.all("select * from plans_charges where kind='sms'");
  assert.equal(batch.quantity, 3);
  assert.equal(batch.unit, 250);
  assert.equal(batch.state, "pending");
  assert.match(batch.id, /^ps_[0-9a-f]{48}$/);
  assert.deepEqual(
    f.all("select segments,bill from sms_messages order by segments"),
    [
      { segments: 1, bill: batch.id },
      { segments: 2, bill: batch.id },
    ],
  );
  let billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.billed, { segments: 0, usd: 0 });
  assert.deepEqual(billing.pending, { segments: 3, usd: 0.075 });
  assert.equal(billing.accepted, true);
  assert.equal(billing.unitUsd, 0.025);

  // The response to the event is lost: the identical event is sent again.
  world.eventStatus = ["lost"];
  await work();
  assert.equal(world.events.length, 1);
  assert.equal(
    d.one("select state from plans_charges where kind='sms'").state,
    "retry",
  );
  await work();
  assert.equal(world.events.length, 2);
  assert.deepEqual(world.events[0], world.events[1]);
  const [event] = world.events;
  assert.deepEqual(Object.keys(event).sort(), [
    "attributes",
    "event_handle",
    "idempotency_key",
    "shop_id",
    "timestamp",
  ]);
  assert.equal(event.shop_id, shopGid);
  assert.equal(event.event_handle, "sms_segment");
  assert.equal(event.idempotency_key, batch.id);
  assert.deepEqual(event.attributes, { value: 3 });
  // When the usage happened: the newest text, never in the future.
  assert.equal(Date.parse(event.timestamp), noon);
  assert.ok(!JSON.stringify(event).includes("4155550123"));

  // More passes, a repeated delivery report and a recount change nothing.
  for (let pass = 0; pass < 4; pass++) await work();
  assert.equal(world.events.length, 2);
  assert.deepEqual(
    f.all("select state,quantity from plans_charges where kind='sms'"),
    [{ state: "accepted", quantity: 3 }],
  );
  billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.billed, { segments: 3, usd: 0.075 });
  assert.deepEqual(billing.pending, { segments: 0, usd: 0 });
  assert.deepEqual(billing.unbilled, { segments: 0, usd: 0 });
  assert.equal(billing.stopped, null);
  // The plan card counts it in the next charge.
  const { plans } = await f.view();
  assert.equal(plans.next.sms, 0.075);
  assert.equal(plans.next.overage, 0.075);
  assert.equal(plans.next.amount, 10.075);

  // A later text goes into a new batch with its own key.
  await f.waiting("13");
  await f.sendAll();
  await work();
  assert.equal(world.events.length, 3);
  assert.notEqual(world.events[2].idempotency_key, batch.id);
  assert.deepEqual(world.events[2].attributes, { value: 1 });
  // What Shopify reports on the meter is shown beside our own figures.
  world.subscription.items[3].usage = {
    quantity: 4,
    cost: { amount: "0.1", currencyCode: "USD" },
  };
  await f.admin({ action: "plansRefresh" }).expect(200);
  billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.reported, { quantity: 4, cost: 0.1 });
  assert.deepEqual(billing.billed, { segments: 4, usd: 0.1 });
});

test("every doubt leaves a text unbilled, and a verdict never changes", async (t) => {
  const f = await fixture(t);
  const { world, d, work } = f;
  await f.admin(f.settings).expect(200);
  await work();
  const cycleStart = d.one("select snapshot from plans_state").snapshot;
  const start = JSON.parse(cycleStart).cycle.start;
  // Sent before the owner accepted the price.
  f.sent("a-early", { started: noon - 3600000 });
  // Sent in the billing cycle before this one.
  d.run("update sms_settings set bill_at=?", start - 10 * day);
  f.sent("b-closed", { started: start - day });
  d.run("update sms_messages set bill='-consent' where mid='a-early'");
  // The provider never gave a count and no delivery report proves the send.
  f.sent("c-unproven", { counted: 2 });
  // The same, with a delivery report: it left, so it is billed.
  f.sent("d-delivered", { counted: 2, state: "delivered" });
  // Priced differently from the meter: the merchant never saw that charge.
  f.sent("e-price", { cost_micros: 30000 });
  // Two ordinary texts, one of two segments.
  f.sent("f-one");
  f.sent("g-two", { segments: 2, cost_micros: 50000 });
  // Not final yet: no verdict.
  f.sent("h-open", { counted: 0 });
  world.now += minute;
  await work();
  const batch = d.one("select id,quantity from plans_charges where kind='sms'");
  assert.equal(batch.quantity, 4);
  const expected = {
    "a-early": "-consent",
    "b-closed": "-period",
    "c-unproven": "-unproven",
    "d-delivered": batch.id,
    "e-price": "-price",
    "f-one": batch.id,
    "g-two": batch.id,
    "h-open": null,
  };
  assert.deepEqual(f.verdicts(), expected);
  let billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.pending, { segments: 5, usd: 0.125 });
  // a-early and b-closed started before this cycle's figures begin.
  assert.equal(billing.unbilled.segments, 3);
  // A late delivery report for the unproven text, a price change and more
  // passes: nothing is billed that was left out, nothing twice.
  d.run("update sms_messages set state='delivered' where mid='c-unproven'");
  for (let pass = 0; pass < 3; pass++) await work();
  assert.deepEqual(f.verdicts(), expected);
  assert.equal(world.events.length, 1);
  assert.deepEqual(world.events[0].attributes, { value: 4 });
  assert.equal(
    d.one("select count(*) n from plans_charges where kind='sms'").n,
    1,
  );

  // A batch Shopify refuses for good is shown as not billed and its texts
  // are never put in another one.
  d.run("update sms_messages set counted=1 where mid='h-open'");
  world.eventStatus = [400];
  await work();
  await work();
  assert.deepEqual(
    f.all(
      "select state,quantity from plans_charges where kind='sms' order by rowid",
    ),
    [
      { state: "accepted", quantity: 4 },
      { state: "failed", quantity: 1 },
    ],
  );
  await work();
  assert.equal(world.events.length, 2);
  billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.billed, { segments: 4, usd: 0.1 });
  assert.deepEqual(billing.pending, { segments: 0, usd: 0 });
  assert.equal(billing.unbilled.segments, 4);

  // Erasing a buyer removes the texts. The batch totals stay, with no
  // buyer data in them.
  d.run("delete from sms_messages");
  billing = (await f.view()).sms.billing;
  assert.deepEqual(billing.billed, { segments: 4, usd: 0.1 });
});

test("a price above the accepted one, or an unverified plan, is never billed", async (t) => {
  // The owner saved while the plan had no segment meter.
  const f = await fixture(t, { sub: subscription(null) });
  const { world, d, work } = f;
  await f.admin(f.settings).expect(200);
  assert.equal(d.one("select bill_micros from sms_settings").bill_micros, null);
  world.subscription = subscription("0.025");
  await f.admin({ action: "plansRefresh" }).expect(200);
  let billing = (await f.view()).sms.billing;
  assert.equal(billing.active, true);
  assert.equal(billing.accepted, false);
  f.sent("a");
  await work();
  assert.deepEqual(f.verdicts(), { a: "-consent" });
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal((await f.view()).sms.billing.unbilled.segments, 1);
  // Saving now accepts 0.025, from this moment on.
  world.now += minute;
  await f.admin(f.settings).expect(200);
  assert.deepEqual(
    { ...d.one("select bill_micros,bill_at from sms_settings") },
    { bill_micros: 25000, bill_at: world.now },
  );
  f.sent("b");
  await work();
  const first = d.one("select id from plans_charges where kind='sms'").id;
  assert.deepEqual(f.verdicts(), { a: "-consent", b: first });
  // Saving again at the same price keeps the date of the acceptance.
  const accepted = world.now;
  world.now += minute;
  await f.admin(f.settings).expect(200);
  assert.equal(d.one("select bill_at from sms_settings").bill_at, accepted);

  // The meter's price rises before the batch is sent: the batch expires
  // unbilled, and later texts wait for a new acceptance.
  world.subscription = subscription("0.04");
  await work();
  assert.equal(world.events.length, 0);
  assert.equal(
    d.one("select state from plans_charges where id=?", first).state,
    "expired",
  );
  f.sent("c", { cost_micros: 40000 });
  await work();
  assert.equal(f.verdicts().c, "-consent");
  billing = (await f.view()).sms.billing;
  assert.equal(billing.accepted, false);
  assert.equal(billing.unitUsd, 0.04);

  // The Partner API is down while the plan is still fresh: nothing is sent
  // to Shopify, and the text keeps waiting instead of being given away.
  world.subscription = subscription("0.025");
  await f.admin({ action: "plansRefresh" }).expect(200);
  f.sent("d");
  await work();
  const second = d.one(
    "select id,state from plans_charges where kind='sms' and id<>?",
    first,
  );
  assert.equal(f.verdicts().d, second.id);
  world.subscription = "down";
  await work();
  assert.equal(world.events.length, 0);
  assert.equal(
    d.one("select state from plans_charges where id=?", second.id).state,
    "pending",
  );
  // A plan that could not be verified for a day: a text waits a day for
  // it, then is left unbilled.
  d.run("update plans_state set checked=?", noon - 2 * day);
  f.sent("e");
  await work();
  assert.equal(f.verdicts().e, null);
  assert.deepEqual((await f.view()).sms.billing, {
    active: false,
    reason: "stale",
  });
  world.now += day + minute;
  await work();
  assert.equal(f.verdicts().e, "-stale");
  assert.equal(world.events.length, 0);
});

test("sending stops at the SMS budget within the billing cycle and at the owner's usage cap, and the panel says which", async (t) => {
  const f = await fixture(t);
  const { world, d, work } = f;
  await f.admin({ ...f.settings, capUsd: 0.05 }).expect(200);
  await work();
  const { cycle } = JSON.parse(
    d.one("select snapshot from plans_state").snapshot,
  );
  // 0.04 USD of segments were already billed earlier in this cycle (in the
  // previous calendar month, so the monthly ledger does not count them).
  d.run(
    `insert into plans_charges(shop,id,kind,key,at,unit,period,state,created,updated,quantity)
     values(?,?,'sms',?,?,200,?,'accepted',?,?,2)`,
    shop,
    "ps_earlier",
    "batch:ps_earlier",
    cycle.start,
    cycle.start,
    cycle.start,
    cycle.start,
  );
  await f.waiting("11");
  await work();
  assert.equal(world.posts.length, 0, "0.04 + 0.025 is above the budget");
  assert.equal(d.one("select count(*) n from sms_subs").n, 1);
  let sms = (await f.view()).sms;
  assert.equal(sms.billing.stopped, "budget");
  assert.equal(sms.warning, null, "the calendar month is not used up");

  // A higher budget, but the owner capped all usage charges at 0.05 USD.
  await f.admin({ ...f.settings, capUsd: 5 }).expect(200);
  assert.equal(
    (
      await f
        .admin({
          action: "plansChoose",
          orders: "overage",
          alerts: "pause",
          cap: 0.05,
        })
        .expect(200)
    ).body.ok,
    true,
  );
  world.now += 3600000;
  await work();
  assert.equal(world.posts.length, 0);
  sms = (await f.view()).sms;
  assert.equal(sms.billing.stopped, "cap");

  // Raising the cap releases the waiting text. Nothing was lost.
  await f
    .admin({
      action: "plansChoose",
      orders: "overage",
      alerts: "pause",
      cap: 1,
    })
    .expect(200);
  world.now += 3600000;
  await work();
  assert.equal(world.posts.length, 1);
  assert.equal((await f.view()).sms.billing.stopped, null);
  // The cap also holds at batch time: a recount that no longer fits is
  // left unbilled instead of exceeding it.
  await f
    .admin({
      action: "plansChoose",
      orders: "overage",
      alerts: "pause",
      cap: 0.05,
    })
    .expect(200);
  world.now += 2 * minute;
  await work();
  assert.deepEqual(f.all("select bill from sms_messages"), [{ bill: "-cap" }]);
  assert.equal(world.events.length, 0);

  // A store that is not billed (no acceptance) keeps the monthly budget
  // only: neither limit above applies to it.
  const free = await fixture(t, { sub: subscription(null) });
  await free.admin({ ...free.settings, capUsd: 0.05 }).expect(200);
  free.world.subscription = subscription("0.025");
  await free.admin({ action: "plansRefresh" }).expect(200);
  await free.work();
  const start = JSON.parse(
    free.d.one("select snapshot from plans_state").snapshot,
  ).cycle.start;
  free.d.run(
    `insert into plans_charges(shop,id,kind,key,at,unit,period,state,created,updated,quantity)
     values(?,?,'sms',?,?,200,?,'accepted',?,?,2)`,
    shop,
    "ps_earlier",
    "batch:ps_earlier",
    start,
    start,
    start,
    start,
  );
  await free.waiting("11");
  await free.work();
  assert.equal(free.world.posts.length, 1);
});
