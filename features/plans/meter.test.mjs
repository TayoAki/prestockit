import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../../db.js";
import * as meter from "./meter.js";

const shop = "meter-one.myshopify.com",
  other = "meter-two.myshopify.com",
  day = 86400000,
  now = Date.parse("2027-02-10T12:00Z"),
  cycle = { start: now - 5 * day, end: now + 25 * day },
  on = { FEATURE_PLANS: "1" };

function setup(billing, choose) {
  const d = database(":memory:", [meter.migrate]);
  for (const tenant of [shop, other])
    d.run("insert into stores(shop) values(?)", tenant);
  if (billing) meter.saveSnapshot(d, shop, billing, now);
  if (choose)
    d.run(
      "UPDATE plans_state SET orders_mode=?,alerts_mode=?,cap=?,consent=? WHERE shop=?",
      choose.orders ?? "pause",
      choose.alerts ?? "pause",
      choose.cap ?? null,
      JSON.stringify(
        choose.consent ?? { orders: 0.2, alerts: 0.01, at: cycle.start },
      ),
      shop,
    );
  let n = 0;
  const add = (kind, count, at = now - 1000, tenant = shop) => {
    const results = [];
    for (let i = 0; i < count; i++)
      results.push(
        meter.recordUsage(d, tenant, kind, String(1000 + ++n), at, now),
      );
    return results;
  };
  return { d, add };
}
const lite = {
  allowed: true,
  tier: "lite",
  limits: { orders: 3, alerts: 5 },
  price: 10,
  cycle,
  overage: { orders: 0.2, alerts: 0.01 },
  billingPeriod: "EVERY_30_DAYS",
  charge: { plan: 10 },
};
// Most tests describe the app with the storefront routes wired to the gate.
meter.wiring.enforced = true;
const free = { allowed: true, tier: "free", limits: { orders: 2, alerts: 2 } };
const gate = (d, kind, at = now, tenant = shop) =>
  meter.planGate(d, on, tenant, kind, at);
// Pretend the plan was last verified at `at`.
const verify = (d, at, tenant = shop) =>
  d.run("UPDATE plans_state SET checked=? WHERE shop=?", at, tenant);

test("the gate never blocks without evidence: flag off, no snapshot, no limit", () => {
  const { d, add } = setup(free);
  add("orders", 5);
  assert.deepEqual(meter.planGate(d, {}, shop, "orders", now), {
    allowed: true,
    reason: "off",
  });
  assert.deepEqual(
    meter.planGate(d, { FEATURE_PLANS: "true" }, shop, "orders"),
    {
      allowed: true,
      reason: "off",
    },
  );
  assert.deepEqual(gate(d, "orders", now, other), {
    allowed: true,
    reason: "unverified",
  });
  // A definite "no plan" clears the snapshot instead of pausing the store.
  meter.saveSnapshot(d, shop, { allowed: false }, now);
  assert.equal(gate(d, "orders").reason, "unverified");
  meter.saveSnapshot(
    d,
    shop,
    {
      allowed: true,
      tier: "unlimited",
      limits: { orders: null, alerts: null },
    },
    now,
  );
  assert.deepEqual(gate(d, "orders"), { allowed: true, reason: "unlimited" });
  assert.throws(() => gate(d, "sms"), /Unknown usage kind/);
});

test("at the limit only new activity of that kind pauses, and it resumes with the next period", () => {
  const { d, add } = setup(free);
  assert.deepEqual(add("orders", 1), ["counted"]);
  assert.deepEqual(gate(d, "orders"), { allowed: true, reason: "within" });
  add("orders", 1);
  assert.deepEqual(gate(d, "orders"), { allowed: false, reason: "limit" });
  // Alerts are metered separately, and other shops not at all.
  assert.equal(gate(d, "alerts").allowed, true);
  add("orders", 9, now - 1000, other);
  assert.equal(gate(d, "orders", now, other).allowed, true);
  // Units that arrive while paused are still counted and never billed.
  assert.deepEqual(add("orders", 2), ["counted", "counted"]);
  assert.equal(d.one("select count(*) n from plans_charges").n, 0);
  assert.equal(
    d.one("select count(*) n from plans_usage where shop=?", shop).n,
    4,
  );
  // The free plan meters by UTC calendar month.
  assert.deepEqual(meter.periodOf(meter.state(d, shop).snapshot, now), {
    start: Date.parse("2027-02-01T00:00Z"),
    end: Date.parse("2027-03-01T00:00Z"),
    cycle: false,
  });
  // (A pause needs a plan verified within a day, so the check is moved too.)
  verify(d, Date.parse("2027-02-28T23:00Z"));
  assert.equal(
    gate(d, "orders", Date.parse("2027-02-28T23:59:59Z")).allowed,
    false,
  );
  assert.deepEqual(gate(d, "orders", Date.parse("2027-03-01T00:00Z")), {
    allowed: true,
    reason: "within",
  });
});

test("counting a unit is idempotent and validates its key", () => {
  const { d } = setup(free);
  assert.equal(meter.recordUsage(d, shop, "orders", "77", now, now), "counted");
  assert.equal(
    meter.recordUsage(d, shop, "orders", "77", now, now),
    "duplicate",
  );
  assert.equal(
    meter.recordUsage(d, shop, "orders", "77", now + 5, now),
    "duplicate",
  );
  assert.equal(meter.recordUsage(d, shop, "alerts", "77", now, now), "counted");
  assert.equal(d.one("select count(*) n from plans_usage").n, 2);
  for (const key of ["", "a b", "buyer@example.test", 7, "x".repeat(81)])
    assert.throws(
      () => meter.recordUsage(d, shop, "orders", key, now, now),
      TypeError,
    );
  assert.throws(
    () => meter.recordUsage(d, shop, "orders", "1", NaN, now),
    TypeError,
  );
  assert.throws(
    () => meter.recordUsage(d, shop, "sms", "1", now, now),
    TypeError,
  );
});

test("overage is billed only by the owner's choice, at the accepted price, inside a cycle", () => {
  // Default choice: pause. Nothing is ever billed.
  const paused = setup(lite);
  assert.deepEqual(paused.add("orders", 4), Array(4).fill("counted"));
  assert.equal(gate(paused.d, "orders").allowed, false);
  assert.equal(paused.d.one("select count(*) n from plans_charges").n, 0);

  const { d, add } = setup(lite, { orders: "overage" });
  assert.deepEqual(add("orders", 3), Array(3).fill("counted"));
  assert.deepEqual(gate(d, "orders"), { allowed: true, reason: "overage" });
  assert.deepEqual(add("orders", 2), ["billable", "billable"]);
  const charges = d.all("select * from plans_charges order by created,id");
  assert.equal(charges.length, 2);
  for (const charge of charges) {
    assert.equal(charge.state, "pending");
    assert.equal(charge.unit, 2000);
    assert.equal(charge.period, cycle.start);
    assert.match(charge.id, /^ps_[0-9a-f]{48}$/);
    assert.ok(charge.id.length <= 64);
    assert.ok(!charge.id.includes(charge.key));
  }
  assert.notEqual(charges[0].id, charges[1].id);
  // Alerts were left on pause, so they pause on their own limit.
  add("alerts", 6);
  assert.equal(gate(d, "alerts").allowed, false);
  assert.equal(
    d.one("select count(*) n from plans_charges where kind='alerts'").n,
    0,
  );
  // A unit dated in a closed period is counted there and never billed.
  assert.deepEqual(add("orders", 1, cycle.start - 1), ["counted"]);

  // Each of these may not be billed. The first five are proven by a fresh
  // plan check, so new activity pauses. The last two have no fresh proof
  // (the plan could not be verified for a day; the verified cycle is over),
  // so nothing is billed AND nothing is paused: the extra units are free.
  for (const [name, billing, choice, at, pauses] of [
    [
      "trial",
      { ...lite, cycle: undefined, trial: { ends: now + day } },
      { orders: "overage" },
      now,
      true,
    ],
    ["free", free, { orders: "overage" }, now, true],
    ["no consent", lite, { orders: "overage", consent: {} }, now, true],
    [
      "undated",
      lite,
      { orders: "overage", consent: { orders: 0.2 } },
      now,
      true,
    ],
    [
      "price rose",
      { ...lite, overage: { orders: 0.5, alerts: 0.01 } },
      { orders: "overage" },
      now,
      true,
    ],
    ["stale", lite, { orders: "overage" }, now + meter.FRESH, false],
    ["cycle over", lite, { orders: "overage" }, cycle.end + 1000, false],
  ]) {
    const case_ = setup(billing, choice);
    for (let i = 0; i < 6; i++)
      assert.equal(
        meter.recordUsage(case_.d, shop, "orders", "9" + i, at - 1, at),
        "counted",
        name,
      );
    assert.equal(
      case_.d.one("select count(*) n from plans_charges").n,
      0,
      name,
    );
    assert.deepEqual(
      meter.planGate(case_.d, on, shop, "orders", at),
      pauses
        ? { allowed: false, reason: "limit" }
        : { allowed: true, reason: "stale" },
      name,
    );
  }
});

test("the owner's spending cap stops overage and pauses instead", () => {
  const { d, add } = setup(lite, {
    orders: "overage",
    alerts: "overage",
    cap: 0.41,
  });
  add("orders", 3);
  add("alerts", 5);
  assert.deepEqual(add("orders", 2), ["billable", "billable"]);
  // 0.40 is committed. One alert at 0.01 still fits, the next unit does not.
  assert.equal(gate(d, "orders").allowed, false);
  assert.equal(gate(d, "alerts").reason, "overage");
  assert.deepEqual(add("alerts", 2), ["billable", "counted"]);
  assert.equal(gate(d, "alerts").allowed, false);
  assert.deepEqual(add("orders", 1), ["counted"]);
  assert.equal(meter.committed(d, shop, { start: cycle.start }), 4100);
  // A charge that failed for good frees its share of the cap.
  d.run("UPDATE plans_charges SET state='failed' WHERE kind='alerts'");
  assert.equal(gate(d, "alerts").reason, "overage");
});

test("summary reports usage, the 80% and 100% levels and the exact next charge", () => {
  const { d, add } = setup(
    { ...lite, limits: { orders: 10, alerts: 5 } },
    { orders: "overage" },
  );
  add("orders", 7);
  let view = meter.summary(d, on, shop, now);
  assert.equal(view.usage.orders.level, "ok");
  assert.equal(view.usage.alerts.level, "ok");
  add("orders", 1);
  add("alerts", 4);
  view = meter.summary(d, on, shop, now);
  assert.equal(view.usage.orders.level, "near");
  assert.equal(view.usage.alerts.level, "near");
  assert.equal(view.usage.orders.paused, false);
  add("orders", 5);
  add("alerts", 2);
  view = meter.summary(d, on, shop, now);
  assert.equal(view.verified, true);
  assert.equal(view.tier, "lite");
  assert.deepEqual(view.period, { ...cycle, cycle: true });
  assert.deepEqual(view.usage.orders, {
    used: 13,
    limit: 10,
    level: "limit",
    mode: "overage",
    paused: false,
    atLimit: false,
    extra: 3,
    billedUnits: 3,
    billed: 0.6,
    unit: 0.2,
    accepted: 0.2,
  });
  assert.equal(view.usage.alerts.level, "limit");
  assert.equal(view.usage.alerts.paused, true);
  assert.equal(view.usage.alerts.extra, 1);
  assert.equal(view.usage.alerts.billedUnits, 0);
  assert.deepEqual(view.next, {
    amount: 10.6,
    date: cycle.end,
    plan: 10,
    overage: 0.6,
  });
  assert.deepEqual(view.charges, { waiting: 3, unbilled: 0 });
  d.run("UPDATE plans_charges SET state='failed' WHERE rowid=1");
  d.run("UPDATE plans_charges SET state='accepted' WHERE rowid=2");
  view = meter.summary(d, on, shop, now);
  assert.equal(view.next.amount, 10.4);
  assert.deepEqual(view.charges, { waiting: 1, unbilled: 1 });

  const cases = [
    [free, { amount: 0, date: null, plan: 0, overage: 0 }],
    [
      { ...lite, cycle: undefined, trial: { ends: now + day } },
      { amount: 10, date: now + day, plan: 10, overage: 0, trial: true },
    ],
    [
      { ...lite, ending: true },
      { amount: 0, date: cycle.end, plan: 0, overage: 0, ending: true },
    ],
    // A scheduled change: the new plan's verified price, not the current one.
    [
      { ...lite, pending: "pro", charge: { plan: 29, pending: "pro" } },
      { amount: 29, date: cycle.end, plan: 29, overage: 0, pending: "pro" },
    ],
    // A discount: the discounted amount.
    [
      { ...lite, charge: { plan: 8, discounted: true } },
      { amount: 8, date: cycle.end, plan: 8, overage: 0, discounted: true },
    ],
    [
      {
        ...lite,
        cycle: undefined,
        trial: { ends: now + day },
        charge: { plan: 5, discounted: true },
      },
      {
        amount: 5,
        date: now + day,
        plan: 5,
        overage: 0,
        trial: true,
        discounted: true,
      },
    ],
    // Not proven: no amount, never the list price as a guess.
    ...["period", "pending", "discount"].map((reason) => [
      { ...lite, charge: { plan: null, reason } },
      {
        amount: null,
        date: cycle.end,
        plan: null,
        overage: 0,
        unknown: reason,
      },
    ]),
    [
      { ...lite, charge: undefined },
      {
        amount: null,
        date: cycle.end,
        plan: null,
        overage: 0,
        unknown: "unverified",
      },
    ],
    [
      {
        ...lite,
        cycle: undefined,
        trial: { ends: now + day },
        charge: { plan: null, reason: "discount" },
      },
      {
        amount: null,
        date: now + day,
        plan: null,
        overage: 0,
        trial: true,
        unknown: "discount",
      },
    ],
    // A paid plan that ends is not charged again, whatever was unknown.
    [
      { ...lite, ending: true, charge: { plan: null, reason: "period" } },
      { amount: 0, date: cycle.end, plan: 0, overage: 0, ending: true },
    ],
    [{ ...lite, cycle: undefined }, null],
  ];
  for (const [billing, next] of cases)
    assert.deepEqual(meter.summary(setup(billing).d, on, shop, now).next, next);
  assert.deepEqual(meter.summary(setup().d, on, shop, now), {
    verified: false,
  });
  // Overage is still added when the plan amount is unknown, but no total.
  const yearly = setup(
    {
      ...lite,
      limits: { orders: 1, alerts: 5 },
      billingPeriod: "ANNUAL",
      charge: { plan: null, reason: "period" },
    },
    { orders: "overage" },
  );
  yearly.add("orders", 3);
  view = meter.summary(yearly.d, on, shop, now);
  assert.equal(view.monthly, false);
  assert.deepEqual(view.next, {
    amount: null,
    date: cycle.end,
    plan: null,
    overage: 0.4,
    unknown: "period",
  });
});

test("nothing is reported as paused unless the storefront routes consult the gate", (t) => {
  t.after(() => (meter.wiring.enforced = true));
  const { d, add } = setup(lite);
  add("orders", 3);
  assert.equal(gate(d, "orders").allowed, false);
  let view = meter.summary(d, on, shop, now);
  assert.equal(view.enforced, true);
  assert.equal(view.usage.orders.paused, true);
  assert.equal(view.usage.orders.atLimit, true);
  meter.wiring.enforced = false;
  view = meter.summary(d, on, shop, now);
  assert.equal(view.enforced, false);
  assert.equal(view.usage.orders.paused, false);
  assert.equal(view.usage.orders.atLimit, true);
  // The gate's own answer does not depend on who calls it.
  assert.equal(gate(d, "orders").allowed, false);
});

test("erasing an order keeps the count and forgets the identifier, and retention deletes old rows", () => {
  const { d } = setup(lite, { orders: "overage" });
  for (const id of ["501", "502", "503", "504"])
    meter.recordUsage(d, shop, "orders", id, now - 1, now);
  meter.recordUsage(d, other, "orders", "504", now - 1, now);
  d.run(
    "insert into plans_events(shop,order_id,received) values(?,?,?)",
    shop,
    "504",
    now,
  );
  meter.forgetOrder(d, shop, "504");
  meter.forgetOrder(d, shop, "504");
  meter.forgetOrder(d, shop, "not-a-number");
  // A random replacement or charge ID may legitimately contain "504".
  // Check the actual identifiers, including the relation between the rows.
  const usage = d
    .all("select key from plans_usage where shop=?", shop)
    .map((row) => row.key);
  const charge = d.one("select key from plans_charges where shop=?", shop);
  assert.deepEqual(usage.filter((key) => !key.startsWith("redacted:")).sort(), [
    "501",
    "502",
    "503",
  ]);
  assert.match(charge.key, /^redacted:[0-9a-f]{24}$/);
  assert.equal(usage.filter((key) => key === charge.key).length, 1);
  assert.equal(
    d.one(
      "select count(*) n from plans_events where shop=? and order_id=?",
      shop,
      "504",
    ).n,
    0,
  );
  assert.equal(meter.used(d, shop, "orders", cycle), 4);
  assert.equal(
    d.one("select count(*) n from plans_charges where shop=?", shop).n,
    1,
  );
  assert.equal(
    d.one(
      "select count(*) n from plans_usage where shop=? and key='504'",
      other,
    ).n,
    1,
  );

  const old = now - meter.RETENTION - 1;
  for (let i = 0; i < 501; i++)
    d.run(
      "insert into plans_usage(shop,kind,key,at,recorded) values(?,?,?,?,?)",
      shop,
      "alerts",
      "old" + i,
      old,
      old,
    );
  d.run(
    "insert into plans_usage(shop,kind,key,at,recorded) values(?,?,?,?,?)",
    other,
    "alerts",
    "old",
    old,
    old,
  );
  d.run(
    "insert into plans_events(shop,order_id,received) values(?,?,?)",
    shop,
    "9",
    now - 8 * day,
  );
  d.run(
    "insert into plans_charges(shop,id,kind,key,at,unit,period,state,created,updated) values(?,?,?,?,?,?,?,?,?,?)",
    shop,
    "ps_old",
    "orders",
    "old",
    old,
    1,
    old,
    "accepted",
    old,
    old,
  );
  assert.equal(meter.expire(d, shop, now), true);
  assert.equal(meter.expire(d, shop, now), false);
  assert.equal(
    d.one(
      "select count(*) n from plans_usage where shop=? and at<?",
      shop,
      now - day,
    ).n,
    0,
  );
  assert.equal(
    d.one("select count(*) n from plans_events where shop=?", shop).n,
    0,
  );
  assert.equal(
    d.one("select count(*) n from plans_charges where id='ps_old'").n,
    0,
  );
  assert.equal(meter.used(d, shop, "orders", cycle), 4);
  // Another shop's rows wait for that shop's own pass.
  assert.equal(
    d.one(
      "select count(*) n from plans_usage where shop=? and key='old'",
      other,
    ).n,
    1,
  );
  // Uninstall removes everything through the stores cascade.
  d.run("delete from stores where shop=?", shop);
  for (const table of [
    "plans_usage",
    "plans_state",
    "plans_charges",
    "plans_events",
  ])
    assert.equal(
      d.one(`select count(*) n from ${table} where shop=?`, shop).n,
      0,
    );
});
