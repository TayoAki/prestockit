import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { notifications } from "../../alerts.js";
import { vault } from "../../db.js";
import flow, { emit, signedBy } from "./index.js";
import { messages } from "./definitions.js";

const shop = "demo.myshopify.com";
const secret = "fixture-secret";
const buyer = "buyer@example.test";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "flow",
);
const group = "gid://shopify/SellingPlanGroup/9";
const variantGid = "gid://shopify/ProductVariant/42";

// Nothing here reaches the network: fetch is replaced before the app is
// built, and every Shopify and Resend request is answered by this fixture.
function fixture(t, { flag = "1", mail = false, role = "owner" } = {}) {
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: secret,
    FEATURE_FLOW: flag,
    ...(mail
      ? {
          RESEND_API_KEY: "re_test",
          MAIL_FROM: "a@test.invalid",
          QA_INBOX: buyer,
        }
      : {}),
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token !== "t") throw Error("bad");
        return {
          sub: "1",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope:
              role === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async () => false },
  };
  // Shopify answers, by operation name. A test replaces one to fail it.
  const calls = [];
  const mails = [];
  const shopify = {
    Hooks: () => ({
      webhookSubscriptions: {
        nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
      },
    }),
    Access: () => ({ currentAppInstallation: { accessScopes: [] } }),
    Catalog: () => ({
      shop: { currencyCode: "USD" },
      productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
    }),
    FlowTrigger: () => ({ flowTriggerReceive: { userErrors: [] } }),
    ConfirmAvailability: ({ ids }) => ({
      nodes: ids.map((id) => ({
        id,
        sellableOnlineQuantity: 5,
        inventoryItem: { tracked: true },
        product: {
          status: "ACTIVE",
          requiresSellingPlan: false,
          onlineStoreUrl: "https://demo.test/p",
          publishedAt: "2026-01-01T00:00:00Z",
        },
      })),
    }),
    PlanContents: () => ({ sellingPlanGroup: planGroup() }),
    CheckGroup: () => ({ sellingPlanGroup: planGroup() }),
    Remove: () => ({
      sellingPlanGroupDelete: {
        deletedSellingPlanGroupId: group,
        userErrors: [],
      },
    }),
  };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, options) => {
    const { hostname } = new URL(url);
    if (hostname === "api.resend.com") {
      mails.push(JSON.parse(options.body));
      return Response.json({ id: "mail-" + mails.length });
    }
    assert.equal(hostname, shop);
    const { query, variables } = JSON.parse(options.body);
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)[1];
    calls.push({ name, variables });
    if (!shopify[name]) {
      process.stderr.write("UNEXPECTED " + name + "\n");
      throw Error("Unexpected Shopify request " + name);
    }
    const data = await shopify[name](variables);
    return data instanceof Response ? data : Response.json({ data });
  };
  const { app, d, work } = build(env, () => api, { features });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  d.run(
    `insert into items(shop,id,title,url,stock,policy,product_gid,variant_count)
     values(?,?,?,?,0,'DENY','gid://shopify/Product/7',1)`,
    shop,
    "42",
    "Blue mug",
    "https://demo.test/p",
  );
  const ctx = { d, v, env };
  const sign = (body, key = secret) =>
    createHmac("sha256", key).update(body).digest("base64");
  // Flow and the lifecycle callback sign the exact body with the secret.
  const post = (path, body, { signature } = {}) => {
    const raw = JSON.stringify(body);
    return request(app)
      .post("/f/flow/" + path)
      .set("Content-Type", "application/json")
      .set("x-shopify-hmac-sha256", signature ?? sign(raw))
      .send(raw);
  };
  const listen = (name, on = true, at = new Date().toISOString()) =>
    post("lifecycle", {
      flow_trigger_definition_id: name,
      has_enabled_flow: on,
      shop_id: 1,
      shopify_domain: shop,
      timestamp: at,
    });
  let run = 0;
  const act = (handle, properties, id = "run-" + ++run) =>
    post("action", {
      shop_id: 1,
      shopify_domain: shop,
      action_run_id: id,
      action_definition_id: handle,
      handle,
      properties,
    });
  const admin = (body, token = "t") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-1")
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "no")
      .send(payload);
  // A signup made through the built-in rules, dated before the next pass.
  const signup = async (email = buyer) => {
    await new Promise((done) => setTimeout(done, 3));
    const result = notifications(d, v, env).subscribe(shop, "42", email);
    assert.equal(result.changes, 1);
    await new Promise((done) => setTimeout(done, 3));
  };
  const restock = () => d.run("update items set stock=5 where shop=?", shop);
  const outbox = () =>
    d.all(
      "select id,topic,state,reason,attempts,payload from flow_outbox order by id",
    );
  const sent = () =>
    calls.filter((c) => c.name === "FlowTrigger").map((c) => c.variables);
  return {
    app,
    d,
    v,
    env,
    ctx,
    work,
    calls,
    mails,
    shopify,
    sign,
    post,
    listen,
    act,
    admin,
    hook,
    signup,
    restock,
    outbox,
    sent,
  };
}
function planGroup() {
  return {
    id: group,
    products: { nodes: [] },
    productVariants: { nodes: [{ id: variantGid }] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/5",
          category: "PRE_ORDER",
          deliveryPolicy: { fulfillmentExactTime: "2027-03-01T12:00:00Z" },
        },
      ],
    },
  };
}
const offer = (d) =>
  d.run(
    "update items set plan='5',groupid=?,eta='2027-03-01',has_group=1 where shop=?",
    group,
    shop,
  );
const capPayload = {
  productId: "7",
  variantId: "42",
  variantTitle: "Blue mug",
  cap: 10,
  units: 10,
};

test("emit records one sealed event per key and only for a trigger in use", async (t) => {
  const f = fixture(t);
  assert.equal(emit(f.ctx, shop, "preorder_cap_reached", capPayload), "unused");
  await f.listen("Preorder cap reached").expect(204);
  assert.equal(emit(f.ctx, shop, "preorder_cap_reached", capPayload), "queued");
  // The same payload, or the same key, is the same event.
  assert.equal(
    emit(f.ctx, shop, "preorder_cap_reached", capPayload),
    "duplicate",
  );
  const keyed = { key: "offer-1" };
  assert.equal(
    emit(f.ctx, shop, "preorder_cap_reached", capPayload, keyed),
    "queued",
  );
  assert.equal(
    emit(
      f.ctx,
      shop,
      "preorder_cap_reached",
      { ...capPayload, units: 11 },
      keyed,
    ),
    "duplicate",
  );
  for (const [topic, payload, options] of [
    ["nope", capPayload],
    ["__proto__", capPayload],
    ["preorder_cap_reached", { ...capPayload, extra: 1 }],
    ["preorder_cap_reached", { ...capPayload, productId: "7x" }],
    ["preorder_cap_reached", capPayload, { key: "has space" }],
  ])
    assert.equal(emit(f.ctx, shop, topic, payload, options), "invalid");
  assert.equal(
    emit(f.ctx, "evil.example", "preorder_cap_reached", capPayload),
    "invalid",
  );
  // It never throws into the calling feature.
  assert.equal(emit(null, shop, "preorder_cap_reached", capPayload), "off");
  assert.equal(
    emit(
      { env: f.env, d: null, v: f.v },
      shop,
      "preorder_cap_reached",
      capPayload,
    ),
    "error",
  );
  // An unknown store stores nothing.
  await f.listen("Preorder cap reached").expect(204);
  assert.equal(
    emit(f.ctx, "other.myshopify.com", "preorder_cap_reached", capPayload),
    "unused",
  );
  const rows = f.outbox();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.state, "queued");
    assert.ok(!row.payload.includes("Blue mug"));
    assert.deepEqual(f.v.open(shop, row.payload), capPayload);
  }
});

test("the lifecycle callback is signed, ordered by timestamp and bound to an installed store", async (t) => {
  const f = fixture(t);
  const body = {
    flow_trigger_definition_id: "Preorder placed",
    has_enabled_flow: true,
    shop_id: 1,
    shopify_domain: shop,
    timestamp: "2026-12-01T10:00:00.000Z",
  };
  const state = () =>
    f.d.one("select enabled from flow_triggers where topic='preorder_placed'")
      ?.enabled;
  await f.post("lifecycle", body, { signature: "AAAA" }).expect(401);
  await f
    .post("lifecycle", body, {
      signature: f.sign(JSON.stringify(body), "other-secret"),
    })
    .expect(401);
  // A valid signature over a different body does not carry over.
  await f
    .post("lifecycle", body, {
      signature: f.sign(JSON.stringify({ ...body, has_enabled_flow: false })),
    })
    .expect(401);
  await request(f.app).post("/f/flow/lifecycle").send(body).expect(401);
  assert.equal(state(), undefined);
  await f.post("lifecycle", body).expect(204);
  assert.equal(state(), 1);
  // An older "disabled" that arrives late is ignored. A newer one counts.
  await f
    .post("lifecycle", {
      ...body,
      has_enabled_flow: false,
      timestamp: "2026-12-01T09:00:00.000Z",
    })
    .expect(204);
  assert.equal(state(), 1);
  await f
    .post("lifecycle", {
      ...body,
      has_enabled_flow: false,
      timestamp: "2026-12-01T11:00:00.000Z",
    })
    .expect(204);
  assert.equal(state(), 0);
  // Signed, but not a store that has this app.
  await f
    .post("lifecycle", { ...body, shopify_domain: "gone.myshopify.com" })
    .expect(403);
  await f
    .post("lifecycle", { ...body, flow_trigger_definition_id: "Unknown" })
    .expect(204);
  await f.post("lifecycle", { ...body, timestamp: "yesterday" }).expect(422);
  assert.equal(f.d.all("select * from flow_triggers").length, 1);
});

// Shopify signs the bytes it sends. server.js keeps them as req.rawBody for
// JSON bodies, so a genuine request need not be byte-identical to
// JSON.stringify(body).
test("a genuine request is accepted whatever its JSON spelling", async (t) => {
  const f = fixture(t);
  const send = (path, raw) =>
    request(f.app)
      .post("/f/flow/" + path)
      .set("Content-Type", "application/json")
      .set("x-shopify-hmac-sha256", f.sign(raw))
      .send(raw);
  // Whitespace, and an escaped character in a value.
  await send(
    "lifecycle",
    `{ "flow_trigger_definition_id": "Preorder placed", "has_enabled_flow": true, "shopify_domain": "${shop}", "timestamp": "2026-12-01T10:00:00.000Z" }`,
  ).expect(204);
  await send(
    "action",
    `{"shopify_domain":"${shop}","action_run_id":"r1","handle":"add-restock-subscriber","properties":{"variant":"42","email":"buyer\\u0040example.test"}}`,
  ).expect(200);
});

test("signature checks use the raw bytes when the server keeps them", () => {
  const raw = '{ "shopify_domain" : "demo.myshopify.com" }';
  const header = createHmac("sha256", secret).update(raw).digest("base64");
  const req = (extra) => ({
    get: () => header,
    body: JSON.parse(raw),
    ...extra,
  });
  assert.equal(signedBy(secret, req({ rawBody: Buffer.from(raw) })), true);
  assert.equal(signedBy(secret, req({ rawBody: raw })), true);
  // Without the raw bytes only a canonical body can be confirmed.
  assert.equal(signedBy(secret, req({})), false);
  assert.equal(signedBy(secret, req({ rawBody: " " + raw })), false);
  assert.equal(signedBy("", req({ rawBody: raw })), false);
  assert.equal(signedBy(undefined, req({ rawBody: raw })), false);
  assert.equal(signedBy(secret, { get: () => header, body: [] }), false);
  assert.equal(signedBy(secret, { get: () => undefined, body: {} }), false);
});

test("the worker sends a queued event once and drops its payload", async (t) => {
  const f = fixture(t);
  await f.listen("Preorder cap reached");
  emit(f.ctx, shop, "preorder_cap_reached", capPayload);
  await f.work();
  assert.deepEqual(f.sent(), [
    {
      handle: "preorder-cap-reached",
      payload: {
        product_id: 7,
        "Variant ID": "42",
        "Variant title": "Blue mug",
        "Preorder cap": 10,
        "Units preordered": 10,
      },
    },
  ]);
  const [row] = f.outbox();
  assert.deepEqual([row.state, row.attempts, row.payload], ["sent", 1, ""]);
  await f.work();
  await f.work();
  assert.equal(f.sent().length, 1);
  // The key outlives the send, so a late duplicate is still recognised.
  assert.equal(
    emit(f.ctx, shop, "preorder_cap_reached", capPayload),
    "duplicate",
  );
});

test("a refused event is not repeated, and an unanswered one is never resent by the worker", async (t) => {
  const f = fixture(t);
  await f.listen("Preorder cap reached");
  f.shopify.FlowTrigger = () => ({
    flowTriggerReceive: { userErrors: [{ field: ["payload"], message: "no" }] },
  });
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "a" });
  await f.work();
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason]),
    [["failed", "refused"]],
  );
  // No answer: a timeout, a dropped connection or a server error.
  for (const [key, answer] of [
    ["b", () => Promise.reject(new TypeError("fetch failed"))],
    ["c", () => new Response("", { status: 503 })],
    ["d", () => Response.json({ errors: [{ message: "Internal" }] })],
  ]) {
    f.shopify.FlowTrigger = answer;
    emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key });
    await f.work().catch(() => {});
  }
  assert.deepEqual(
    f.outbox().map((r) => r.state),
    ["failed", "uncertain", "uncertain", "uncertain"],
  );
  f.shopify.FlowTrigger = () => ({ flowTriggerReceive: { userErrors: [] } });
  const before = f.sent().length;
  assert.equal(before, 4);
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(f.sent().length, before);

  // Only a person may repeat it, from the dashboard.
  const view = (await f.admin({ action: "load" }).expect(200)).body.features
    .flow;
  assert.deepEqual(view.counts, {
    waiting: 0,
    sent: 0,
    failed: 1,
    uncertain: 3,
  });
  assert.equal(view.attention.length, 4);
  assert.ok(
    view.attention.every((e) => e.resendable === 1 && !("payload" in e)),
  );
  const target = view.attention.find((e) => e.state === "uncertain");
  await f
    .admin({ action: "flowResend", id: target.id })
    .expect(200, { ok: true });
  await f.work();
  assert.equal(f.sent().length, before + 1);
  assert.equal(
    f.d.one("select state from flow_outbox where id=?", target.id).state,
    "sent",
  );
  await f
    .admin({ action: "flowResend", id: target.id })
    .expect(200, { ok: false, reason: "not_resendable" });
  await f.admin({ action: "flowResend", id: "1" }).expect(400);
});

test("a throttled or interrupted send is handled without a blind repeat", async (t) => {
  const f = fixture(t);
  await f.listen("Preorder cap reached");
  f.shopify.FlowTrigger = () =>
    Response.json({
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    });
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "a" });
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "b" });
  await f.work();
  // Shopify did not run the first one, and the batch stops there.
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.attempts]),
    [
      ["retry", "throttled", 1],
      ["queued", null, 0],
    ],
  );
  f.shopify.FlowTrigger = () => ({ flowTriggerReceive: { userErrors: [] } });
  await f.work();
  // The backoff is respected: only the second one is due.
  assert.deepEqual(
    f.outbox().map((r) => r.state),
    ["retry", "sent"],
  );
  f.d.run("update flow_outbox set next_at=0");
  await f.work();
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.attempts]),
    [
      ["sent", 2],
      ["sent", 1],
    ],
  );
  // The retry budget ends in a visible failure.
  f.shopify.FlowTrigger = () => new Response("", { status: 429 });
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "c" });
  for (let pass = 0; pass < 8; pass++) {
    await f.work();
    f.d.run("update flow_outbox set next_at=0");
  }
  assert.deepEqual(f.outbox().map((r) => [r.state, r.reason])[2], [
    "failed",
    "attempts",
  ]);
  // A process that died mid-send leaves 'sending'. That is unknown, not new.
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "d" });
  f.d.run(
    "update flow_outbox set state='sending',updated=? where state='queued'",
    Date.now() - 5 * 60000,
  );
  const before = f.sent().length;
  await f.work();
  assert.equal(f.sent().length, before);
  assert.deepEqual(f.outbox().map((r) => [r.state, r.reason])[3], [
    "uncertain",
    "interrupted",
  ]);
  // The workflow was switched off while an event waited.
  emit(f.ctx, shop, "preorder_cap_reached", capPayload, { key: "e" });
  await f.listen("Preorder cap reached", false);
  await f.work();
  assert.deepEqual(f.outbox().map((r) => [r.state, r.reason])[4], [
    "failed",
    "unused",
  ]);
  assert.equal(f.sent().length, before);
});

test("signups and emailed alerts become triggers without buyer details", async (t) => {
  // scanAlerts intentionally excludes the current millisecond. Hold Date
  // still across each write and scan, then cross the boundary explicitly.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t, { mail: true });
  await f.listen("Restock signup created");
  await f.listen("Restock alert sent");
  await f.work();
  t.mock.timers.tick(1);
  const result = notifications(f.d, f.v, f.env).subscribe(shop, "42", buyer);
  assert.equal(result.changes, 1);
  await f.work();
  assert.deepEqual(f.sent(), []);
  t.mock.timers.tick(1);
  await f.work();
  assert.deepEqual(f.sent(), [
    {
      handle: "restock-signup-created",
      payload: {
        product_id: 7,
        "Variant ID": "42",
        "Variant title": "Blue mug",
        "Waiting count": 1,
      },
    },
  ]);
  await f.work();
  assert.equal(f.sent().length, 1);
  // Stock returns. The built-in sender mails on its second look.
  f.restock();
  await f.work();
  await f.work();
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.mails[0].to, [buyer]);
  assert.equal(
    f.d.one("select sent from alerts where shop=?", shop).sent,
    Date.now(),
  );
  await f.work();
  assert.equal(f.sent().length, 1);
  t.mock.timers.tick(1);
  await f.work();
  assert.deepEqual(f.sent()[1], {
    handle: "restock-alert-sent",
    payload: { product_id: 7, "Variant ID": "42", "Variant title": "Blue mug" },
  });
  t.mock.timers.tick(1);
  await f.work();
  assert.equal(f.mails.length, 1);
  assert.equal(f.sent().length, 2);
  assert.ok(!JSON.stringify(f.sent()).includes(buyer));
  assert.ok(f.outbox().every((row) => row.payload === ""));
});

test("history is not replayed when a workflow is enabled later", async (t) => {
  const f = fixture(t);
  await f.work();
  await f.signup();
  await f.work();
  await f.listen("Restock signup created");
  await f.work();
  assert.deepEqual(f.sent(), []);
});

test("Flow delivery hands each alert to the workflow instead of mailing it", async (t) => {
  const f = fixture(t, { mail: true });
  await f.listen("Restock alert ready to deliver");
  await f.listen("Restock alert sent");
  await f
    .admin({ action: "flowSave", delivery: "flow", locale: "en" })
    .expect(200, { ok: true, delivery: "flow", viaFlow: true });
  await f.work();
  await f.signup();
  const code = f.d.one("select code from alerts").code;
  await f.work();
  f.restock();
  for (let pass = 0; pass < 4; pass++) await f.work();
  assert.deepEqual(f.mails, []);
  const delivered = f.sent();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].handle, "restock-alert-delivery");
  assert.deepEqual(delivered[0].payload, {
    product_id: 7,
    "Variant ID": "42",
    "Variant title": "Blue mug",
    "Customer email": buyer,
    "Product URL": "https://demo.test/p?variant=42",
    "Removal URL": delivered[0].payload["Removal URL"],
    Language: "en",
  });
  assert.match(
    delivered[0].payload["Removal URL"],
    new RegExp("^https://test\\.invalid/forget/" + code + "\\.[\\w-]{43}$"),
  );
  // The alert is closed like an accepted email and the address is gone.
  const alert = f.d.one("select sent,email from alerts");
  assert.ok(alert.sent > 0);
  assert.equal(alert.email, "");
  const [row] = f.outbox();
  assert.deepEqual(
    [row.topic, row.state, row.payload],
    ["restock_alert_delivery", "sent", ""],
  );
  assert.equal(f.outbox().length, 1);
  assert.equal(f.d.one("select count(*) n from mail_jobs").n, 0);
});

// Flow delivery is on, one buyer is waiting, the variant is back and
// Shopify answers the hand-over with `answer`.
async function handedOver(t, answer) {
  const f = fixture(t, { mail: true });
  await f.listen("Restock alert ready to deliver");
  await f.listen("Restock alert sent");
  await f.admin({ action: "flowSave", delivery: "flow", locale: "en" });
  await f.work();
  await f.signup();
  await f.work();
  f.shopify.FlowTrigger = answer;
  f.restock();
  for (let pass = 0; pass < 4; pass++) await f.work().catch(() => {});
  const handles = () => f.sent().map((call) => call.handle);
  const alert = () => f.d.one("select sent,email,retry from alerts");
  const view = async () =>
    (await f.admin({ action: "load" }).expect(200)).body.features.flow;
  // Let the built-in sender's own waiting time pass.
  const later = async () => {
    f.d.run("update alerts set retry=?", Date.now() - 1);
    for (let pass = 0; pass < 4; pass++) await f.work();
  };
  return { ...f, handles, alert, view, later };
}
const accepted = () => ({ flowTriggerReceive: { userErrors: [] } });

test("a hand-over Shopify never confirmed keeps the alert open until the merchant decides", async (t) => {
  const day = 86400000;
  const f = await handedOver(t, () => new Response("", { status: 502 }));
  assert.deepEqual(f.handles(), ["restock-alert-delivery"]);
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.payload !== ""]),
    [["uncertain", "no_answer", true]],
  );
  // The alert is still open and still has its address.
  assert.equal(f.alert().sent, null);
  assert.equal(f.v.open(shop, f.alert().email), buyer);
  // Neither the worker nor email acts on it by itself, however long it takes.
  f.shopify.FlowTrigger = accepted;
  await f.later();
  assert.deepEqual([f.handles().length, f.mails], [1, []]);
  // Retention keeps the event and its payload while the alert is open.
  f.d.run("update flow_outbox set created=created-?", 40 * day);
  assert.equal(flow.expire({ d: f.d, shop, now: Date.now() }), false);
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.payload !== ""]),
    [["uncertain", true]],
  );
  let view = await f.view();
  assert.equal(view.undelivered, 1);
  assert.deepEqual(
    view.attention.map((e) => [e.topic, e.state, e.resendable]),
    [["restock_alert_delivery", "uncertain", 1]],
  );
  await f.admin({ action: "flowDecide", choice: "sms" }).expect(400);
  await f
    .admin({ action: "flowDecide", choice: "flow" })
    .expect(200, { ok: true, changed: 1 });
  await f.work();
  assert.deepEqual(f.handles(), [
    "restock-alert-delivery",
    "restock-alert-delivery",
  ]);
  // Confirmed: now the alert is closed and the address is gone.
  assert.ok(f.alert().sent > 0);
  assert.equal(f.alert().email, "");
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.payload]),
    [["sent", ""]],
  );
  view = await f.view();
  assert.deepEqual([view.undelivered, view.attention], [0, []]);
  await f
    .admin({ action: "flowDecide", choice: "flow" })
    .expect(200, { ok: true, changed: 0 });
  // Flow delivered it, so this app's "alert sent" trigger stays quiet.
  await f.later();
  assert.equal(f.handles().length, 2);
  assert.deepEqual(f.mails, []);
  // With the alert closed the usual retention applies again.
  flow.expire({ d: f.d, shop, now: Date.now() });
  assert.equal(f.outbox().length, 0);
});

test("the merchant can send unconfirmed hand-overs by email instead", async (t) => {
  const f = await handedOver(t, () =>
    Promise.reject(new TypeError("fetch failed")),
  );
  f.shopify.FlowTrigger = accepted;
  assert.deepEqual(
    f.outbox().map((r) => r.state),
    ["uncertain"],
  );
  await f
    .admin({ action: "flowDecide", choice: "email" })
    .expect(200, { ok: true, changed: 1 });
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.payload]),
    [["failed", "emailed", ""]],
  );
  // It cannot go to Flow as well.
  const { id } = f.outbox()[0];
  await f
    .admin({ action: "flowResend", id })
    .expect(200, { ok: false, reason: "not_resendable" });
  await f.later();
  assert.equal(f.mails.length, 1);
  assert.ok(f.alert().sent > 0);
  // Emailed by this app: one delivery attempt, then "alert sent".
  await f.work();
  assert.deepEqual(f.handles(), [
    "restock-alert-delivery",
    "restock-alert-sent",
  ]);
  const view = await f.view();
  assert.deepEqual([view.undelivered, view.emailed], [0, 1]);
});

test("a hand-over that provably did not happen goes back to email", async (t) => {
  const f = await handedOver(t, () => ({
    flowTriggerReceive: { userErrors: [{ field: ["payload"], message: "no" }] },
  }));
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.payload]),
    [["failed", "refused", ""]],
  );
  assert.equal(f.alert().sent, null);
  assert.deepEqual(f.mails, []);
  const view = await f.view();
  assert.deepEqual(
    [view.undelivered, view.emailed, view.attention],
    [0, 1, []],
  );
  // Not handed over a second time, and no longer held back from email.
  f.shopify.FlowTrigger = accepted;
  await f.later();
  assert.equal(f.mails.length, 1);
  assert.ok(f.alert().sent > 0);
  assert.equal(
    f.handles().filter((h) => h === "restock-alert-delivery").length,
    1,
  );
});

test("a queued hand-over is dropped when the alert or the workflow is gone", async (t) => {
  const day = 86400000;
  const throttled = () =>
    Response.json({
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    });
  // The workflow is switched off while the event waits for a retry.
  let f = await handedOver(t, throttled);
  assert.deepEqual(
    f.outbox().map((r) => r.state),
    ["retry"],
  );
  assert.equal(f.alert().sent, null);
  f.shopify.FlowTrigger = accepted;
  await f.listen("Restock alert ready to deliver", false);
  f.d.run("update flow_outbox set next_at=0");
  await f.work();
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.payload]),
    [["failed", "unused", ""]],
  );
  await f.later();
  assert.equal(f.mails.length, 1);
  // Only the throttled attempt ever reached Shopify.
  assert.deepEqual(f.handles(), [
    "restock-alert-delivery",
    "restock-alert-sent",
  ]);

  // The buyer removed the signup while the event waited.
  f = await handedOver(t, throttled);
  f.shopify.FlowTrigger = accepted;
  f.d.run("delete from alerts");
  f.d.run("update flow_outbox set next_at=0");
  await f.work();
  assert.deepEqual(
    f.outbox().map((r) => [r.state, r.reason, r.payload]),
    [["failed", "superseded", ""]],
  );
  assert.deepEqual([f.handles().length, f.mails], [1, []]);

  // A hand-over that never left in a week is withdrawn, not left to rot:
  // the open alert is handed over again after a fresh stock reading.
  f = await handedOver(t, throttled);
  f.d.run("update flow_outbox set created=created-?", 8 * day);
  flow.expire({ d: f.d, shop, now: Date.now() });
  assert.equal(f.outbox().length, 0);
  f.shopify.FlowTrigger = accepted;
  for (let pass = 0; pass < 2; pass++) await f.work();
  assert.equal(f.handles().length, 2);
  assert.ok(f.alert().sent > 0);
});

test("Flow delivery reads Shopify before handing over and waits for stock", async (t) => {
  const f = fixture(t, { mail: true });
  await f.listen("Restock alert ready to deliver");
  await f.admin({ action: "flowSave", delivery: "flow", locale: "en" });
  await f.signup();
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.deepEqual(f.sent(), []);
  // The catalog says it is back but Shopify does not confirm it.
  f.restock();
  const confirm = f.shopify.ConfirmAvailability;
  f.shopify.ConfirmAvailability = (variables) => ({
    nodes: confirm(variables).nodes.map((n) => ({
      ...n,
      sellableOnlineQuantity: 0,
    })),
  });
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.deepEqual([f.sent(), f.mails], [[], []]);
  assert.equal(f.d.one("select sent from alerts").sent, null);
  // An alert that email already started on stays with email.
  f.shopify.ConfirmAvailability = confirm;
  f.d.run(
    `insert into mail_jobs(shop,job,kind,alert_code,state,started,updated)
     select shop,'j1','restock',code,'uncertain',1,1 from alerts`,
  );
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.deepEqual([f.sent(), f.mails], [[], []]);
});

test("without an active delivery workflow the alert is still emailed", async (t) => {
  const f = fixture(t, { mail: true });
  await f
    .admin({ action: "flowSave", delivery: "flow", locale: "en" })
    .expect(200, { ok: true, delivery: "flow", viaFlow: false });
  await f.signup();
  f.restock();
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.sent(), []);
  const view = (await f.admin({ action: "load" })).body.features.flow;
  assert.deepEqual([view.delivery, view.viaFlow], ["flow", false]);
});

test("email resumes after Flow delivery is switched off", async (t) => {
  const f = fixture(t, { mail: true });
  await f.listen("Restock alert ready to deliver");
  await f.admin({ action: "flowSave", delivery: "flow", locale: "en" });
  await f.signup();
  await f.work();
  assert.ok(f.d.one("select retry from alerts").retry > Date.now());
  await f.admin({ action: "flowSave", delivery: "email", locale: "en" });
  f.restock();
  for (let pass = 0; pass < 3; pass++) await f.work();
  // Still held for a few minutes, never handed to Flow.
  assert.deepEqual([f.sent(), f.mails], [[], []]);
  f.d.run("update alerts set retry=?", Date.now() - 1);
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(f.mails.length, 1);
});

test("a changed ship date starts the trigger once", async (t) => {
  const f = fixture(t);
  await f.listen("Preorder ship date changed");
  offer(f.d);
  await f.work();
  // The first sight of an offer is a baseline, not a change.
  assert.deepEqual(f.sent(), []);
  f.d.run("update items set eta='2027-04-15'");
  await f.work();
  await f.work();
  assert.deepEqual(f.sent(), [
    {
      handle: "preorder-ship-date-changed",
      payload: {
        product_id: 7,
        "Variant ID": "42",
        "Variant title": "Blue mug",
        "Previous ship date": "2027-03-01",
        "New ship date": "2027-04-15",
      },
    },
  ]);
  // A paused and republished offer is a new offer, not a date change.
  f.d.run("update items set plan=null,groupid=null,eta=null");
  await f.work();
  f.d.run("update items set plan='6',groupid=?,eta='2027-09-01'", group);
  await f.work();
  assert.equal(f.sent().length, 1);
});

test("order webhooks become preorder triggers after the order is read", async (t) => {
  const f = fixture(t);
  f.d.run("insert into plans(shop,plan) values(?,'5')", shop);
  const order = {
    id: "gid://shopify/Order/1001",
    createdAt: new Date().toISOString(),
    cancelledAt: null,
    cancelReason: null,
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          quantity: 2,
          sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/5" },
        },
        {
          quantity: 4,
          sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/77" },
        },
        { quantity: 1, sellingPlan: null },
      ],
    },
  };
  f.shopify.FlowOrder = () => ({ order });
  // Not in use yet: nothing is stored about the order.
  await f.hook("orders/paid", { id: 1001 }).expect(200);
  assert.equal(f.d.all("select * from flow_orders").length, 0);
  await f.listen("Preorder placed");
  await f.listen("Preorder cancelled by buyer");
  await f.hook("orders/paid", { id: 1001 }, false).expect(401);
  await f.hook("orders/paid", { id: 1001 }).expect(200);
  await f.hook("orders/create", { id: 1001 }).expect(200);
  await f.hook("orders/paid", { id: "not-an-id" }).expect(200);
  assert.equal(f.d.all("select * from flow_orders").length, 1);
  await f.work();
  await f.hook("orders/paid", { id: 1001 }).expect(200);
  await f.work();
  assert.deepEqual(f.sent(), [
    {
      handle: "preorder-placed",
      payload: { order_id: 1001, "Preorder units": 2 },
    },
  ]);
  assert.equal(f.calls.filter((c) => c.name === "FlowOrder").length, 1);

  // An order without one of this app's plans starts nothing.
  f.shopify.FlowOrder = () => ({
    order: {
      ...order,
      id: "gid://shopify/Order/1002",
      lineItems: { ...order.lineItems, nodes: [order.lineItems.nodes[1]] },
    },
  });
  await f.hook("orders/paid", { id: 1002 }).expect(200);
  await f.work();
  assert.equal(f.sent().length, 1);

  // Only a cancellation Shopify records as the buyer's own counts.
  await f
    .hook("orders/cancelled", { id: 1001, cancel_reason: "inventory" })
    .expect(200);
  await f
    .hook("orders/cancelled", { id: 1003, cancel_reason: "customer" })
    .expect(200);
  f.shopify.FlowOrder = () => ({
    order: {
      ...order,
      id: "gid://shopify/Order/1003",
      cancelledAt: "2026-12-02T00:00:00Z",
      cancelReason: "STAFF",
    },
  });
  await f.work();
  assert.equal(f.sent().length, 1);
  await f
    .hook("orders/cancelled", { id: 1001, cancel_reason: "customer" })
    .expect(200);
  f.shopify.FlowOrder = () => ({
    order: {
      ...order,
      cancelledAt: "2026-12-02T00:00:00Z",
      cancelReason: "CUSTOMER",
    },
  });
  await f.work();
  assert.deepEqual(f.sent()[1], {
    handle: "preorder-cancelled-by-buyer",
    payload: {
      order_id: 1001,
      "Preorder units cancelled": 2,
      "Whole order cancelled": true,
    },
  });
});

test("order triggers count the full order and retry an incomplete connection without emitting partial units", async (t) => {
  const f = fixture(t);
  f.d.run("insert into plans(shop,plan) values(?,'5')", shop);
  await f.listen("Preorder placed");
  const createdAt = new Date().toISOString();
  const item = (quantity) => ({
    quantity,
    sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/5" },
  });
  let broken = true;
  f.shopify.FlowOrder = ({ id, after }) => ({
    order: {
      id,
      createdAt,
      cancelledAt: null,
      cancelReason: null,
      lineItems: {
        nodes: after
          ? [item(3)]
          : [
              item(1),
              ...Array.from({ length: 99 }, () => ({
                quantity: 1,
                sellingPlan: null,
              })),
            ],
        pageInfo: { hasNextPage: !after || broken, endCursor: "next" },
      },
    },
  });
  await f.hook("orders/create", { id: 1001 }).expect(200);
  await f.work();
  assert.deepEqual(f.sent(), []);
  assert.equal(f.d.one("select attempts from flow_orders").attempts, 1);
  broken = false;
  await f.work();
  await f.work();
  assert.deepEqual(f.sent(), [
    {
      handle: "preorder-placed",
      payload: { order_id: 1001, "Preorder units": 4 },
    },
  ]);
  assert.deepEqual(
    f.calls.filter((c) => c.name === "FlowOrder").map((c) => c.variables.after),
    [null, "next", null, "next"],
  );
});

test("a late orders/paid does not start Preorder placed a second time", async (t) => {
  const day = 86400000;
  const f = fixture(t);
  f.d.run("insert into plans(shop,plan) values(?,'5')", shop);
  await f.listen("Preorder placed");
  const order = (id, age) => ({
    order: {
      id: "gid://shopify/Order/" + id,
      createdAt: new Date(Date.now() - age * day).toISOString(),
      cancelledAt: null,
      cancelReason: null,
      lineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            quantity: 1,
            sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/5" },
          },
        ],
      },
    },
  });
  // A deposit preorder: orders/create at checkout starts the trigger.
  f.shopify.FlowOrder = () => order(1001, 0);
  await f.hook("orders/create", { id: 1001 }).expect(200);
  await f.work();
  assert.equal(f.sent().length, 1);
  // 31 days pass. Retention removes both records that kept it single.
  f.d.run("update flow_orders set queued=queued-?", 31 * day);
  f.d.run("update flow_outbox set created=created-?", 31 * day);
  flow.expire({ d: f.d, shop, now: Date.now() });
  assert.equal(f.d.one("select count(*) n from flow_orders").n, 0);
  assert.equal(f.d.one("select count(*) n from flow_outbox").n, 0);
  // The balance is collected: orders/paid for the same, now old, order.
  f.shopify.FlowOrder = () => order(1001, 31);
  await f.hook("orders/paid", { id: 1001 }).expect(200);
  await f.work();
  assert.equal(f.calls.filter((c) => c.name === "FlowOrder").length, 2);
  assert.equal(f.sent().length, 1);
  assert.ok(f.d.one("select done from flow_orders").done);
  // Close to the end of the window the first event is still on record.
  f.shopify.FlowOrder = () => order(1002, 0);
  await f.hook("orders/create", { id: 1002 }).expect(200);
  await f.work();
  assert.equal(f.sent().length, 2);
  f.d.run(
    "update flow_orders set queued=queued-? where order_id='1002'",
    27 * day,
  );
  f.d.run("update flow_outbox set created=created-?", 27 * day);
  flow.expire({ d: f.d, shop, now: Date.now() });
  f.d.run("delete from flow_orders where order_id='1002'");
  f.shopify.FlowOrder = () => order(1002, 27);
  await f.hook("orders/paid", { id: 1002 }).expect(200);
  await f.work();
  assert.equal(f.sent().length, 2);
  // An order whose date cannot be read starts nothing.
  f.shopify.FlowOrder = () => ({
    order: { ...order(1003, 0).order, createdAt: null },
  });
  await f.hook("orders/paid", { id: 1003 }).expect(200);
  await f.work();
  assert.equal(f.sent().length, 2);
});

test("an order that cannot be read is retried, then given up", async (t) => {
  const f = fixture(t);
  await f.listen("Preorder placed");
  f.shopify.FlowOrder = () => new Response("", { status: 500 });
  await f.hook("orders/paid", { id: 1001 }).expect(200);
  for (let pass = 0; pass < 7; pass++) await f.work();
  assert.equal(f.calls.filter((c) => c.name === "FlowOrder").length, 5);
  assert.ok(f.d.one("select done from flow_orders").done);
});

test("action requests must carry Shopify's signature", async (t) => {
  const f = fixture(t);
  const body = {
    shopify_domain: shop,
    action_run_id: "r1",
    handle: "send-restock-alert",
    properties: { variant: "42" },
  };
  await request(f.app).post("/f/flow/action").send(body).expect(401);
  await f.post("action", body, { signature: "" }).expect(401);
  await f
    .post("action", body, { signature: f.sign(JSON.stringify(body), "wrong") })
    .expect(401);
  // The store is taken from the signed body, so a swapped store fails.
  await f
    .post(
      "action",
      { ...body, shopify_domain: "other.myshopify.com" },
      {
        signature: f.sign(JSON.stringify(body)),
      },
    )
    .expect(401);
  assert.equal(f.d.all("select * from flow_runs").length, 0);
  // Signed, but not for a store this app serves, or not a known action.
  await f
    .post("action", { ...body, shopify_domain: "other.myshopify.com" })
    .expect(403);
  await f.post("action", { ...body, handle: "drop-tables" }).expect(422);
  const { handle, ...legacy } = body;
  await f
    .post("action", {
      ...legacy,
      action_definition_id: "Send restock alerts now",
    })
    .expect(422);
  await f.post("action", { ...body, properties: {} }).expect(422);
  assert.equal(f.d.all("select * from flow_runs").length, 0);
  await f.post("action", body).expect(200, {});
});

test("a missing client secret refuses every Flow request", async (t) => {
  const f = fixture(t);
  // build() copies env, so construct a second app without the secret.
  const { app } = build({ ...f.env, SHOPIFY_API_SECRET: "" }, () => ({}), {
    features,
  });
  await request(app)
    .post("/f/flow/action")
    .set("x-shopify-hmac-sha256", f.sign("{}", ""))
    .send({})
    .expect(500);
});

test("add a subscriber uses the signup rules and is idempotent per run", async (t) => {
  const f = fixture(t);
  const properties = { variant: variantGid, email: " " + buyer + " " };
  await f.act("add-restock-subscriber", properties, "run-a").expect(200, {});
  await f.act("add-restock-subscriber", properties, "run-a").expect(200, {});
  await f.act("add-restock-subscriber", properties, "run-b").expect(200, {});
  const alerts = f.d.all("select id,email from alerts");
  assert.equal(alerts.length, 1);
  assert.equal(f.v.open(shop, alerts[0].email), buyer);
  // The run record holds no address.
  const runs = f.d.all("select * from flow_runs");
  assert.equal(runs.length, 2);
  assert.ok(!JSON.stringify(runs).includes("example.test"));
  // A run ID cannot be reused for another action.
  await f
    .act("send-restock-alert", { variant: 42 }, "run-a")
    .expect(422, { message: messages.en.invalid_input });

  await f
    .act("add-restock-subscriber", { variant: "42", email: "nope" })
    .expect(422, { message: messages.en.invalid_input });
  await f
    .act("add-restock-subscriber", { variant: "999", email: buyer })
    .expect(422, { message: messages.en.unknown_variant });
  // Refusals are written in the language the merchant saved.
  await f.admin({ action: "flowSave", delivery: "email", locale: "fr" });
  f.restock();
  await f
    .act(
      "add-restock-subscriber",
      { variant: "42", email: "b@example.test" },
      "run-c",
    )
    .expect(422, { message: messages.fr.not_sold_out });
  await f
    .act(
      "add-restock-subscriber",
      { variant: "42", email: "b@example.test" },
      "run-c",
    )
    .expect(422, { message: messages.fr.not_sold_out });
  f.d.run("update items set stock=0");
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'42',0,1)",
    shop,
  );
  await f
    .act("add-restock-subscriber", {
      variant: "42",
      email: "b@example.test",
    })
    .expect(422, { message: messages.fr.not_accepted });
  assert.equal(f.d.all("select * from alerts").length, 1);
});

test("send restock alerts now releases pacing and asks for a fresh stock reading", async (t) => {
  const f = fixture(t);
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'42',1,1)",
    shop,
  );
  f.d.run(
    "insert into alert_pacing(shop,id,gap_minutes,last_claim) values(?,'42',60,?)",
    shop,
    Date.now(),
  );
  await f.act("send-restock-alert", { variant: "42" }, "run-a").expect(200, {});
  assert.equal(f.d.one("select last_claim from alert_pacing").last_claim, null);
  assert.equal(f.d.one("select dirty from stores").dirty, 1);
  // Flow delivers the same run again: nothing more happens.
  await f.act("send-restock-alert", { variant: "42" }, "run-a").expect(200, {});
  assert.equal(f.d.one("select dirty from stores").dirty, 1);
});

test("pause an offer writes once and answers a repeated run from its record", async (t) => {
  const f = fixture(t);
  await f
    .act("pause-preorder-offer", { variant: "42" })
    .expect(422, { message: messages.en.no_offer });
  offer(f.d);
  f.d.run(
    "insert into pending_plans(shop,id,code,eta,created) values(?,'42','c','2027-03-01',1)",
    shop,
  );
  await f
    .act("pause-preorder-offer", { variant: "42" })
    .expect(422, { message: messages.en.offer_busy });
  f.d.run("delete from pending_plans");
  const removes = () => f.calls.filter((c) => c.name === "Remove");
  assert.equal(removes().length, 0);
  await f
    .act("pause-preorder-offer", { variant: "42" }, "run-p")
    .expect(200, {});
  assert.deepEqual(
    removes().map((c) => c.variables),
    [{ id: group }],
  );
  assert.deepEqual(
    { ...f.d.one("select plan,groupid,eta from items") },
    {
      plan: null,
      groupid: null,
      eta: null,
    },
  );
  await f
    .act("pause-preorder-offer", { variant: "42" }, "run-p")
    .expect(200, {});
  assert.equal(removes().length, 1);
});

test("pause refuses an offer Shopify no longer describes the same way", async (t) => {
  const f = fixture(t);
  offer(f.d);
  f.shopify.PlanContents = () => ({
    sellingPlanGroup: { ...planGroup(), products: { nodes: [{ id: "x" }] } },
  });
  await f
    .act("pause-preorder-offer", { variant: "42" })
    .expect(422, { message: messages.en.offer_mismatch });
  // A failed read changes nothing and asks Flow to try the run again.
  f.shopify.PlanContents = () => new Response("", { status: 500 });
  await f.act("pause-preorder-offer", { variant: "42" }, "run-r").expect(503);
  assert.equal(f.calls.filter((c) => c.name === "Remove").length, 0);
  assert.equal(
    f.d.all("select * from flow_runs where run_id='run-r'").length,
    0,
  );
  f.shopify.PlanContents = () => ({ sellingPlanGroup: planGroup() });
  await f
    .act("pause-preorder-offer", { variant: "42" }, "run-r")
    .expect(200, {});
});

test("a pause with a lost answer is settled by reading, never by a second delete", async (t) => {
  const removes = (f) => f.calls.filter((c) => c.name === "Remove").length;
  // Shopify applied it.
  const a = fixture(t);
  offer(a.d);
  a.shopify.Remove = () => Promise.reject(new TypeError("fetch failed"));
  a.shopify.CheckGroup = () => ({ sellingPlanGroup: null });
  await a
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(200, {});
  assert.equal(a.d.one("select plan from items").plan, null);

  // Shopify did not apply it. The merchant is told, and nothing is resent.
  const b = fixture(t);
  offer(b.d);
  b.shopify.Remove = () => new Response("", { status: 503 });
  await b
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(422, { message: messages.en.pause_unconfirmed });
  await b
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(422, { message: messages.en.pause_unconfirmed });
  assert.equal(removes(b), 1);
  assert.equal(b.d.one("select plan from items").plan, "5");

  // Neither the write nor the read answered: the worker settles it later.
  const c = fixture(t);
  offer(c.d);
  c.shopify.Remove = () => Promise.reject(new TypeError("fetch failed"));
  c.shopify.CheckGroup = () => new Response("", { status: 500 });
  await c
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(202, {});
  await c
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(202, {});
  await c.work();
  assert.equal(c.d.one("select state from flow_runs").state, "uncertain");
  c.shopify.CheckGroup = () => ({ sellingPlanGroup: null });
  await c.work();
  assert.equal(c.d.one("select state from flow_runs").state, "done");
  assert.equal(c.d.one("select plan from items").plan, null);
  await c
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(200, {});
  assert.equal(removes(c), 1);

  // A process that died after recording the intent is settled the same way.
  const e = fixture(t);
  offer(e.d);
  e.d.run(
    `insert into flow_runs(shop,run_id,handle,variant,groupid,state,created,updated)
     values(?,'run-1','pause-preorder-offer','42',?,'writing',?,1)`,
    shop,
    group,
    Date.now(),
  );
  await e
    .act("pause-preorder-offer", { variant: "42" }, "run-1")
    .expect(202, {});
  await e.work();
  assert.equal(
    e.d.one("select state,outcome from flow_runs").outcome,
    "pause_unconfirmed",
  );
  assert.equal(removes(e), 0);
});

test("dashboard actions need a session and edit access", async (t) => {
  const f = fixture(t);
  const body = { action: "flowSave", delivery: "flow", locale: "es" };
  await f.admin(body, null).expect(401);
  await f.admin(body, "forged").expect(401);
  await f.admin({ ...body, delivery: "sms" }).expect(400);
  await f.admin({ ...body, shop: "other.myshopify.com" }).expect(400);
  await f.admin(body).expect(200);
  assert.deepEqual(
    { ...f.d.one("select delivery,locale from flow_settings") },
    {
      delivery: "flow",
      locale: "es",
    },
  );
  const viewer = fixture(t, { role: "viewer" });
  await viewer.admin(body).expect(403, { error: "staff_access" });
  await viewer
    .admin({ action: "flowResend", id: 1 })
    .expect(403, { error: "staff_access" });
  await viewer
    .admin({ action: "flowDecide", choice: "email" })
    .expect(403, { error: "staff_access" });
  await f.admin({ action: "flowDecide", choice: "email" }, null).expect(401);
  assert.equal(viewer.d.all("select * from flow_settings").length, 0);
});

test("with the flag off the feature is inert", async (t) => {
  for (const flag of ["0", "true"]) {
    const f = fixture(t, { flag, mail: true });
    f.d.run(
      "insert into flow_triggers(shop,topic,enabled,stamped) values(?,'preorder_cap_reached',1,1),(?,'restock_alert_delivery',1,1)",
      shop,
      shop,
    );
    f.d.run(
      "insert into flow_settings(shop,delivery,updated) values(?,'flow',1)",
      shop,
    );
    assert.equal(emit(f.ctx, shop, "preorder_cap_reached", capPayload), "off");
    await f.listen("Preorder placed").expect(404);
    await f.act("send-restock-alert", { variant: "42" }).expect(404);
    await f
      .admin({ action: "flowSave", delivery: "flow", locale: "en" })
      .expect(400);
    await f
      .hook("orders/cancelled", { id: 1, cancel_reason: "customer" })
      .expect(400);
    // Alerts are mailed as usual, whatever was saved while it was on.
    await f.signup();
    f.restock();
    for (let pass = 0; pass < 3; pass++) await f.work();
    assert.equal(f.mails.length, 1);
    assert.deepEqual(f.sent(), []);
    assert.equal(f.outbox().length, 0);
    const view = (await f.admin({ action: "load" }).expect(200)).body;
    assert.equal(view.features, undefined);
  }
});

test("customer, order and shop erasure remove what the feature holds", async (t) => {
  const f = fixture(t);
  await f.listen("Restock alert ready to deliver");
  await f.listen("Preorder placed");
  const delivery = (email) => ({
    productId: "7",
    variantId: "42",
    variantTitle: "Blue mug",
    email,
    productUrl: "https://demo.test/p",
    removeUrl: "https://test.invalid/forget/x",
    language: "en",
  });
  emit(f.ctx, shop, "restock_alert_delivery", delivery(buyer));
  emit(f.ctx, shop, "restock_alert_delivery", delivery("keep@example.test"));
  emit(f.ctx, shop, "preorder_placed", { orderId: "1001", units: 1 });
  emit(f.ctx, shop, "preorder_placed", { orderId: "1002", units: 1 });
  await f.hook("orders/paid", { id: 1001 });
  await f.hook("orders/paid", { id: 1002 });
  // No address is readable at rest.
  assert.ok(
    !JSON.stringify(f.d.all("select * from flow_outbox")).includes(
      "example.test",
    ),
  );
  const redact = {
    shop_domain: shop,
    customer: { id: 5, email: "Buyer@Example.test" },
    orders_to_redact: [1001],
  };
  await f.hook("customers/redact", redact, false).expect(401);
  assert.equal(f.outbox().length, 4);
  await f.hook("customers/redact", redact).expect(200);
  await f.hook("customers/redact", redact).expect(200);
  const left = f.outbox();
  assert.deepEqual(
    left
      .map((row) => f.v.open(shop, row.payload))
      .map((p) => p.email ?? p.orderId),
    ["keep@example.test", "1002"],
  );
  assert.deepEqual(
    f.d.all("select order_id from flow_orders").map((r) => r.order_id),
    ["1002"],
  );
  // Uninstall removes the store row and everything hanging from it.
  await f.act("send-restock-alert", { variant: "42" }).expect(200);
  await f.admin({ action: "flowSave", delivery: "flow", locale: "en" });
  await f.hook("app/uninstalled", {}).expect(200);
  for (const table of [
    "flow_outbox",
    "flow_orders",
    "flow_runs",
    "flow_settings",
    "flow_triggers",
    "flow_cursors",
    "flow_offers",
  ])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
});

test("retention drops payloads after a week and rows after a month, flag on or off", async (t) => {
  const day = 86400000;
  const f = fixture(t, { flag: "0" });
  const at = (days) => Date.now() - days * day;
  const add = (key, state, age, payload = "sealed") =>
    f.d.run(
      `insert into flow_outbox(shop,topic,dedupe,payload,state,created,updated)
       values(?,'preorder_placed',?,?,?,?,?)`,
      shop,
      key,
      payload,
      state,
      at(age),
      at(age),
    );
  add("fresh", "uncertain", 6);
  add("week", "uncertain", 8);
  add("stuck", "queued", 8);
  add("month", "sent", 31, "");
  f.d.run(
    "insert into flow_orders(shop,order_id,kind,queued) values(?,'1','placed',?),(?,'2','placed',?)",
    shop,
    at(31),
    shop,
    at(2),
  );
  f.d.run(
    `insert into flow_runs(shop,run_id,handle,state,created,updated)
     values(?,'old','send-restock-alert','done',?,1),(?,'new','send-restock-alert','done',?,1)`,
    shop,
    at(8),
    shop,
    at(6),
  );
  await f.work();
  assert.deepEqual(
    f.d
      .all("select dedupe,state,reason,payload from flow_outbox order by id")
      .map((row) => ({ ...row })),
    [
      { dedupe: "fresh", state: "uncertain", reason: null, payload: "sealed" },
      { dedupe: "week", state: "uncertain", reason: "expired", payload: "" },
      { dedupe: "stuck", state: "failed", reason: "expired", payload: "" },
    ],
  );
  assert.deepEqual(
    f.d.all("select order_id from flow_orders").map((r) => r.order_id),
    ["2"],
  );
  assert.deepEqual(
    f.d.all("select run_id from flow_runs").map((r) => r.run_id),
    ["new"],
  );
});

test("the dashboard panel renders in three languages and saves through the shell", async (t) => {
  const script = /<script>([\s\S]*)<\/script>/.exec(
    readFileSync(new URL("./panel.html", import.meta.url), "utf8"),
  )[1];
  const view = {
    delivery: "flow",
    viaFlow: false,
    triggers: [{ topic: "preorder_placed", active: true }],
    counts: { waiting: 1, sent: 2, failed: 0, uncertain: 1 },
    undelivered: 3,
    emailed: 2,
    attention: [
      {
        id: 9,
        topic: "preorder_placed",
        state: "uncertain",
        reason: "no_answer",
        created: 1,
        resendable: 1,
      },
    ],
  };
  for (const [language, title, save] of [
    ["fr-CA", "Qui envoie les alertes de retour en stock", "Enregistrer"],
    ["es", "Quién envía los avisos de reposición", "Guardar"],
    ["de", "Who sends restock alerts", "Save"],
  ]) {
    const w = new JSDOM("<main></main>", { runScripts: "outside-only" }).window;
    t.after(() => w.close());
    Object.defineProperty(w.navigator, "language", { value: language });
    w.eval(script);
    const parent = w.document.querySelector("main");
    const sentBodies = [];
    let reloads = 0;
    const draw = (canEdit) => {
      parent.replaceChildren();
      w.psFeatures.flow(
        parent,
        view,
        { canEdit },
        async (body) => (sentBodies.push(body), { ok: true }),
        async () => void reloads++,
      );
    };
    // Nothing is drawn for a failed or empty view, and nothing throws.
    for (const empty of [true, { failed: true }, undefined]) {
      w.psFeatures.flow(parent, empty, {}, null, null);
      assert.equal(parent.childElementCount, 0);
    }
    draw(false);
    assert.equal(parent.querySelector("legend").textContent, title);
    // Held alerts are shown to everyone, with the panel open.
    assert.equal(parent.querySelector("details").open, true);
    assert.match(
      parent.querySelector("#flow-held [role=alert]").textContent,
      /\b3\b/,
    );
    assert.equal(parent.querySelectorAll("button").length, 0);
    assert.ok([...parent.querySelectorAll("input")].every((i) => i.disabled));
    draw(true);
    assert.equal(parent.querySelector("form button").textContent, save);
    parent.querySelector("input[value=email]").checked = true;
    parent
      .querySelector("form")
      .dispatchEvent(new w.Event("submit", { cancelable: true }));
    parent.querySelector("li button").click();
    await new Promise((done) => setTimeout(done, 10));
    draw(true);
    const [again, byEmail] = parent.querySelectorAll("#flow-held button");
    byEmail.click();
    assert.equal(again.disabled, true);
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(JSON.parse(JSON.stringify(sentBodies)), [
      {
        action: "flowSave",
        delivery: "email",
        locale: language === "de" ? "en" : language.slice(0, 2),
      },
      { action: "flowResend", id: 9 },
      { action: "flowDecide", choice: "email" },
    ]);
    assert.equal(reloads, 3);
  }
});

test("during a client-secret rotation the previous secret is accepted, and nothing else", async (t) => {
  const f = fixture(t);
  const body = {
    shop_id: 690933842,
    shopify_domain: shop,
    action_run_id: "rotation-1",
    action_definition_id: "Send restock alerts now",
    handle: "send-restock-alert",
    // Present only when a custom configuration page is set. Shopify may
    // add fields to this envelope, so an extra one must not be refused.
    step_reference: "320d4f8a-aaab-40ff-9ed2-2bc079633705",
    properties: { variant: "42" },
  };
  const raw = JSON.stringify(body);
  const previous = "previous-client-" + "secret";
  // Without a configured previous secret only the current one signs.
  await f
    .post("action", body, { signature: f.sign(raw, previous) })
    .expect(401);
  const rotating = (extra) =>
    build({ ...f.env, ...extra }, () => ({}), { features }).app;
  const send = (app, key) =>
    request(app)
      .post("/f/flow/action")
      .set("Content-Type", "application/json")
      .set("x-shopify-hmac-sha256", f.sign(raw, key))
      .send(raw);
  const app = rotating({ SHOPIFY_API_SECRET_PREVIOUS: previous });
  // A second app has its own empty database: a signed request for a store
  // it does not have passes the signature check and stops at the store
  // check (403), an unsigned or wrongly signed one stops before it (401).
  await send(app, previous).expect(403);
  await send(app, f.env.SHOPIFY_API_SECRET).expect(403);
  await send(app, "some-other-secret").expect(401);
  // An empty or very short previous secret is never a key.
  for (const weak of ["", "short"]) {
    const loose = rotating({ SHOPIFY_API_SECRET_PREVIOUS: weak });
    await send(loose, weak).expect(401);
  }
});
