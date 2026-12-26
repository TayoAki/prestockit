// The plan limit pause for NEW alert signups and NEW preorder offers
// (features/plans) holds on every feature route that accepts a signup or
// reports an offer, not only on the three built-in storefront routes.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { createKey } from "../public-api/keys.js";
import { consentVersion } from "../sms/messages.js";
import * as meter from "../plans/meter.js";
import { buyer, shop, wired } from "./fixture.mjs";

const names = [
  "plans",
  "signup",
  "sms",
  "public-api",
  "channels",
  "alert-triggers",
  "flow",
];
function setup(t, features = names, env = {}) {
  const f = wired(t, features, [], {
    env: {
      TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
      TWILIO_AUTH_TOKEN: "t".repeat(32),
      TWILIO_MESSAGING_SERVICE_SID: "MG" + "0".repeat(32),
      ...env,
    },
    http: {
      "partners.shopify.com": async () => new Response("", { status: 503 }),
    },
  });
  const now = Date.now();
  // Variant 101: sold out, waitlist open. Variant 102: a live preorder.
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
     values(?,'101','Mug',?,0,'DENY',0,1,0,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/mug",
  );
  f.d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  f.d.run(
    `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
     values(?,'102',?,0,'CONTINUE',1,1,'gid://shopify/Product/8',1,'123','2099-01-10','g')`,
    shop,
    "https://" + shop + "/products/lamp",
  );
  f.d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'102','product','g')",
    shop,
  );
  f.d.run("insert into protections values(?,'102')", shop);
  f.d.run(
    "insert into alert_triggers_shop(shop,any_option,updated) values(?,1,?)",
    shop,
    now,
  );
  f.d.run(
    "insert into sms_settings(shop,enabled,restock,cap_micros,updated) values(?,1,1,50000000,?)",
    shop,
    now,
  );
  const key = createKey(f.d, shop, "storefront", "write", now).key;
  const jwt = (() => {
    const part = (value) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const body =
      part({ alg: "HS256", typ: "JWT" }) +
      "." +
      part({
        iss: "https://" + shop + "/admin",
        dest: "https://" + shop,
        aud: f.env.SHOPIFY_API_KEY,
        sub: "7",
        exp: Math.ceil(now / 1000) + 60,
        nbf: Math.floor(now / 1000) - 5,
      });
    return (
      body +
      "." +
      createHmac("sha256", f.env.SHOPIFY_API_SECRET)
        .update(body)
        .digest("base64url")
    );
  })();
  const pos = (action, body) =>
    request(f.app)
      .post("/f/channels/pos/" + action)
      .set("Authorization", "Bearer " + jwt)
      .send(body);
  let run = 0;
  const routes = {
    signup: () =>
      f.proxy("f/signup/subscribe", { id: "101", email: buyer, version: 2 }),
    sms: () =>
      f.proxy("f/sms/subscribe", {
        id: "101",
        phone: "+14155550123",
        consent: consentVersion,
      }),
    "public-api": () =>
      request(f.app)
        .post("/f/public-api/v1/restock-signups")
        .set("Authorization", "Bearer " + key)
        .send({ variantId: "101", email: buyer, confirmed: true }),
    pos: () => pos("alert", { variant: "101", email: buyer, consent: true }),
    "alert-triggers": () =>
      f.proxy("f/alert-triggers/join", {
        version: 1,
        kind: "any",
        product: "9",
        email: buyer,
      }),
    flow: async () => {
      const id = "run-" + ++run;
      const raw = JSON.stringify({
        shop_id: 1,
        shopify_domain: shop,
        action_run_id: id,
        action_definition_id: "add-restock-subscriber",
        handle: "add-restock-subscriber",
        properties: { variant: "101", email: buyer },
      });
      const res = await request(f.app)
        .post("/f/flow/action")
        .set("Content-Type", "application/json")
        .set(
          "x-shopify-hmac-sha256",
          createHmac("sha256", f.env.SHOPIFY_API_SECRET)
            .update(raw)
            .digest("base64"),
        )
        .send(raw);
      const row = f.d.one(
        "select state,outcome from flow_runs where shop=? and run_id=?",
        shop,
        id,
      );
      return { status: res.status, body: { ...row } };
    },
  };
  const atLimit = (paused = true, depleted = ["alerts", "orders"]) => {
    meter.ensure(f.d, shop);
    f.d.run(
      "update plans_state set snapshot=?,checked=? where shop=?",
      JSON.stringify({
        tier: "free",
        limits: { orders: 1, alerts: 1 },
        price: 0,
        cycle: null,
      }),
      Date.now(),
      shop,
    );
    for (const kind of depleted)
      meter.recordUsage(f.d, shop, kind, "unit-" + kind, now, now);
    for (const kind of ["alerts", "orders"])
      assert.equal(
        meter.planGate(f.d, f.env, shop, kind).allowed,
        !paused || !depleted.includes(kind),
      );
  };
  const api = (path) =>
    request(f.app)
      .get("/f/public-api/v1/" + path)
      .set("Authorization", "Bearer " + key);
  return { ...f, routes, atLimit, api, pos };
}
const accepted = {
  signup: [202, undefined],
  // Past the gate: only the next check (test numbers) answers.
  sms: [403, { error: "test_only" }],
  "public-api": [202, undefined],
  // A POS request has no trusted buyer country. An enabled signup policy
  // returns the same confirmation instruction as the storefront.
  pos: [202, { accepted: true, confirm: true }],
  "alert-triggers": [200, undefined],
  flow: [200, { state: "done", outcome: null }],
};
const refused = {
  signup: [409, {}],
  sms: [409, { error: "not_waiting" }],
  "public-api": [409, { error: "alert_unavailable" }],
  pos: [409, { error: "unavailable" }],
  "alert-triggers": [409, { error: "unavailable" }],
  flow: [422, { state: "refused", outcome: "not_accepted" }],
};
const answers = async (f, expected) => {
  for (const [name, call] of Object.entries(f.routes)) {
    const { status, body } = await call();
    assert.equal(status, expected[name][0], name);
    if (expected[name][1]) assert.deepEqual(body, expected[name][1], name);
  }
};
const stored = (f) =>
  [
    "alerts",
    "signup_pending",
    "sms_subs",
    "alert_triggers_waitlist",
    "channels_handoffs",
  ]
    .filter((table) =>
      f.d.one("select 1 from sqlite_master where name=?", table),
    )
    .map((table) => f.d.one("select count(*) n from " + table).n);

test("at the alert limit every feature signup route refuses, and nothing is stored", async (t) => {
  const f = setup(t);
  f.atLimit();
  const before = stored(f);
  await answers(f, refused);
  assert.deepEqual(stored(f), before);
  assert.equal(f.mail.length, 0);
});

test("below the limit the same requests are accepted (the control)", async (t) => {
  await answers(setup(t), accepted);
});

test("with FEATURE_PLANS off, or without the plans feature, nothing is paused", async (t) => {
  // The same used-up snapshot, flag off.
  const off = setup(t, names, { FEATURE_PLANS: "0" });
  off.atLimit(false);
  await answers(off, accepted);
  assert.equal(
    (await off.api("variants?ids=102").expect(200)).body.variants[0].mode,
    "preorder",
  );
  // A build that does not contain the plans feature at all.
  const without = setup(
    t,
    names.filter((name) => name !== "plans"),
  );
  await answers(without, accepted);
});

test("at the order limit the public API reports no live offer and a closed waitlist", async (t) => {
  const f = setup(t);
  const read = async () => ({
    variants: (await f.api("variants?ids=101,102").expect(200)).body.variants,
    product: (await f.api("products/8").expect(200)).body.product,
    offers: (await f.api("offers").expect(200)).body.offers,
  });
  const open = await read();
  assert.equal(open.variants[0].waitlist.enabled, true);
  assert.equal(open.variants[1].mode, "preorder");
  assert.equal(open.product.preorderActive, true);
  assert.deepEqual(
    open.offers.map((offer) => offer.id),
    ["102"],
  );
  f.atLimit();
  const paused = await read();
  assert.equal(paused.variants[0].waitlist.enabled, false);
  assert.equal(paused.variants[0].waitlist.open, false);
  assert.equal(paused.variants[1].offer, null);
  assert.notEqual(paused.variants[1].mode, "preorder");
  assert.equal(paused.product.preorderActive, false);
  assert.deepEqual(paused.offers, []);
});

test("POS order and alert limits are independent and a replay never resends a handoff", async (t) => {
  const f = setup(t);
  const status = async (variant) =>
    (await f.pos("offer", { variant }).expect(200)).body;
  const requestLink = {
    variant: "102",
    email: buyer,
    consent: true,
    key: randomUUID(),
  };
  f.atLimit(true, ["alerts"]);
  assert.equal((await status("101")).state, "none");
  await f.routes.pos().expect(409, { error: "unavailable" });
  assert.equal((await status("102")).state, "preorder");
  await f.pos("handoff", requestLink).expect(200, { state: "sent" });
  assert.equal(f.mail.length, 1);
  f.atLimit(true, ["alerts", "orders"]);
  const closed = await status("102");
  assert.equal(closed.state, "none");
  assert.equal(closed.eta, null);
  assert.equal(closed.url, null);
  await f
    .pos("handoff", { ...requestLink, key: randomUUID() })
    .expect(409, { error: "unavailable" });
  await f.pos("handoff", requestLink).expect(200, { state: "sent" });
  assert.equal(f.mail.length, 1);
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 1);
});

test("the POS order limit leaves ineligible preorder links hidden but ordinary signups open", async (t) => {
  const f = setup(t);
  f.atLimit(true, ["orders"]);
  assert.equal(
    (await f.pos("offer", { variant: "101" }).expect(200)).body.state,
    "waitlist",
  );
  await f.routes.pos().expect(202, { accepted: true, confirm: true });
  assert.equal(f.d.one("select count(*) n from signup_pending").n, 1);
  await f
    .pos("handoff", {
      variant: "102",
      email: buyer,
      consent: true,
      key: randomUUID(),
    })
    .expect(409, { error: "unavailable" });
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 0);
  assert.equal(f.mail.length, 0);
});
