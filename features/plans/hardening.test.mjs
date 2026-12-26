// Properties the plans feature must keep whatever else changes: the count
// resets once per cycle, a spending cap is never exceeded, the usage-event
// transport follows Shopify's documented contract, plan gates only stand in
// front of switching something ON, and no code path can change a plan.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { database } from "../../db.js";
import * as meter from "./meter.js";
import feature from "./index.js";
import { sendUsageEvent, transport } from "./events.js";
import { FEATURE_TIERS, requiredTier, tierGate } from "./gates.js";
import { TIER_ORDER, capabilityTier } from "./tiers.js";

const shop = "hardening.myshopify.com",
  day = 86400000,
  now = Date.parse("2027-02-10T12:00Z"),
  cycle = { start: now - 5 * day, end: now + 25 * day },
  length = 30 * day,
  on = { FEATURE_PLANS: "1" };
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
function setup(billing, choose) {
  const d = database(":memory:", [meter.migrate]);
  d.run("insert into stores(shop) values(?)", shop);
  if (billing) meter.saveSnapshot(d, shop, billing, now);
  if (choose)
    d.run(
      "UPDATE plans_state SET orders_mode=?,alerts_mode=?,cap=?,consent=? WHERE shop=?",
      choose.orders ?? "pause",
      choose.alerts ?? "pause",
      choose.cap ?? null,
      JSON.stringify(
        "consent" in choose
          ? choose.consent
          : { orders: 0.2, alerts: 0.01, at: cycle.start },
      ),
      shop,
    );
  let n = 0;
  const add = (kind, count, at = now - 1000, when = now) => {
    const results = [];
    for (let i = 0; i < count; i++)
      results.push(
        meter.recordUsage(d, shop, kind, String(1000 + ++n), at, when),
      );
    return results;
  };
  return { d, add };
}
const count = (d, sql, ...args) => d.one(sql, ...args).n;

test("the count resets exactly once when a billing cycle ends, with or without Shopify", () => {
  const { d, add } = setup(lite, { orders: "overage" });
  assert.deepEqual(add("orders", 4), [
    "counted",
    "counted",
    "counted",
    "billable",
  ]);
  const old = meter.state(d, shop).snapshot;
  assert.deepEqual(meter.periodOf(old, cycle.end - 1), {
    start: cycle.start,
    end: cycle.end,
    cycle: true,
  });
  // The cycle ends and the plan has not been read again yet (or cannot be).
  // The next period starts at the cycle end, not at a calendar boundary, and
  // nothing can be billed in it until the plan is verified.
  const after = cycle.end + 3600000;
  const provisional = meter.periodOf(old, after);
  assert.deepEqual(provisional, {
    start: cycle.end,
    end: cycle.end + length,
    cycle: false,
  });
  assert.equal(meter.used(d, shop, "orders", provisional), 0);
  assert.deepEqual(add("orders", 1, after - 1000, after), ["counted"]);
  // A late unit from the closed cycle is counted there and never billed.
  assert.deepEqual(add("orders", 1, cycle.end - 1000, after), ["counted"]);
  assert.equal(meter.used(d, shop, "orders", provisional), 1);
  assert.equal(count(d, "select count(*) n from plans_charges"), 1);
  // Shopify answers: the new cycle starts where the old one ended. It is
  // the same period, so the count is not reset a second time.
  meter.saveSnapshot(
    d,
    shop,
    { ...lite, cycle: { start: cycle.end, end: cycle.end + length } },
    after,
  );
  const verified = meter.periodOf(meter.state(d, shop).snapshot, after);
  assert.deepEqual(verified, {
    start: cycle.end,
    end: cycle.end + length,
    cycle: true,
  });
  assert.equal(meter.used(d, shop, "orders", verified), 1);
  assert.deepEqual(add("orders", 3, after - 500, after), [
    "counted",
    "counted",
    "billable",
  ]);
  // The charge of the old cycle belongs to the old cycle only.
  assert.equal(meter.committed(d, shop, { start: cycle.start }), 2000);
  assert.equal(meter.committed(d, shop, verified), 2000);
  // After a long outage the period still follows the 30-day rhythm.
  assert.deepEqual(meter.periodOf(old, cycle.end + 2.5 * length), {
    start: cycle.end + 2 * length,
    end: cycle.end + 3 * length,
    cycle: false,
  });
  // A snapshot whose cycle has not started yet, or is malformed, falls back
  // to the calendar month and is never billable.
  for (const broken of [
    { start: now + day, end: now + 31 * day },
    { start: now, end: now },
    { start: "x", end: now + day },
    { start: now - day },
  ])
    assert.deepEqual(meter.periodOf({ cycle: broken }, now), {
      start: Date.parse("2027-02-01T00:00Z"),
      end: Date.parse("2027-03-01T00:00Z"),
      cycle: false,
    });
});

test("a yearly billing cycle is metered by calendar month and never billed as overage", () => {
  // Shopify does not combine usage charges with yearly billing, and the
  // included amounts are monthly: a year-long cycle is not the period.
  const yearly = {
    ...lite,
    billingPeriod: "ANNUAL",
    cycle: { start: now - 100 * day, end: now + 265 * day },
  };
  const { d, add } = setup(yearly, { orders: "overage" });
  const period = meter.periodOf(meter.state(d, shop).snapshot, now);
  assert.deepEqual(period, {
    start: Date.parse("2027-02-01T00:00Z"),
    end: Date.parse("2027-03-01T00:00Z"),
    cycle: false,
  });
  // Orders of earlier months in the same yearly cycle do not use up this
  // month's amount.
  add("orders", 3, now - 60 * day);
  assert.equal(meter.planGate(d, on, shop, "orders", now).reason, "within");
  assert.deepEqual(add("orders", 5), Array(5).fill("counted"));
  assert.equal(count(d, "select count(*) n from plans_charges"), 0);
  assert.deepEqual(meter.planGate(d, on, shop, "orders", now), {
    allowed: false,
    reason: "limit",
  });
  assert.equal(meter.summary(d, on, shop, now).next, null);
});

test("the owner's cap is never exceeded, whatever mix of units arrives and whatever state the charges are in", () => {
  const cap = 1.03;
  const { d, add } = setup(lite, {
    orders: "overage",
    alerts: "overage",
    cap,
  });
  add("orders", 3);
  add("alerts", 5);
  const states = ["pending", "sending", "retry", "accepted"];
  for (let i = 0; i < 60; i++) {
    const [result] = add(i % 3 ? "alerts" : "orders", 1);
    // Charges move through their states while more units arrive.
    d.run(
      "UPDATE plans_charges SET state=? WHERE rowid=(SELECT max(rowid) FROM plans_charges)",
      states[i % states.length],
    );
    const committed = meter.committed(d, shop, { start: cycle.start });
    assert.ok(committed <= cap * 10000, "cap exceeded at unit " + i);
    if (result === "counted")
      assert.ok(
        committed + (i % 3 ? 100 : 2000) > cap * 10000,
        "a unit under the cap was not billed",
      );
  }
  // 5 orders at 0.20 and 3 alerts at 0.01 fit under 1.03.
  assert.equal(meter.committed(d, shop, { start: cycle.start }), 10300);
  assert.equal(meter.planGate(d, on, shop, "orders", now).allowed, false);
  assert.equal(meter.planGate(d, on, shop, "alerts", now).allowed, false);
  // A cap of zero bills nothing at all.
  const zero = setup(lite, { orders: "overage", cap: 0 });
  assert.deepEqual(zero.add("orders", 5), Array(5).fill("counted"));
  assert.equal(count(zero.d, "select count(*) n from plans_charges"), 0);
  // Without the owner's choice there is no charge, cap or no cap.
  const paused = setup(lite, { cap: 50 });
  assert.deepEqual(paused.add("orders", 5), Array(5).fill("counted"));
  assert.equal(count(paused.d, "select count(*) n from plans_charges"), 0);
  // "Overage" stored without a recorded consent bills nothing either.
  const unconsented = setup(lite, { orders: "overage", consent: null });
  assert.deepEqual(unconsented.add("orders", 5), Array(5).fill("counted"));
  assert.equal(count(unconsented.d, "select count(*) n from plans_charges"), 0);
});

test("late usage needs uninterrupted consent for its own meter and price", async () => {
  const { d } = setup(lite);
  const save = async (at, orders, alerts, billing = lite) => {
    const result = await feature.actions.plansChoose.handler({
      d,
      shop,
      now: at,
      env: on,
      staff: { owner: true },
      expires: Date.now() + day,
      body: { action: "plansChoose", orders, alerts, cap: null },
      entitlement: async () => billing,
    });
    assert.equal(result.ok, true);
  };
  const record = (kind, key, at) =>
    meter.recordUsage(d, shop, kind, key, at, now);
  for (const kind of meter.KINDS)
    for (let i = 0; i < lite.limits[kind]; i++)
      record(kind, String(i), now - day);

  await save(now - 4000, "overage", "pause");
  await save(now - 3000, "overage", "overage");
  assert.equal(record("orders", "late", now - 5000), "counted");
  assert.equal(record("orders", "active", now - 3500), "billable");
  assert.equal(record("alerts", "late", now - 3500), "counted");
  await save(now - 2000, "pause", "overage");
  await save(now - 1000, "overage", "overage");
  assert.equal(record("orders", "paused", now - 1500), "counted");
  assert.equal(record("orders", "renewed", now - 1000), "billable");
  assert.equal(record("alerts", "continuous", now - 2500), "billable");
  await save(now - 500, "overage", "overage", {
    ...lite,
    overage: { orders: 0.3, alerts: 0.01 },
  });
  assert.equal(record("orders", "old-price", now - 750), "counted");
  assert.equal(record("orders", "new-price", now - 250), "billable");
  assert.equal(record("orders", "late", now - 5000), "duplicate");
  assert.equal(count(d, "select count(*) n from plans_charges"), 4);
});

test("a unit keeps its one row and its one charge across replays, periods and plan changes", () => {
  const { d, add } = setup(lite, { orders: "overage" });
  add("orders", 3);
  assert.equal(
    meter.recordUsage(d, shop, "orders", "777", now - 10, now),
    "billable",
  );
  const before = d.one("select id,unit,period from plans_charges");
  // The same order again: at once, with another time, in the next cycle,
  // and after the price changed.
  for (const [at, when] of [
    [now - 10, now],
    [now - 5, now + 1000],
    [cycle.end + 10, cycle.end + 20],
  ])
    assert.equal(
      meter.recordUsage(d, shop, "orders", "777", at, when),
      "duplicate",
    );
  meter.saveSnapshot(
    d,
    shop,
    { ...lite, overage: { orders: 0.1, alerts: 0.01 } },
    now,
  );
  assert.equal(
    meter.recordUsage(d, shop, "orders", "777", now, now),
    "duplicate",
  );
  assert.deepEqual(
    { ...d.one("select id,unit,period from plans_charges") },
    {
      ...before,
    },
  );
  assert.equal(
    count(d, "select count(*) n from plans_usage where key='777'"),
    1,
  );
  // The idempotency key fits Shopify's 64 characters and is never reused.
  const ids = new Set(Array.from({ length: 200 }, () => meter.chargeId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^ps_[0-9a-f]{48}$/);
});

test("a text-message alert dated in the future is counted now, once per segment", () => {
  const { d } = setup(lite);
  const ctx = { d, shop, now };
  const event = {
    channel: "sms",
    key: "message-1",
    segments: 2,
    at: now + 400 * day,
  };
  feature.events["alert.sent"](ctx, event);
  feature.events["alert.sent"](ctx, event);
  assert.deepEqual(
    d.all("select key,at from plans_usage order by key").map((r) => ({ ...r })),
    [
      { key: "sms:message-1:1", at: now },
      { key: "sms:message-1:2", at: now },
    ],
  );
  // Other channels are read from the mail log, and a bad key is ignored.
  feature.events["alert.sent"](ctx, { channel: "email", key: "m2" });
  feature.events["alert.sent"](ctx, { channel: "sms", key: "a b@c" });
  assert.equal(count(d, "select count(*) n from plans_usage"), 2);
});

// --- The App Events transport, against the documented contract ------------

function events(t, respond) {
  const calls = [];
  const original = transport.fetch;
  t.after(() => (transport.fetch = original));
  transport.fetch = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) };
    calls.push(call);
    if (url === "https://api.shopify.com/auth/access_token")
      return (
        respond.token?.(call) ??
        Response.json({
          access_token: "token-" + calls.length,
          token_type: "Bearer",
        })
      );
    return respond.event(call);
  };
  // Not real credentials: built here so that nothing resembles a key.
  const env = {
    SHOPIFY_API_KEY: "fixture" + "-client",
    SHOPIFY_API_SECRET: "fixture" + "-not-a-secret",
  };
  const event = {
    shopId: "gid://shopify/Shop/11",
    handle: "preorder_order_overage",
    at: now - 60000,
    id: meter.chargeId(),
  };
  return { calls, env, event };
}

test("a usage event is sent exactly as the App Events reference describes", async (t) => {
  const { calls, env, event } = events(t, {
    event: () => Response.json({ success: true }, { status: 202 }),
  });
  assert.equal(await sendUsageEvent(env, event, now), "accepted");
  assert.equal(calls.length, 2);
  const [token, sent] = calls;
  assert.equal(token.init.method, "POST");
  assert.deepEqual(token.body, {
    client_id: env.SHOPIFY_API_KEY,
    client_secret: env.SHOPIFY_API_SECRET,
    grant_type: "client_credentials",
  });
  // Shopify answers 403 to a token request without a User-Agent.
  assert.ok(token.init.headers["User-Agent"]);
  assert.equal(sent.url, "https://api.shopify.com/app/2026-10/events");
  assert.equal(sent.init.method, "POST");
  assert.equal(sent.init.headers.Authorization, "Bearer token-1");
  assert.equal(sent.init.headers["Content-Type"], "application/json");
  assert.deepEqual(sent.body, {
    shop_id: "gid://shopify/Shop/11",
    event_handle: "preorder_order_overage",
    timestamp: new Date(now - 60000).toISOString(),
    idempotency_key: event.id,
    attributes: { value: 1 },
  });
  assert.ok(sent.body.idempotency_key.length <= 64);
  assert.match(sent.body.event_handle, /^[A-Za-z0-9_./-]{1,128}$/);
  // The token is reused for 45 of its 60 minutes, then requested again.
  await sendUsageEvent(env, event, now + 44 * 60000);
  assert.equal(calls.length, 3);
  await sendUsageEvent(env, event, now + 46 * 60000);
  assert.equal(calls.length, 5);
  // The version is 2026-10 unless the owner sets another documented form.
  for (const [version, path] of [
    ["unstable", "unstable"],
    ["2027-01", "2027-01"],
    ["../v1", "2026-10"],
    ["", "2026-10"],
  ]) {
    await sendUsageEvent({ ...env, APP_EVENTS_VERSION: version }, event, now);
    assert.equal(
      calls.at(-1).url,
      "https://api.shopify.com/app/" + path + "/events",
    );
  }
});

test("only a definite refusal ends a usage event, and everything unclear is retried with the same key", async (t) => {
  let answer;
  const { calls, env, event } = events(t, { event: () => answer() });
  const json = (status, body) => () => Response.json(body, { status });
  for (const [name, respond, expected] of [
    ["received", json(202, { success: true }), "accepted"],
    [
      "received, no body",
      () => new Response(null, { status: 202 }),
      "accepted",
    ],
    [
      "received, not JSON",
      () => new Response("ok", { status: 202 }),
      "accepted",
    ],
    // "error: present when success is false": Shopify did not take it.
    ["202 success:false", json(202, { success: false, error: "x" }), "retry"],
    ["invalid request", json(400, { success: false }), "failed"],
    ["not installed", json(403, { success: false }), "failed"],
    ["bad token", json(401, { error: "Unauthorized" }), "retry"],
    ["still processing", json(409, { success: false }), "retry"],
    ["rate limit", json(429, { success: false }), "retry"],
    ["unknown version", json(404, {}), "retry"],
    ["unprocessable", json(422, {}), "retry"],
    ["Shopify error", json(500, {}), "retry"],
    ["unavailable", json(503, {}), "retry"],
    [
      "lost",
      () => {
        throw Error("socket hang up");
      },
      "retry",
    ],
  ]) {
    answer = respond;
    assert.equal(await sendUsageEvent(env, event, now), expected, name);
    assert.equal(calls.at(-1).body.idempotency_key, event.id, name);
  }
  // After a 401 the token is requested again instead of being reused.
  answer = json(401, {});
  const tokens = () =>
    calls.filter((call) => call.url.endsWith("/auth/access_token")).length;
  const before = tokens();
  await sendUsageEvent(env, event, now);
  answer = json(202, { success: true });
  await sendUsageEvent(env, event, now);
  assert.equal(tokens(), before + 1);
});

test("without credentials or a token no usage event leaves, and it is retried later", async (t) => {
  const { calls, env, event } = events(t, {
    token: () => Response.json({}, { status: 403 }),
    event: () => assert.fail("no event without a token"),
  });
  assert.equal(await sendUsageEvent({}, event, now), "retry");
  assert.equal(calls.length, 0);
  assert.equal(await sendUsageEvent(env, event, now), "retry");
  assert.equal(calls.length, 1);
});

// --- Plan gates -----------------------------------------------------------

test("a plan gate only stands in front of switching something on", () => {
  const needs = (name, body) => requiredTier(name, body);
  // Requests that switch a paid option OFF, or leave it off, need no plan.
  for (const [name, body] of [
    ["klaviyo", { action: "klaviyoSave", delivery: "app" }],
    ["klaviyo", { action: "klaviyoSave", listId: null }],
    ["klaviyo", { action: "klaviyoSave", events: false, scope: "consented" }],
    ["klaviyo", { action: "klaviyoSave" }],
    ["klaviyo", { action: "klaviyoSave", smsMarketing: false }],
    ["mailchimp", { action: "mailchimpSave", listId: null }],
    ["omnisend", { action: "omnisendSave", listId: null }],
    ["sms", { action: "smsSave", enabled: false, linkMode: "custom" }],
    ["flow", { action: "flowSave", delivery: "email" }],
    ["sender", { action: "senderSave", domain: "" }],
    [
      "signup",
      {
        action: "signupSave",
        consent: false,
        askName: false,
        rejoin: false,
        saveCustomers: false,
      },
    ],
    ["alert-triggers", { action: "alertTriggersLaunch", enabled: false }],
    [
      "alert-triggers",
      { action: "alertTriggersVariant", id: "1", locations: null },
    ],
    [
      "alert-triggers",
      {
        action: "alertTriggersSave",
        locations: null,
        groupSize: 0,
        anyOption: false,
      },
    ],
    [
      "deposits",
      { action: "depositsApply", terms: { deposit: { type: "full" } } },
    ],
  ])
    assert.equal(needs(name, body), null, JSON.stringify(body));
  // The same actions switching the option ON need its tier.
  for (const [name, body, tier] of [
    ["klaviyo", { action: "klaviyoSave", delivery: "klaviyo" }, "pro"],
    ["klaviyo", { action: "klaviyoSave", smsMarketing: true }, "pro"],
    ["klaviyo", { action: "klaviyoSave", events: true }, "lite"],
    ["klaviyo", { action: "klaviyoSave", scope: "all" }, "lite"],
    ["klaviyo", { action: "klaviyoSave", listId: "L1" }, "lite"],
    // Switching one thing off does not smuggle another thing on.
    [
      "klaviyo",
      { action: "klaviyoSave", delivery: "app", listId: "L1" },
      "lite",
    ],
    ["mailchimp", { action: "mailchimpSave", listId: "L1" }, "lite"],
    ["mailchimp", { action: "mailchimpSave", doubleOptIn: true }, "lite"],
    ["omnisend", { action: "omnisendSave", listId: "L1" }, "lite"],
    ["sms", { action: "smsSave", enabled: true }, "lite"],
  ])
    assert.equal(needs(name, body)?.tier, tier, JSON.stringify(body));
  // Nothing that keeps existing business running is a gated action: the
  // worker, webhooks and storefront routes are not actions at all, and no
  // gated action collects, continues, disconnects, cancels or removes.
  const gated = Object.values(FEATURE_TIERS).flatMap((entry) =>
    Object.keys(entry.gates),
  );
  assert.ok(gated.length > 10);
  for (const action of gated)
    assert.doesNotMatch(
      action,
      /Collect|Run$|Retry|Disconnect|Cancel|Remove|Delete|Erase|Refund|Release|Unsubscribe|Unpublish|Stop|Pause|Refresh|Choose/,
    );
  for (const [name, body] of [
    ["deposits", { action: "depositsCollect" }],
    ["fulfillment", { action: "fulfillmentRun" }],
    ["klaviyo", { action: "klaviyoDisconnect" }],
    ["cancellation", { action: "cancellationSave", enabled: true }],
    ["plans", { action: "plansChoose", orders: "overage" }],
    ["no-such-feature", { action: "anything" }],
    ["sms", null],
  ])
    assert.equal(needs(name, body), null);
  // Every gate resolves to a real paid capability.
  for (const entry of Object.values(FEATURE_TIERS))
    for (const gate of Object.values(entry.gates))
      if (typeof gate === "string")
        assert.ok(TIER_ORDER.indexOf(capabilityTier(gate)) > 0, gate);
});

test("the tier gate is fail-closed for switching on and silent for everything else", async () => {
  const on_ = { action: "smsSave", enabled: true };
  const billing = (tier) => ({
    entitlement: async () => ({ allowed: true, tier }),
  });
  assert.equal(await tierGate("sms", on_, billing("lite")), null);
  assert.equal(await tierGate("sms", on_, billing("unlimited")), null);
  assert.deepEqual(await tierGate("sms", on_, billing("free")), {
    capability: "sms",
    tier: "lite",
  });
  // No proof of a plan: not switched on. Billing is not even asked when the
  // request switches nothing on.
  for (const entitlement of [
    async () => {
      throw Error("Billing unavailable");
    },
    async () => null,
    async () => ({ allowed: false, tier: "pro" }),
  ])
    assert.deepEqual(await tierGate("sms", on_, { entitlement }), {
      capability: "sms",
      tier: "lite",
    });
  const never = {
    entitlement: async () => assert.fail("billing must not be asked"),
  };
  assert.equal(
    await tierGate("sms", { action: "smsSave", enabled: false }, never),
    null,
  );
  assert.equal(
    await tierGate("deposits", { action: "depositsCollect" }, never),
    null,
  );
});

// --- What the source can and cannot do -------------------------------------

const root = new URL("../../", import.meta.url);
const sources = (directory, into = []) => {
  for (const entry of readdirSync(new URL(directory, root), {
    withFileTypes: true,
  })) {
    // Hidden directories hold no app code (.git, and tool checkouts of this
    // same repository under .claude/worktrees).
    if (
      entry.name.startsWith(".") ||
      ["node_modules", "docs", "coverage"].includes(entry.name)
    )
      continue;
    const path = directory + entry.name;
    if (entry.isDirectory()) sources(path + "/", into);
    else if (
      /\.(js|mjs|html|liquid|toml)$/.test(entry.name) &&
      !/\.test\.(js|mjs)$/.test(entry.name)
    )
      into.push(path);
  }
  return into;
};
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("no code in the app can create, change or cancel a subscription, or bill outside the App Events path", () => {
  const files = sources("");
  assert.ok(files.includes("billing.js") && files.includes("server.js"));
  // Billing API mutations and helpers that create or change a charge.
  const forbidden =
    /appSubscription(Create|Cancel|LineItemUpdate|TrialExtend)|appUsageRecordCreate|appPurchaseOneTimeCreate|appCreditCreate|appRevenueAttributionRecord|billing\.(request|cancel|createUsageRecord|updateUsageCappedAmount)/;
  for (const file of files) assert.doesNotMatch(read(file), forbidden, file);
  // The Partner API is only ever queried, and only for activeSubscription.
  const billing = read("billing.js");
  assert.doesNotMatch(billing, /\bmutation\b/);
  assert.equal(billing.match(/partners\.shopify\.com/g).length, 1);
  // Usage events leave from one place only.
  const senders = files.filter((file) =>
    /api\.shopify\.com\/app\//.test(read(file)),
  );
  assert.deepEqual(senders, ["features/plans/events.js"]);
  const mine = files.filter((file) => file.startsWith("features/plans/"));
  for (const file of mine) {
    const text = read(file);
    assert.doesNotMatch(text, /\bmutation\b\s*[A-Za-z({]/, file);
    // sendUsageEvent is called from the worker's delivery step only.
    if (
      file !== "features/plans/index.js" &&
      file !== "features/plans/events.js"
    )
      assert.doesNotMatch(text, /sendUsageEvent/, file);
  }
  assert.equal(
    read("features/plans/index.js").match(/sendUsageEvent\(/g).length,
    1,
  );
});

test("the feature writes to its own tables only, and the limit gate is consulted only where new activity starts", () => {
  for (const file of [
    "index.js",
    "meter.js",
    "events.js",
    "gates.js",
    "tiers.js",
    "copy.js",
  ]) {
    const text = read("features/plans/" + file);
    for (const [, verb, table] of text.matchAll(
      /\b(INSERT(?:\s+OR\s+IGNORE)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z_${}]+)/g,
    ))
      assert.match(
        table,
        // plans_charges_next is the copy the migration renames to
        // plans_charges when it widens that table.
        /^(plans_(usage|state|events|charges|charges_next)|\$\{table\})$/,
        file + ": " + verb + " " + table,
      );
  }
  // expire() fills ${table} from this fixed list.
  assert.deepEqual(
    [...read("features/plans/meter.js").matchAll(/\["(plans_[a-z]+)", "/g)].map(
      (match) => match[1],
    ),
    ["plans_usage", "plans_charges", "plans_events"],
  );
  // Outside the feature, the gate is known to server.js (the storefront
  // routes), the registry (the admin tier gate, and ctx.withinPlan which it
  // hands to features) and the places where another channel accepts a NEW
  // alert signup or offers the buyer an online preorder link.
  // The mailer, the alert sender, campaigns, deposits, fulfillment and
  // cancellation never ask it, so nothing that already exists can be held
  // back by a limit.
  const users = sources("")
    .filter((file) => /\b(planGate|withinPlan)\b/.test(read(file)))
    .filter((file) => !file.startsWith("features/plans/"));
  assert.deepEqual(users.sort(), [
    "features/alert-triggers/index.js",
    "features/channels/pos.js",
    "features/flow/index.js",
    // The storefront state mirrored into metafields: at a limit no new
    // preorder or signup is offered there either, as on /proxy/status.
    "features/metafields/index.js",
    "features/public-api/index.js",
    "features/public-api/state.js",
    "features/signup/index.js",
    "features/sms/index.js",
    "registry.js",
    "server.js",
  ]);
  // Only POS checks both quotas via the direct withinPlan(shop,kind)
  // callback. The order gate belongs to the active-offer predicate,
  // before a new handoff. Existing orders are never gated.
  for (const file of users.filter((file) => file.startsWith("features/"))) {
    const text = read(file);
    const calls = [
      ...text.matchAll(/\bwithinPlan\(\s*[A-Za-z.]+,\s*"([a-z]+)"\s*\)/g),
    ];
    if (file === "features/channels/pos.js") {
      assert.deepEqual(calls.map(([, kind]) => kind).sort(), [
        "alerts",
        "orders",
      ]);
      const active = text.slice(
        text.indexOf("function activeOffer("),
        text.indexOf("function fresh("),
      );
      assert.match(active, /ctx\.withinPlan\(shop, "orders"\)/);
    } else {
      for (const [call, kind] of calls)
        assert.equal(kind, "alerts", file + ": " + call);
    }
  }
});
