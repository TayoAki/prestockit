import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../../db.js";
import { migrateKit } from "../../feature-kit.js";
import * as meter from "./meter.js";

const shop = "first.myshopify.com";
const other = "second.myshopify.com";
const day = 86400000;
const now = Date.parse("2027-01-12T12:00Z");
const env = { FEATURE_PLANS: "1" };

function fixture(enabled = true) {
  let raw;
  const migrate = (enabled) => meter.migrate(raw, { enabled });
  const d = database(":memory:", [
    migrateKit,
    (db) => {
      raw = db;
      migrate(enabled);
    },
  ]);
  for (const s of [shop, other]) d.run("insert into stores(shop) values(?)", s);
  function receipt(
    key,
    {
      tenant = shop,
      feature = "alert-triggers",
      provider = "a".repeat(64),
      state = "accepted",
      started = now - 100,
      updated = started,
    } = {},
  ) {
    d.run(
      `insert into feature_mail(shop,feature,key,body_tag,state,provider_tag,started,updated)
      values(?,?,?,'private-payload-digest',?,?,?,?)`,
      tenant,
      feature,
      key,
      state,
      provider,
      started,
      updated,
    );
  }
  const read = (at = now, flags = env) =>
    meter.readWaitlistAlerts(
      { d, env: flags, shop, now: at },
      meter.state(d, shop),
    );
  const count = (table) =>
    d.one("select count(*) n from " + table + " where shop=?", shop).n;
  return { d, migrate, receipt, read, count };
}

test("only initial accepted waitlist mail enters the existing Free alert allowance", () => {
  const { d, receipt, read, count } = fixture();
  meter.saveSnapshot(
    d,
    shop,
    {
      allowed: true,
      tier: "free",
      limits: { alerts: 2, orders: 2 },
    },
    now,
  );
  receipt("wl.1"); // any-option
  receipt("wl.2"); // first publication
  receipt("wl.3", { tenant: other });
  receipt("wl.4", { provider: null });
  receipt("wl.5", { provider: "" });
  receipt("wl.6", { provider: "not-a-receipt" });
  receipt("wl.7", { started: now - 30 * day });
  for (const [i, state] of [
    "failed",
    "uncertain",
    "retry",
    "processing",
  ].entries())
    receipt("wl." + (i + 8), { state });
  for (const key of [
    "wc.1",
    "fu.1.1",
    "wl.",
    "wl.0",
    "wl.01",
    "wl.1.2",
    "wl.1x",
    "test.1",
  ])
    receipt(key);
  for (const feature of ["digests", "signup", "plans"])
    receipt("wl.1", { feature });
  read(now, { FEATURE_PLANS: "0" });
  assert.equal(count("plans_usage"), 0);
  read();
  assert.equal(count("plans_usage"), 2);
  assert.equal(meter.planGate(d, env, shop, "alerts", now).reason, "limit");
  assert.equal(count("plans_charges"), 0);
  assert.equal(
    d.one("select count(*) n from plans_usage where shop=?", other).n,
    0,
  );
  for (const row of d.all("select * from plans_usage")) {
    assert.match(row.key, /^wl:[a-f0-9]{64}$/);
    assert.notEqual(row.key, "wl:" + "a".repeat(64));
    assert.equal(row.kind, "alerts");
  }
  d.run("delete from feature_mail where shop=?", shop);
  read();
  assert.equal(count("plans_usage"), 2);
  d.run("delete from stores where shop=?", shop);
  assert.equal(count("plans_usage"), 0);
});

test("bounded batches handle tied timestamps, late acceptance, replay and a restart before the first tick", () => {
  const { d, receipt, read, count, migrate } = fixture();
  for (let i = 1; i <= 205; i++) receipt("wl." + i);
  receipt("wl.206", { state: "retry" });
  migrate(true);
  read();
  assert.equal(count("plans_usage"), 200);
  read();
  assert.equal(count("plans_usage"), 205);
  d.run(
    "update feature_mail set state='accepted',updated=? where key='wl.206'",
    now,
  );
  read(now + 1);
  assert.equal(count("plans_usage"), 206);
  d.run("update plans_state set waitlist_updated=0,waitlist_row=0");
  read(now + 2);
  read(now + 3);
  assert.equal(count("plans_usage"), 206);
  assert.equal(count("plans_charges"), 0);
});

test("activation and reactivation skip historical receipts and in-flight pre-activation retries", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { d, migrate, receipt, read, count } = fixture(false);
  receipt("wl.1");
  receipt("wl.2", { started: now - 10, updated: now + 10 });
  migrate(true);
  receipt("wl.3", { started: now + 5 });
  read(now + 20);
  assert.equal(count("plans_usage"), 1);
  assert.equal(d.one("select at from plans_usage").at, now + 5);
  migrate(false);
  receipt("wl.4", { started: now + 30 });
  t.mock.timers.tick(40);
  migrate(true);
  receipt("wl.5", { started: now + 50 });
  read(now + 60);
  assert.deepEqual(
    d.all("select at from plans_usage order by at").map((x) => x.at),
    [now + 5, now + 50],
  );
  assert.equal(count("plans_charges"), 0);
});

test("the standing consent, original send time and accepted cap still govern overage intents", () => {
  const { d, receipt, read, count } = fixture();
  meter.saveSnapshot(
    d,
    shop,
    {
      allowed: true,
      tier: "lite",
      limits: { alerts: 1, orders: 1 },
      price: 10,
      cycle: { start: now - day, end: now + 29 * day },
      overage: { alerts: 0.01 },
      billingPeriod: "EVERY_30_DAYS",
      charge: { plan: 10 },
    },
    now,
  );
  meter.recordUsage(d, shop, "alerts", "regular-mail-job", now - 2000, now);
  d.run(
    "update plans_state set alerts_mode='overage',cap=0.01,consent=? where shop=?",
    JSON.stringify({ alerts: 0.01, at: now - 500 }),
    shop,
  );
  receipt("wl.1", { started: now - 1000, updated: now - 200 });
  receipt("wl.2", { started: now - 100 });
  receipt("wl.3", { started: now - 50 });
  read();
  assert.equal(count("plans_usage"), 4);
  assert.equal(count("plans_charges"), 1);
  assert.equal(d.one("select at from plans_charges").at, now - 100);
  d.run("update plans_state set waitlist_updated=0,waitlist_row=0,cap=1");
  read();
  assert.equal(count("plans_charges"), 1);
});

test("plans-only installations do not require the feature mail table", () => {
  const d = database(":memory:", [
    (db) => meter.migrate(db, { enabled: true }),
  ]);
  d.run("insert into stores(shop) values(?)", shop);
  const row = meter.ensure(d, shop);
  meter.readWaitlistAlerts({ d, env, shop, now }, row);
  assert.equal(d.one("select count(*) n from plans_usage").n, 0);
});
