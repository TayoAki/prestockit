// plans -> every feature: one central tier map, enforced where a merchant
// switches a capability on, never on something that is already running.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadFeatures } from "../../registry.js";
import { FEATURE_TIERS, requiredTier, tierGate } from "../plans/gates.js";
import { CAPABILITIES, TIER_ORDER, capabilityTier } from "../plans/tiers.js";
import * as meter from "../plans/meter.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

const day = 86400000;
const billing = {
  PARTNER_ID: "123",
  PARTNER_TOKEN: "partner-token",
  APP_ID: "456",
  APP_HANDLE: "prestockit",
  BETA_PLAN: "free",
};
// The Partner API answer for a shop on one plan. null: no subscription.
const subscription = (handle, amount) => ({
  data: {
    activeSubscription: handle && {
      shop: { id: "gid://shopify/Shop/1", myshopifyDomain: shop },
      billingPeriod: "EVERY_30_DAYS",
      cancelAtEndOfCycle: false,
      trialEndsAt: null,
      pendingUpdate: null,
      currentBillingCycle: {
        startTime: new Date(Date.now() - 5 * day).toISOString(),
        endTime: new Date(Date.now() + 25 * day).toISOString(),
      },
      items: [
        {
          handle,
          price: {
            __typename: "FlatRatePrice",
            active: true,
            currency: "USD",
            amount,
          },
          discount: null,
          usage: null,
        },
      ],
    },
  },
});
const plans = {
  free: ["free", "0"],
  lite: ["lite", "10"],
  pro: ["pro", "29"],
};
function setup(t, names, { tier = "free", env = {}, orders = [] } = {}) {
  const world = { tier, down: false, checks: 0 };
  const f = wired(t, names, orders, {
    env: { ...billing, ...env },
    http: {
      "partners.shopify.com": async () => {
        world.checks++;
        if (world.down) return new Response("", { status: 503 });
        return Response.json(subscription(...plans[world.tier]));
      },
      "api.shopify.com": async () => new Response("", { status: 503 }),
    },
  });
  return { ...f, world };
}
const signupSave = (overrides = {}) => ({
  action: "signupSave",
  confirm: "off",
  consent: false,
  askName: false,
  rejoin: false,
  saveCustomers: false,
  ...overrides,
});
const senderSave = (domain) => ({
  action: "senderSave",
  domain,
  local: domain ? "hello" : "",
  name: "Demo Store",
  replyTo: "",
});

test("every feature has a declared tier, and every gate names a real action and capability", async () => {
  const loaded = await loadFeatures(new URL("..", import.meta.url));
  assert.deepEqual(
    Object.keys(FEATURE_TIERS).sort(),
    loaded.map(({ name }) => name).sort(),
  );
  const matrix = readFileSync(
    new URL("../../docs/parity-matrix.md", import.meta.url),
    "utf8",
  );
  // "| 57 | Capture marketing consent | Lite | ..." -> 57: "lite"
  const rows = new Map(
    [...matrix.matchAll(/^\| (\d+) \| [^|]+ \| ([A-Za-z/]+) \|/gm)].map(
      ([, row, tier]) => [Number(row), tier.split("/")[0].toLowerCase()],
    ),
  );
  assert.equal(rows.size, 106);
  for (const { name, feature } of loaded) {
    const entry = FEATURE_TIERS[name];
    assert.ok(TIER_ORDER.includes(entry.tier), name);
    for (const row of entry.rows)
      assert.ok(rows.has(row), name + " row " + row);
    // A feature is "free" exactly when some row it delivers is Free in the
    // matrix (or it delivers no matrix row at all).
    const lowest = entry.rows.length
      ? TIER_ORDER[
          Math.min(
            ...entry.rows.map((row) => TIER_ORDER.indexOf(rows.get(row))),
          )
        ]
      : "free";
    // Three deliberate differences, explained in gates.js: the order
    // confirmation carries the cancellation link every plan needs, the
    // fulfillment actions of row 34 are the Lite actions of rows 21 and 22,
    // and a reply-to address is free although a sender domain is Lite.
    if (!["order-mail", "fulfillment", "sender"].includes(name))
      assert.equal(entry.tier, lowest, name);
    for (const [action, gate] of Object.entries(entry.gates)) {
      assert.ok(feature.actions?.[action], name + " has no action " + action);
      if (typeof gate === "string") capabilityTier(gate);
    }
  }
  // Every paid capability is listed for the merchant in three languages.
  for (const { key, tier, en, fr, es } of CAPABILITIES)
    assert.ok(key && TIER_ORDER.includes(tier) && en && fr && es, key);
});

test("the gate depends on what the request switches on", () => {
  const needs = (feature, body) => requiredTier(feature, body)?.tier ?? "free";
  // Free rows stay free.
  assert.equal(needs("signup", signupSave({ confirm: "all" })), "free");
  assert.equal(needs("sender", senderSave("")), "free");
  assert.equal(
    needs("alert-triggers", {
      action: "alertTriggersSave",
      followupMax: 3,
      locations: null,
      groupSize: 0,
      anyOption: false,
    }),
    "free",
  );
  assert.equal(
    needs("catalog-rules", { action: "catalogRulesStart", kind: "vendor" }),
    "free",
  );
  assert.equal(
    needs("flow", { action: "flowSave", delivery: "email" }),
    "free",
  );
  assert.equal(
    needs("deposits", {
      action: "depositsApply",
      terms: { deposit: { type: "full" }, discount: { type: "percentage" } },
    }),
    "free",
  );
  assert.equal(needs("quantity-caps", { action: "quantityCapsSave" }), "free");
  // Lite rows.
  for (const option of ["consent", "askName", "rejoin", "saveCustomers"])
    assert.equal(needs("signup", signupSave({ [option]: true })), "lite");
  assert.equal(needs("sender", senderSave("mail.example.test")), "lite");
  assert.equal(
    needs("alert-triggers", {
      action: "alertTriggersSave",
      locations: ["1"],
      groupSize: 0,
      anyOption: false,
    }),
    "lite",
  );
  assert.equal(
    needs("catalog-rules", { action: "catalogRulesStart", kind: "collection" }),
    "lite",
  );
  assert.equal(needs("flow", { action: "flowSave", delivery: "flow" }), "lite");
  assert.equal(
    needs("deposits", {
      action: "depositsApply",
      terms: { deposit: { type: "percentage", value: 20 } },
    }),
    "lite",
  );
  assert.equal(needs("deposits", { action: "depositsBalanceDate" }), "lite");
  assert.equal(needs("klaviyo", { action: "klaviyoConnect" }), "lite");
  assert.equal(needs("sms", { action: "smsSave", enabled: true }), "lite");
  assert.equal(needs("fulfillment", { action: "fulfillmentStart" }), "lite");
  assert.equal(needs("assist", { action: "assistDraft" }), "lite");
  assert.equal(needs("i18n", { action: "i18nAdaptSync" }), "lite");
  // Pro rows.
  assert.equal(
    needs("alert-triggers", {
      action: "alertTriggersSave",
      locations: null,
      groupSize: 10,
      anyOption: false,
    }),
    "pro",
  );
  assert.equal(
    needs("alert-triggers", { action: "alertTriggersLaunch", enabled: true }),
    "pro",
  );
  assert.equal(
    needs("klaviyo", { action: "klaviyoSave", delivery: "klaviyo" }),
    "pro",
  );
  assert.equal(
    needs("sms", { action: "smsSave", enabled: true, linkMode: "custom" }),
    "pro",
  );
  assert.equal(
    needs("html-templates", { action: "htmlTemplatesPublish" }),
    "pro",
  );
  // Switching off, reading, disconnecting and collecting are never gated.
  for (const [feature, body] of [
    ["sms", { action: "smsSave", enabled: false, linkMode: "custom" }],
    ["alert-triggers", { action: "alertTriggersLaunch", enabled: false }],
    ["klaviyo", { action: "klaviyoDisconnect" }],
    ["klaviyo", { action: "klaviyoRetry" }],
    ["html-templates", { action: "htmlTemplatesUnpublish" }],
    ["deposits", { action: "depositsCollect" }],
    ["deposits", { action: "depositsOrder" }],
    ["fulfillment", { action: "fulfillmentRun" }],
    ["flow", { action: "flowDecide", choice: "email" }],
    ["unknown-feature", { action: "anything" }],
  ])
    assert.equal(needs(feature, body), "free", feature + " " + body.action);
});

test("on Free a Lite capability cannot be switched on, a Free one can, and the answer says which plan", async (t) => {
  const f = setup(t, ["plans", "signup", "sender"], {
    env: { RESEND_DOMAINS_KEY: "re_domains" },
  });
  // Row 54, two-step confirmation: Free.
  await f.admin(signupSave({ confirm: "all" })).expect(200);
  // Rows 57 and 60: Lite.
  const refused = await f.admin(signupSave({ consent: true })).expect(409);
  assert.deepEqual(refused.body, {
    error: "plan_required",
    capability: "marketing_consent",
    tier: "lite",
  });
  assert.equal(
    f.d.one("select consent from signup_settings where shop=?", shop).consent,
    0,
  );
  const sender = await f.admin(senderSave("mail.example.test")).expect(409);
  assert.equal(sender.body.capability, "sender_domain");
  // The merchant upgrades in Shopify. Nothing else changes.
  f.world.tier = "lite";
  await f.admin(signupSave({ consent: true, askName: true })).expect(200);
  assert.equal(
    f.d.one("select consent from signup_settings where shop=?", shop).consent,
    1,
  );
});

test("a downgrade never breaks what is running, and switching off is always allowed", async (t) => {
  const f = setup(t, ["plans", "signup", "deposits", "cancellation"], {
    tier: "lite",
    orders: [
      order(
        8100,
        [{ n: 1, title: "Lamp", price: "100.00", quantity: 1, plan: 501 }],
        { paid: "20.00" },
      ),
    ],
  });
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
     values(?,'101','Mug',?,0,'DENY',0,1,0)`,
    shop,
    "https://" + shop + "/products/mug",
  );
  await f
    .admin(
      signupSave({
        consent: true,
        consentText: { en: "Send me offers.", fr: "", es: "" },
      }),
    )
    .expect(200);
  // A deposit order whose balance fell due, sold while on Lite.
  const now = Date.now();
  f.d.run(
    `INSERT INTO deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
     VALUES(?,'501','10','gid://shopify/SellingPlanGroup/54','active',?,?,?,?)`,
    shop,
    JSON.stringify({
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "date", date: "2026-12-20" },
      discount: null,
    }),
    "2027-03-01",
    now,
    now,
  );
  f.d.run(
    `INSERT INTO deposits_orders(shop,order_id,plan,mode,state,currency,total,paid,refunded,owed,agreed,due,next,schedule,created,updated)
     VALUES(?,'8100','501','date','scheduled','EUR','100.00','20.00','0.00','80.00',?,?,0,'gid://shopify/PaymentSchedule/1',?,?)`,
    shop,
    now - day,
    now - day,
    now,
    now,
  );
  f.fake.store.get("8100").deposit = {
    schedule: "gid://shopify/PaymentSchedule/1",
    mandate: "gid://shopify/PaymentMandate/7",
  };

  f.world.tier = "free";
  // The storefront still records consent under the saved setting.
  await f
    .proxy("f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      consent: true,
    })
    .expect(202);
  assert.ok(f.d.one("select consent from signup_profiles").consent);
  // The balance the buyer owes is still collected by the worker.
  await f.work();
  assert.equal(f.count("DepositsCollect"), 1);
  // New deposit terms and a new balance date need Lite again.
  await f
    .admin({
      action: "depositsApply",
      id: "10",
      plan: "501",
      terms: { deposit: { type: "percentage", value: 20 } },
    })
    .expect(409);
  await f
    .admin({ action: "depositsBalanceDate", id: "10", plan: "501" })
    .expect(409);
  // The merchant can still switch the Lite option off.
  await f.admin(signupSave({ consent: false })).expect(200);
  // And a buyer's cancellation is never a plan question.
  assert.equal(requiredTier("cancellation", { action: "anything" }), null);
});

test("an unverified plan cannot switch a paid capability on", async (t) => {
  const f = setup(t, ["plans", "signup"], { tier: "lite" });
  f.world.down = true;
  await f.admin(signupSave({ consent: true })).expect(409);
  await f.admin(signupSave({ confirm: "eu" })).expect(200);
  // No plan check is made for an ungated action.
  const before = f.world.checks;
  await f.admin(signupSave({ confirm: "all" })).expect(200);
  assert.equal(f.world.checks, before);
});

test("with FEATURE_PLANS off, or without the plans feature, nothing is gated", async (t) => {
  const off = setup(t, ["plans", "signup"], { env: { FEATURE_PLANS: "0" } });
  off.world.down = true;
  await off.admin(signupSave({ consent: true, rejoin: true })).expect(200);
  const absent = setup(t, ["signup"], { env: { FEATURE_PLANS: "1" } });
  absent.world.down = true;
  await absent.admin(signupSave({ consent: true })).expect(200);
  // tierGate itself is only ever called with the flag on (server.js).
  assert.equal(
    await tierGate("signup", signupSave(), { entitlement: async () => null }),
    null,
  );
});

test("a text message is metered as one alert per segment and starts Flow's Restock alert sent, once", async (t) => {
  const f = setup(t, ["plans", "sms", "flow"], {
    tier: "lite",
    env: {
      TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
      TWILIO_AUTH_TOKEN: "t".repeat(32),
      TWILIO_MESSAGING_SERVICE_SID: "MG" + "0".repeat(32),
    },
  });
  const now = Date.now();
  f.d.run("INSERT INTO sms_settings(shop,updated) VALUES(?,?)", shop, now);
  const text = (mid, kind, segments, counted) =>
    f.d.run(
      `INSERT INTO sms_messages(mid,shop,kind,ref,tag,payload,country,segments,cost_micros,period,charged,state,started,created,updated,counted)
       VALUES(?,?,?,?,?,?,'US',?,?,'2026-12',1,'sent',?,?,?,?)`,
      mid,
      shop,
      kind,
      kind === "restock" ? "101" : "order-1",
      "tag-" + mid,
      "sealed",
      segments,
      segments * 8000,
      now,
      now,
      now,
      counted,
    );
  text("m1", "restock", 3, 1);
  // The carrier's count never arrived: the estimate stands.
  text("m2", "restock", 1, 2);
  // An order confirmation is not an alert.
  text("m3", "confirm", 2, 1);
  // Still waiting for the carrier's segment count: not metered yet.
  text("m4", "restock", 2, 0);
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
     values(?,'101','Mug',?,5,'DENY',0,1,0,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/mug",
  );
  f.d.run(
    "INSERT INTO flow_triggers(shop,topic,enabled,stamped) VALUES(?,'restock_alert_sent',1,?)",
    shop,
    now,
  );
  const flowEvents = () =>
    f.d.one(
      "SELECT count(*) n FROM flow_outbox WHERE shop=? AND topic='restock_alert_sent'",
      shop,
    ).n;
  await f.work();
  assert.equal(flowEvents(), 2);
  const snapshot = meter.state(f.d, shop).snapshot;
  const used = () =>
    meter.used(f.d, shop, "alerts", meter.periodOf(snapshot, Date.now()));
  assert.equal(used(), 4);
  assert.deepEqual(
    f.d
      .all("SELECT key FROM plans_usage WHERE shop=? ORDER BY key", shop)
      .map(({ key }) => key),
    ["sms:m1:1", "sms:m1:2", "sms:m1:3", "sms:m2:1"],
  );
  await f.work();
  assert.equal(used(), 4);
  // The count for m4 arrives.
  f.d.run("UPDATE sms_messages SET counted=1 WHERE mid='m4'");
  await f.work();
  await f.work();
  assert.equal(used(), 6);
  assert.equal(flowEvents(), 3);
});
