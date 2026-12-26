// Batch kinds: usage another feature meters itself (text message segments)
// and bills through this feature's charge ledger and transport.
import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../../db.js";
import { entitlement } from "../../billing.js";
import * as meter from "./meter.js";
import { sendUsageEvent, transport } from "./events.js";
import { METERS, tiersFor } from "./tiers.js";

const shop = "batch-one.myshopify.com",
  day = 86400000,
  now = Date.parse("2027-02-10T12:00Z"),
  cycle = { start: now - 5 * day, end: now + 25 * day },
  on = { FEATURE_PLANS: "1" };
const lite = {
  allowed: true,
  tier: "lite",
  limits: { orders: 3, alerts: 5 },
  price: 10,
  cycle,
  overage: { orders: 0.2, alerts: 0.01 },
  sms: { unit: 0.025, reported: { quantity: 7, cost: 0.175 } },
  billingPeriod: "EVERY_30_DAYS",
  charge: { plan: 10 },
};
function setup(billing = lite) {
  const d = database(":memory:", [meter.migrate]);
  d.run("insert into stores(shop) values(?)", shop);
  if (billing) meter.saveSnapshot(d, shop, billing, now);
  return d;
}
const terms = (d, at = now, env = on) =>
  meter.usageTerms(d, env, shop, "sms", at);

test("a charge table from before text messages were billed is widened without losing a row", () => {
  const legacy = (db) =>
    db.exec(`
    CREATE TABLE plans_charges(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('orders','alerts')),
      key TEXT NOT NULL,at INTEGER NOT NULL,unit INTEGER NOT NULL,
      period INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','sending','retry','accepted','failed','expired')),
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id),UNIQUE(shop,kind,key));
    CREATE INDEX plans_charges_open ON plans_charges(shop,state,created);
    INSERT INTO stores(shop) VALUES('${shop}');
    INSERT INTO plans_charges VALUES('${shop}','ps_old','orders','501',1,2000,3,'retry',4,5,6);
    INSERT INTO plans_charges VALUES('${shop}','ps_two','alerts','job',1,100,3,'accepted',1,5,6);`);
  // The second migrate is the next start of the process: nothing to do.
  const d = database(":memory:", [legacy, meter.migrate, meter.migrate]);
  assert.deepEqual(
    d.all("select * from plans_charges order by id").map((row) => ({ ...row })),
    [
      {
        shop,
        id: "ps_old",
        kind: "orders",
        key: "501",
        at: 1,
        unit: 2000,
        period: 3,
        state: "retry",
        attempts: 4,
        created: 5,
        updated: 6,
        quantity: 1,
      },
      {
        shop,
        id: "ps_two",
        kind: "alerts",
        key: "job",
        at: 1,
        unit: 100,
        period: 3,
        state: "accepted",
        attempts: 1,
        created: 5,
        updated: 6,
        quantity: 1,
      },
    ],
  );
  assert.equal(
    d.one(
      "select count(*) n from sqlite_master where name like 'plans_charges%' and type='table'",
    ).n,
    1,
  );
  assert.deepEqual(
    d
      .all(
        "select name from sqlite_master where type='index' and tbl_name='plans_charges' and name not like 'sqlite_%' order by name",
      )
      .map((row) => row.name),
    ["plans_charges_open", "plans_charges_period"],
  );
  // The keys still protect a unit from a second charge, and the new kind
  // is accepted.
  assert.throws(() =>
    d.run(
      "insert into plans_charges(shop,id,kind,key,at,unit,period,state,created,updated) values(?,?,?,?,?,?,?,?,?,?)",
      shop,
      "ps_new",
      "orders",
      "501",
      1,
      1,
      1,
      "pending",
      1,
      1,
    ),
  );
  meter.recordBatch(
    d,
    shop,
    "sms",
    { quantity: 3, unit: 250, at: 1, period: 3 },
    9,
  );
  assert.throws(() =>
    d.run("update plans_charges set kind='texts' where id='ps_old'"),
  );
  // Removing the store still removes its charges.
  d.run("delete from stores where shop=?", shop);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
});

test("segments are billable only with a flat meter, fresh proof, an open monthly cycle and no trial", () => {
  const d = setup();
  assert.deepEqual(terms(d), {
    active: true,
    unit: 250,
    period: { ...cycle, cycle: true },
    cap: null,
    committed: 0,
    reported: { quantity: 7, cost: 0.175 },
  });
  assert.deepEqual(terms(d, now, {}), { active: false, reason: "off" });
  assert.deepEqual(terms(d, now + day), { active: false, reason: "stale" });
  // After the cycle ended and before the plan is read again.
  d.run("update plans_state set checked=?", cycle.end + 1000);
  assert.deepEqual(terms(d, cycle.end + 2000), {
    active: false,
    reason: "cycle",
  });
  assert.deepEqual(terms(setup(null)), { active: false, reason: "unverified" });
  assert.deepEqual(terms(setup({ ...lite, sms: undefined })), {
    active: false,
    reason: "no_meter",
  });
  assert.deepEqual(terms(setup({ ...lite, sms: { unit: 0 } })), {
    active: false,
    reason: "no_meter",
  });
  assert.deepEqual(terms(setup({ ...lite, trial: { ends: now + day } })), {
    active: false,
    reason: "trial",
  });
  // A yearly plan has no monthly cycle to bill usage in.
  assert.deepEqual(
    terms(
      setup({ ...lite, cycle: { start: now - day, end: now + 364 * day } }),
    ),
    { active: false, reason: "cycle" },
  );
  assert.throws(() => meter.usageTerms(d, on, shop, "orders", now), TypeError);
});

test("a batch is one charge row whose amount counts toward the owner's cap and the next charge", () => {
  const d = setup();
  d.run(
    "UPDATE plans_state SET orders_mode='overage',cap=0.3,consent=? WHERE shop=?",
    // Overage is billed only for usage after the consent was given.
    JSON.stringify({ orders: 0.2, alerts: null, at: now - 2000 }),
    shop,
  );
  for (const bad of [
    { quantity: 0 },
    { quantity: 1.5 },
    { unit: 0 },
    { at: NaN },
    { period: "x" },
  ])
    assert.throws(
      () =>
        meter.recordBatch(
          d,
          shop,
          "sms",
          { quantity: 4, unit: 250, at: now, period: cycle.start, ...bad },
          now,
        ),
      TypeError,
    );
  assert.throws(
    () =>
      meter.recordBatch(
        d,
        shop,
        "alerts",
        { quantity: 4, unit: 250, at: now, period: cycle.start },
        now,
      ),
    TypeError,
  );
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  const id = meter.recordBatch(
    d,
    shop,
    "sms",
    { quantity: 4, unit: 250, at: now - 1000, period: cycle.start },
    now,
  );
  assert.match(id, /^ps_[0-9a-f]{48}$/);
  assert.deepEqual(
    { ...d.one("select * from plans_charges") },
    {
      shop,
      id,
      kind: "sms",
      key: "batch:" + id,
      at: now - 1000,
      unit: 250,
      period: cycle.start,
      state: "pending",
      attempts: 0,
      created: now,
      updated: now,
      quantity: 4,
    },
  );
  // 4 x 0.025 = 0.10 USD committed, of every kind and of this kind.
  const period = meter.periodOf(meter.state(d, shop).snapshot, now);
  assert.equal(meter.committed(d, shop, period), 1000);
  assert.equal(meter.committed(d, shop, period, "sms"), 1000);
  assert.equal(meter.committed(d, shop, period, "orders"), 0);
  assert.equal(terms(d).committed, 1000);
  assert.equal(terms(d).cap, 3000);
  // The cap is one limit for all usage: 0.10 of texts leaves room for one
  // order at 0.20 and not for a second.
  for (let i = 1; i <= 3; i++)
    meter.recordUsage(d, shop, "orders", String(i), now - 1000, now);
  assert.equal(
    meter.recordUsage(d, shop, "orders", "4", now - 1000, now),
    "billable",
  );
  assert.equal(
    meter.recordUsage(d, shop, "orders", "5", now - 1000, now),
    "counted",
  );
  const summary = meter.summary(d, on, shop, now);
  assert.equal(summary.next.sms, 0.1);
  assert.equal(summary.next.overage, 0.3);
  assert.equal(summary.next.amount, 10.3);
  // The order and alert figures of the card are not mixed with texts.
  assert.equal(summary.usage.orders.billedUnits, 1);
  assert.equal(summary.usage.orders.billed, 0.2);
  assert.deepEqual(summary.charges, { waiting: 1, unbilled: 0 });
  assert.deepEqual(meter.batchTotals(d, shop, "sms", period), {
    billed: { quantity: 0, amount: 0 },
    waiting: { quantity: 4, amount: 1000 },
    unbilled: { quantity: 0, amount: 0 },
    last: now,
  });
  d.run("update plans_charges set state='accepted' where kind='sms'");
  meter.recordBatch(
    d,
    shop,
    "sms",
    { quantity: 2, unit: 250, at: now, period: cycle.start },
    now + 5,
  );
  d.run("update plans_charges set state='expired' where created=?", now + 5);
  assert.deepEqual(meter.batchTotals(d, shop, "sms", period), {
    billed: { quantity: 4, amount: 1000 },
    waiting: { quantity: 0, amount: 0 },
    unbilled: { quantity: 2, amount: 500 },
    last: now + 5,
  });
  // A store without texts has no such line in its next charge.
  assert.equal("sms" in meter.summary(setup(), on, shop, now).next, false);
});

test("the segment meter is read from the subscription like the overage meters", async () => {
  const env = {
    PARTNER_ID: "123",
    PARTNER_TOKEN: "fixture",
    APP_ID: "456",
    APP_HANDLE: "prestockit",
    BETA_PLAN: "free",
    FEATURE_PLANS: "1",
  };
  const store = {
    id: "gid://shopify/Shop/11",
    myshopifyDomain: "qa.myshopify.com",
  };
  const flat = (handle, amount) => ({
    handle,
    price: {
      __typename: "FlatRatePrice",
      active: true,
      currency: "USD",
      amount,
    },
    discount: null,
    usage: null,
  });
  const usageMeter = (handle, tiers, usage = null) => ({
    handle,
    price: {
      __typename: "TieredPrice",
      active: true,
      currency: "USD",
      tiersMode: "GRADUATED",
      tiers,
    },
    discount: null,
    usage,
  });
  const one = (amountPerUnit) => [
    { upTo: null, amountPerUnit, amount: "0.00" },
  ];
  const check = (items, options = {}) =>
    entitlement(
      { ...env, ...options },
      store.myshopifyDomain,
      async () => ({ shop: store }),
      async () =>
        Response.json({
          data: {
            activeSubscription: {
              shop: store,
              billingPeriod: "EVERY_30_DAYS",
              cancelAtEndOfCycle: false,
              trialEndsAt: null,
              pendingUpdate: null,
              currentBillingCycle: {
                startTime: "2020-03-01T12:00:00Z",
                endTime: "2099-03-31T12:00:00Z",
              },
              items,
            },
          },
        }),
    );
  assert.equal(METERS.sms, "sms_segment");
  // On a tier without overage too: texts are not an overage.
  const unlimited = await check([
    flat("unlimited", "69"),
    usageMeter("sms_segment", one("0.025"), {
      quantity: 12,
      cost: { amount: "0.30", currencyCode: "USD" },
    }),
  ]);
  assert.equal(unlimited.allowed, true);
  assert.equal(unlimited.tier, "unlimited");
  assert.equal(unlimited.overage, undefined);
  assert.deepEqual(unlimited.sms, {
    unit: 0.025,
    reported: { quantity: 12, cost: 0.3 },
  });
  // Without the meter nothing is said, and nothing can be billed.
  assert.equal("sms" in (await check([flat("lite", "10")])), false);
  // A graduated meter, included units or a fixed fee would charge something
  // other than one price per segment: the plan stands, texts are not billed.
  for (const tiers of [
    [
      { upTo: 100, amountPerUnit: "0", amount: "0" },
      { upTo: null, amountPerUnit: "0.025", amount: "0" },
    ],
    [{ upTo: null, amountPerUnit: "0.025", amount: "1.00" }],
    [{ upTo: null, amountPerUnit: "0", amount: "0" }],
    [{ upTo: 500, amountPerUnit: "0.025", amount: "0" }],
  ]) {
    const plan = await check([
      flat("lite", "10"),
      usageMeter("sms_segment", tiers),
    ]);
    assert.equal(plan.allowed, true);
    assert.equal("sms" in plan, false);
  }
  // Two items with the meter's handle, or a meter that is not a usage
  // price, cannot be verified at all.
  assert.equal(
    (
      await check([
        flat("lite", "10"),
        usageMeter("sms_segment", one("0.025")),
        usageMeter("sms_segment", one("0.03")),
      ])
    ).allowed,
    false,
  );
  assert.equal(
    (await check([flat("lite", "10"), flat("sms_segment", "5")])).allowed,
    false,
  );
  // The handle can be renamed, and may not collide with another meter.
  const renamed = await check(
    [flat("lite", "10"), usageMeter("text_segment", one("0.03"))],
    { PLAN_TIERS: '{"meters":{"sms":"text_segment"}}' },
  );
  assert.deepEqual(renamed.sms, { unit: 0.03 });
  assert.equal(
    tiersFor({ PLAN_TIERS: '{"meters":{"sms":"text_segment"}}' }).meters.sms,
    "text_segment",
  );
  for (const bad of [
    '{"meters":{"sms":"restock_alert_overage"}}',
    '{"meters":{"sms":"preorder_order_overage"}}',
    '{"meters":{"alerts":"sms_segment"}}',
  ])
    assert.throws(() => tiersFor({ PLAN_TIERS: bad }), /Billing configuration/);
});

test("a usage event carries the batch quantity, and 1 when none is given", async (t) => {
  const sent = [];
  const original = transport.fetch;
  t.after(() => {
    transport.fetch = original;
  });
  transport.fetch = async (url, init) => {
    if (String(url).endsWith("/auth/access_token"))
      return Response.json({ access_token: "events-token" });
    sent.push(JSON.parse(init.body));
    return Response.json({ success: true }, { status: 202 });
  };
  const env = { SHOPIFY_API_KEY: "client-id", SHOPIFY_API_SECRET: "fixture" };
  const event = {
    shopId: "gid://shopify/Shop/11",
    handle: "sms_segment",
    at: now,
    id: "ps_key",
  };
  assert.equal(
    await sendUsageEvent(env, { ...event, value: 37 }, now),
    "accepted",
  );
  assert.equal(await sendUsageEvent(env, event, now), "accepted");
  for (const value of [0, -2, 1.5, "3", null])
    await sendUsageEvent(env, { ...event, value }, now);
  assert.deepEqual(
    sent.map((body) => body.attributes),
    [
      { value: 37 },
      { value: 1 },
      { value: 1 },
      { value: 1 },
      { value: 1 },
      { value: 1 },
      { value: 1 },
    ],
  );
  assert.equal(sent[0].idempotency_key, "ps_key");
  assert.equal(sent[0].event_handle, "sms_segment");
});
