import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { minify } from "terser";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { createSms, proxyLimits } from "./index.js";
import { sign } from "./twilio.js";
import { consentText, consentVersion } from "./messages.js";

const shop = "demo.myshopify.com";
// Opt-outs only. The table also remembers each START already applied.
const optouts =
  "select count(*) n from sms_optouts where tag not like 'start:%'";
const account = "AC" + "a".repeat(32);
const service = "MG" + "b".repeat(32);
const secret = "twilio-auth-token-fixture";
const sid = (n) => "SM" + String(n).padStart(32, "0");
const phone = "+14155550123";
const digits = "4155550123";
const day = 86400000;
// 13:00 in New York, 10:00 in Los Angeles: inside the US window.
const noon = Date.UTC(2026, 5, 15, 17, 0);
const loaded = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "sms",
);

async function fixture(t, { flag = "1", extra = {} } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://app.test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    TWILIO_ACCOUNT_SID: account,
    TWILIO_AUTH_TOKEN: secret,
    TWILIO_MESSAGING_SERVICE_SID: service,
    SMS_QA_PHONE: phone,
    FEATURE_SMS: flag,
    ...extra,
  };
  const state = {
    now: noon,
    // Twilio fake. mode decides the next answers.
    mode: "ok",
    posts: [],
    reads: [],
    listed: [],
    // Later pages of the list, and the provider's record per message SID.
    pages: [],
    fetched: [],
    records: new Map(),
    counter: 0,
    live: new Set(),
    orders: new Map(),
    cname: [],
    shopify: [],
  };
  const transport = async (url, options) => {
    assert.equal(new URL(url).hostname, "api.twilio.com");
    assert.match(options.headers.Authorization, /^Basic /);
    if (options.method === "GET") {
      const { pathname, search, searchParams } = new URL(url);
      const one =
        /^\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/Messages\/(SM[0-9a-f]{32})\.json$/.exec(
          pathname,
        );
      if (one) {
        // The message resource: what the carrier really billed.
        assert.equal(one[1], account);
        assert.equal(search, "");
        state.fetched.push(one[2]);
        if (state.mode === "read-down") throw Error("offline");
        const record = state.records.get(one[2]);
        if (record === null) return Response.json({}, { status: 404 });
        return Response.json({
          sid: one[2],
          status: "sent",
          num_segments: "1",
          ...record,
        });
      }
      assert.equal(pathname, `/2010-04-01/Accounts/${account}/Messages.json`);
      state.reads.push(searchParams);
      // The exact query: an unknown filter would be ignored by the
      // provider or refused, and neither shows in a parsed view.
      const page = searchParams.get("Page");
      assert.equal(
        search,
        "?To=" +
          encodeURIComponent(phone) +
          "&PageSize=200" +
          (page ? "&Page=" + page + "&PageToken=t" + page : ""),
      );
      if (state.mode === "read-down") throw Error("offline");
      const index = Number(page ?? 0);
      return Response.json({
        messages: index ? state.pages[index - 1] : state.listed,
        next_page_uri:
          index < state.pages.length
            ? `/2010-04-01/Accounts/${account}/Messages.json?To=${encodeURIComponent(phone)}&PageSize=200&Page=${index + 1}&PageToken=t${index + 1}`
            : null,
      });
    }
    const form = new URLSearchParams(options.body);
    state.posts.push(form);
    if (state.mode === "lost") throw Error("socket hang up");
    if (state.mode === "throttle")
      return Response.json({ code: 20429 }, { status: 429 });
    if (state.mode === "stopped")
      return Response.json({ code: 21610 }, { status: 400 });
    if (state.mode === "auth")
      return Response.json({ code: 20003 }, { status: 401 });
    return Response.json(
      { sid: sid(++state.counter), status: "accepted", num_segments: "0" },
      { status: 201 },
    );
  };
  const feature = createSms({
    transport,
    clock: () => state.now,
    resolve: async () => state.cname,
  });
  const features = [{ ...loaded[0], feature }];
  const owner = {
    id: "1",
    email: "owner@example.test",
    account_owner: true,
    email_verified: true,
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
          aud: "fixture",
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
            associated_user: sessionToken === "owner" ? owner : { id: "2" },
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
    utils: {
      validateHmac: async (query) => query.get("signature") === "good",
    },
  };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  // Shopify fake. Anything else would be a request to the network.
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    state.shopify.push(query);
    const data = (value) => Response.json({ data: value });
    if (/webhookSubscriptions/.test(query))
      return data({
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
        },
      });
    if (/accessScopes/.test(query))
      return data({ currentAppInstallation: { accessScopes: [] } });
    if (/SmsShop/.test(query))
      return data({
        shop: {
          name: "Démo Store",
          primaryDomain: { host: "shop.example.com" },
        },
      });
    if (/ConfirmAvailability/.test(query))
      return data({
        nodes: variables.ids.map((id) =>
          state.live.has(id.split("/").pop())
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
    if (/SmsOrder/.test(query))
      return data({
        order: state.orders.get(variables.id.split("/").pop()) ?? null,
      });
    if (/productVariants/.test(query))
      return data({
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      });
    throw Error("Unexpected Shopify request");
  };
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
  const item = (id, stock, title = "Blue mug") =>
    d.run(
      `insert into items(shop,id,title,url,stock,policy) values(?,?,?,?,?,'DENY')
       on conflict(shop,id) do update set stock=excluded.stock`,
      shop,
      id,
      title,
      "https://shop.example.com/products/mug?variant=" + id,
      stock,
    );
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const settings = {
    action: "smsSave",
    enabled: true,
    restock: true,
    confirm: true,
    capUsd: 5,
    linkMode: "app",
  };
  const proxy = (path, signed = true) =>
    "/proxy/f/sms" + path + "?shop=" + shop + (signed ? "&signature=good" : "");
  const subscribe = (body, signed = true) =>
    request(app)
      .post(proxy("/subscribe", signed))
      .send({
        id: "11",
        phone,
        consent: consentVersion,
        locale: "fr-CA",
        ...body,
      });
  const twilioPost = (path, params, { key = secret } = {}) =>
    request(app)
      .post(path)
      .type("form")
      .set("X-Twilio-Signature", sign(key, env.APP_URL + path, params))
      .send(params);
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("Content-Type", "application/json")
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Event-Id", "event-" + Math.random())
      .set("x-fixture", signed ? "signed" : "forged")
      .send(JSON.stringify(payload));
  const restock = (id = "11") => {
    item(id, 3);
    state.live.add(id);
  };
  // node:sqlite rows have no prototype. Copy them for deepEqual.
  const all = (query, ...values) =>
    d.all(query, ...values).map((row) => ({ ...row }));
  const messages = () =>
    all("select * from sms_messages order by created,rowid");
  const ledger = () =>
    all("select period,country,messages,segments,cost_micros from sms_ledger");
  return {
    env,
    state,
    app,
    d,
    v,
    work,
    item,
    admin,
    settings,
    proxy,
    subscribe,
    twilioPost,
    hook,
    restock,
    messages,
    ledger,
    all,
  };
}

// Everything the process logs while fn runs.
async function logged(t, fn) {
  const lines = [];
  for (const level of ["log", "info", "warn", "error"])
    t.mock.method(console, level, (...parts) => lines.push(parts.join(" ")));
  await fn();
  return lines.join("\n");
}

test("settings are owner-only, need a budget and report the price table", async (t) => {
  const { admin, settings, d } = await fixture(t);
  await admin(settings, null).expect(401);
  await admin(settings, "staff").expect(403, { error: "staff_access" });
  await admin({ ...settings, capUsd: -1 }).expect(400);
  await admin({ ...settings, extra: 1 }).expect(400);
  await admin({ ...settings, capUsd: 0 }).expect(200, {
    ok: false,
    reason: "budget_required",
  });
  assert.equal(d.one("select count(*) n from sms_settings").n, 0);
  await admin(settings).expect(200, { ok: true });
  const row = d.one("select * from sms_settings");
  assert.equal(row.cap_micros, 5000000);
  assert.equal(row.brand, "Démo Store");
  const { body } = await admin({ action: "load" }).expect(200);
  assert.deepEqual(body.features.sms.prices, [
    { country: "US", usd: 0.025 },
    { country: "CA", usd: 0.025 },
  ]);
  assert.equal(body.features.sms.enabled, true);
  assert.equal(body.features.sms.configured, true);
  assert.equal(body.features.sms.warning, null);
});

test("without provider credentials SMS cannot be turned on", async (t) => {
  const { admin, settings, subscribe, item } = await fixture(t, {
    extra: { TWILIO_AUTH_TOKEN: "" },
  });
  await admin(settings).expect(200, { ok: false, reason: "provider_missing" });
  item("11", 0);
  await subscribe().expect(503);
});

test("signup needs a signed proxy request, explicit consent and an E.164 number", async (t) => {
  const { admin, settings, subscribe, item, d, v, app, proxy } =
    await fixture(t);
  item("11", 0);
  item("12", 4);
  // Nothing is accepted until the owner turns SMS on.
  await subscribe().expect(503);
  await admin(settings).expect(200);
  await subscribe({}, false).expect(401);
  await subscribe({ consent: undefined }).expect(400);
  await subscribe({ consent: true }).expect(400);
  await subscribe({ consent: "sms-restock-v0" }).expect(400);
  await subscribe({ shop: "other.myshopify.com" }).expect(400);
  await subscribe({ phone: "415 555 0123" }).expect(400, {
    error: "invalid_phone",
  });
  await subscribe({ phone: "+1415555012" }).expect(400);
  await subscribe({ phone: "+447700900123" }).expect(422, {
    error: "unsupported_country",
  });
  // Jamaica shares +1 but is not priced as the United States.
  await subscribe({ phone: "+18765550123" }).expect(422);
  await subscribe({ id: "12" }).expect(409);
  await subscribe({ id: "999" }).expect(409);
  // Outside production only the test number can sign up.
  await subscribe({ phone: "+14155550199" }).expect(403);
  await subscribe({ phone: "+1 (415) 555-0123" }).expect(202, {
    accepted: true,
  });
  // A repeat gets the same answer and creates nothing.
  await subscribe().expect(202, { accepted: true });
  const rows = d.all("select * from sms_subs");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].locale, "fr");
  assert.equal(rows[0].country, "US");
  assert.equal(rows[0].consent, consentVersion);
  // Sealed at rest: the number is in no column of any table.
  assert.equal(v.open(shop, rows[0].phone), phone);
  assert.ok(!JSON.stringify(rows).includes(digits));
  const config = await request(app).get(proxy("/config")).expect(200);
  assert.deepEqual(config.body, {
    enabled: true,
    consent: consentVersion,
    countries: ["CA", "US"],
  });
  await request(app).get(proxy("/config", false)).expect(401);
});

test("a restock sends one localized text, meters it and never repeats it", async (t) => {
  const f = await fixture(t);
  const { state, d, work } = f;
  f.item("11", 0, "Tasse “Été” bleue");
  await f.admin({ ...f.settings, linkMode: "storefront" }).expect(200);
  await f.subscribe().expect(202);
  const output = await logged(t, async () => {
    await work();
    assert.equal(state.posts.length, 0, "still sold out");
    f.restock();
    await work();
    await work();
  });
  assert.equal(state.posts.length, 1);
  const [post] = state.posts;
  assert.equal(post.get("To"), phone);
  assert.equal(post.get("MessagingServiceSid"), service);
  const code = d.one("select code from sms_links").code;
  // French, in the 7-bit alphabet, with the merchant's own domain.
  assert.equal(
    post.get("Body"),
    `Démo Store : Tasse "Été" bleue est de retour en stock. https://shop.example.com/apps/stock-options/f/sms/l/${code} Répondez STOP pour vous désabonner.`,
  );
  const [message] = f.messages();
  assert.equal(
    post.get("StatusCallback"),
    f.env.APP_URL + "/f/sms/status/" + message.mid,
  );
  assert.equal(message.state, "sent");
  assert.equal(message.sid, sid(1));
  assert.equal(message.segments, 1);
  assert.deepEqual(f.ledger(), [
    {
      period: "2026-06",
      country: "US",
      messages: 1,
      segments: 1,
      cost_micros: 25000,
    },
  ]);
  assert.equal(d.one("select count(*) n from sms_subs").n, 0);
  // No buyer data in any log line, and nothing unsealed in the row.
  assert.ok(!output.includes(digits));
  assert.ok(!output.includes("Tasse"));
  assert.ok(!JSON.stringify(message).includes(digits));
  const { body } = await f.admin({ action: "load" }).expect(200);
  assert.equal(body.features.sms.spentUsd, 0.025);
  assert.equal(body.features.sms.sent, 1);
});

test("quiet hours hold a text until the destination's morning", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  // 03:00 in New York.
  f.state.now = Date.UTC(2026, 5, 16, 7, 0);
  await f.work();
  assert.equal(f.state.posts.length, 0);
  const held = f.d.one("select retry from sms_subs").retry;
  // 09:00 in Los Angeles is 16:00 UTC: the first moment inside the window
  // everywhere in the contiguous United States.
  assert.equal(held, Date.UTC(2026, 5, 16, 16, 0));
  f.state.now = held - 60000;
  await f.work();
  assert.equal(f.state.posts.length, 0);
  f.state.now = held;
  await f.work();
  assert.equal(f.state.posts.length, 1);
});

test("the monthly budget stops sending and the plan is untouched", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  f.item("12", 0);
  await f.admin({ ...f.settings, capUsd: 0.03 }).expect(200);
  await f.subscribe().expect(202);
  await f.subscribe({ id: "12" }).expect(202);
  f.restock("11");
  f.restock("12");
  await f.work();
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.d.one("select count(*) n from sms_subs").n, 1);
  const { body } = await f.admin({ action: "load" }).expect(200);
  assert.equal(body.features.sms.warning, "near");
  // Raising the budget releases the waiting text.
  await f.admin({ ...f.settings, capUsd: 1 }).expect(200);
  f.state.now += 3600000;
  await f.work();
  assert.equal(f.state.posts.length, 2);
});

test("a lost response is confirmed by reading and never sent twice", async (t) => {
  const f = await fixture(t);
  const { state } = f;
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  state.mode = "lost";
  await f.work();
  assert.equal(state.posts.length, 1);
  assert.equal(f.messages()[0].state, "uncertain");
  assert.deepEqual(f.ledger(), []);
  state.mode = "ok";
  // Too early to judge, then the provider cannot be read: no repeat.
  await f.work();
  state.now += 180000;
  state.mode = "read-down";
  await f.work();
  assert.equal(state.posts.length, 1);
  assert.equal(f.messages()[0].state, "uncertain");
  // The provider's list shows the text went out.
  state.mode = "ok";
  state.listed = [
    {
      sid: sid(77),
      body: state.posts[0].get("Body"),
      date_created: new Date(state.now - 170000).toUTCString(),
      num_segments: "1",
    },
  ];
  await f.work();
  await f.work();
  assert.equal(state.posts.length, 1);
  assert.equal(state.reads.at(-1).get("To"), phone);
  assert.equal(f.messages()[0].state, "sent");
  assert.equal(f.messages()[0].sid, sid(77));
  assert.equal(f.ledger()[0].messages, 1);
});

test("a send the provider never received is retried once it is proven absent", async (t) => {
  const f = await fixture(t);
  const { state } = f;
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  state.mode = "lost";
  await f.work();
  state.mode = "ok";
  state.now += 180000;
  await f.work();
  assert.equal(state.posts.length, 2);
  assert.equal(state.posts[1].get("Body"), state.posts[0].get("Body"));
  assert.equal(f.messages().length, 1);
  assert.equal(f.messages()[0].state, "sent");
  assert.equal(f.ledger()[0].messages, 1);
  // A throttle is a definite refusal: retried later, charged once.
  f.item("12", 0);
  await f.subscribe({ id: "12" }).expect(202);
  f.restock("12");
  state.mode = "throttle";
  await f.work();
  assert.equal(f.messages()[1].state, "retry");
  state.mode = "ok";
  await f.work();
  assert.equal(state.posts.length, 3, "backoff not over");
  state.now += 180000;
  await f.work();
  assert.equal(state.posts.length, 4);
  assert.equal(f.ledger()[0].messages, 2);
});

test("STOP, START and HELP arrive on a signature-checked webhook", async (t) => {
  const f = await fixture(t);
  const { d } = f;
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  const inbound = (Body, rest = {}) => ({
    AccountSid: account,
    From: phone,
    To: "+18005550100",
    Body,
    MessageSid: sid(900),
    ...rest,
  });
  await f
    .twilioPost("/f/sms/inbound", inbound("STOP"), { key: "wrong-secret" })
    .expect(403);
  await request(f.app)
    .post("/f/sms/inbound")
    .type("form")
    .send(inbound("STOP"))
    .expect(403);
  await f
    .twilioPost(
      "/f/sms/inbound",
      inbound("STOP", { AccountSid: "AC" + "c".repeat(32) }),
    )
    .expect(403);
  assert.equal(d.one("select count(*) n from sms_subs").n, 1);
  const stop = await f
    .twilioPost("/f/sms/inbound", inbound(" Stop. "))
    .expect(200);
  assert.match(stop.headers["content-type"], /text\/xml/);
  assert.equal(
    stop.text,
    '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
  );
  assert.equal(d.one("select count(*) n from sms_subs").n, 0);
  const kept = d.all("select * from sms_optouts");
  assert.equal(kept.length, 1);
  assert.ok(!JSON.stringify(kept).includes(digits));
  // An opted-out number gets the same neutral answer and is not stored.
  await f.subscribe().expect(202, { accepted: true });
  assert.equal(d.one("select count(*) n from sms_subs").n, 0);
  await f.twilioPost("/f/sms/inbound", inbound("hello there")).expect(200);
  assert.equal(d.one(optouts).n, 1);
  await f.twilioPost("/f/sms/inbound", inbound("START")).expect(200);
  assert.equal(d.one(optouts).n, 0);
  await f.subscribe().expect(202);
  assert.equal(d.one("select count(*) n from sms_subs").n, 1);
  const help = await f
    .twilioPost("/f/sms/inbound", inbound("AIDE"))
    .expect(200);
  assert.match(help.text, /<Message>PreStockIt : SMS de retour en stock/);
  assert.match(help.text, /STOP/);
  const english = await f
    .twilioPost("/f/sms/inbound", inbound("Help"))
    .expect(200);
  assert.match(english.text, /Msg &amp; data rates may apply/);
  // Twilio's own classification wins when Advanced Opt-Out is on.
  await f
    .twilioPost("/f/sms/inbound", inbound("ARRETEZ", { OptOutType: "STOP" }))
    .expect(200);
  assert.equal(d.one(optouts).n, 1);
});

test("an opted-out number is never texted, also when the provider says so", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  f.item("12", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  f.state.mode = "stopped";
  await f.work();
  assert.equal(f.messages()[0].state, "failed");
  assert.equal(f.messages()[0].reason, "opted_out");
  assert.equal(f.d.one(optouts).n, 1);
  assert.deepEqual(f.ledger(), []);
  // A signup that was already waiting when the number stopped.
  f.d.run("delete from sms_optouts");
  await f.subscribe({ id: "12" }).expect(202);
  await f.twilioPost("/f/sms/inbound", {
    AccountSid: account,
    From: phone,
    Body: "STOP",
  });
  f.restock("12");
  f.state.mode = "ok";
  await f.work();
  assert.equal(f.state.posts.length, 1);
});

test("delivery callbacks update the text and correct the bill", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  f.item("12", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  await f.subscribe({ id: "12" }).expect(202);
  f.restock("11");
  f.restock("12");
  await f.work();
  const [first, second] = f.messages();
  const callback = (message, MessageStatus, rest = {}) => ({
    AccountSid: account,
    MessageSid: message.sid,
    MessageStatus,
    To: phone,
    ...rest,
  });
  const path = (message) => "/f/sms/status/" + message.mid;
  await f
    .twilioPost(path(first), callback(first, "delivered"), { key: "wrong" })
    .expect(403);
  assert.equal(f.messages()[0].state, "sent");
  // A signature for one message does not authorize another's URL.
  await request(f.app)
    .post(path(second))
    .type("form")
    .set(
      "X-Twilio-Signature",
      sign(secret, f.env.APP_URL + path(first), callback(first, "delivered")),
    )
    .send(callback(first, "delivered"))
    .expect(403);
  // A valid callback carrying another message's SID changes nothing.
  await f.twilioPost(path(second), callback(first, "delivered")).expect(204);
  assert.equal(f.messages()[1].state, "sent");
  // The callback carries Twilio's documented fields only: no segment
  // count. The create response had none either (num_segments "0").
  assert.deepEqual(
    f.messages().map(({ segments, counted }) => [segments, counted]),
    [
      [1, 0],
      [1, 0],
    ],
  );
  await f.twilioPost(path(first), callback(first, "delivered")).expect(204);
  assert.equal(f.messages()[0].state, "delivered");
  assert.equal(f.state.fetched.length, 0);
  // The worker then reads the message and bills what the carrier counted.
  f.state.records.set(first.sid, { status: "delivered", num_segments: "2" });
  f.state.records.set(second.sid, { status: "sending", num_segments: "0" });
  await f.work();
  assert.deepEqual(f.state.fetched, [first.sid]);
  assert.equal(f.messages()[0].segments, 2);
  assert.equal(f.messages()[0].counted, 1);
  assert.deepEqual(f.ledger(), [
    {
      period: "2026-06",
      country: "US",
      messages: 2,
      segments: 3,
      cost_micros: 75000,
    },
  ]);
  // Repeated and late callbacks do not move a final state or bill again,
  // and a counted text is not read again.
  await f.twilioPost(path(first), callback(first, "delivered")).expect(204);
  await f.twilioPost(path(first), callback(first, "sent")).expect(204);
  await f.work();
  assert.equal(f.messages()[0].state, "delivered");
  assert.equal(f.ledger()[0].cost_micros, 75000);
  assert.deepEqual(f.state.fetched, [first.sid]);
  // Without any callback the count is still asked for, a minute after the
  // send, and again later while the provider has none.
  f.state.now += 61000;
  await f.work();
  assert.deepEqual(f.state.fetched, [first.sid, second.sid]);
  assert.equal(f.messages()[1].counted, 0);
  await f.work();
  assert.equal(f.state.fetched.length, 2, "asked again too soon");
  // A failed text was never sent: the charge is reversed.
  await f
    .twilioPost(
      path(second),
      callback(second, "failed", { ErrorCode: "30008" }),
    )
    .expect(204);
  assert.equal(f.messages()[1].state, "failed");
  assert.equal(f.messages()[1].reason, "carrier_30008");
  assert.deepEqual(f.ledger(), [
    {
      period: "2026-06",
      country: "US",
      messages: 1,
      segments: 2,
      cost_micros: 50000,
    },
  ]);
  await f
    .twilioPost("/f/sms/status/not-a-message", callback(first, "sent"))
    .expect(204);
});

test("a callback confirms a send whose response was lost", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  f.state.mode = "lost";
  await f.work();
  const [message] = f.messages();
  assert.equal(message.state, "uncertain");
  await f
    .twilioPost("/f/sms/status/" + message.mid, {
      AccountSid: account,
      MessageSid: sid(5),
      MessageStatus: "sent",
    })
    .expect(204);
  assert.equal(f.messages()[0].state, "sent");
  assert.equal(f.messages()[0].sid, sid(5));
  assert.equal(f.ledger()[0].messages, 1);
  f.state.mode = "ok";
  f.state.now += 600000;
  await f.work();
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.state.reads.length, 0);
  // The lost send is billed from the provider's record as well.
  assert.deepEqual(f.state.fetched, [sid(5)]);
  assert.equal(f.messages()[0].counted, 1);
});

test("the bill follows the provider's segment count, never a callback field", async (t) => {
  const f = await fixture(t);
  const { state } = f;
  for (const id of ["11", "12", "13"]) f.item(id, 0);
  await f.admin(f.settings).expect(200);
  for (const id of ["11", "12", "13"]) await f.subscribe({ id }).expect(202);
  for (const id of ["11", "12", "13"]) f.restock(id);
  await f.work();
  const [a, b, c] = f.messages();
  assert.equal(f.ledger()[0].segments, 3);
  // A field Twilio does not send is ignored, even on a signed callback.
  await f
    .twilioPost("/f/sms/status/" + a.mid, {
      AccountSid: account,
      MessageSid: a.sid,
      MessageStatus: "sent",
      NumSegments: "9",
    })
    .expect(204);
  assert.equal(f.messages()[0].segments, 1);
  assert.equal(f.ledger()[0].segments, 3);
  // a: three segments. b: the read fails, then no count for a day.
  // c: the provider says it was never sent.
  state.records.set(a.sid, { status: "delivered", num_segments: "3" });
  state.records.set(b.sid, null);
  state.records.set(c.sid, { status: "failed", num_segments: "0" });
  state.now += 61000;
  await f.work();
  assert.deepEqual(
    f.messages().map(({ segments, counted }) => [segments, counted]),
    [
      [3, 1],
      [1, 0],
      [1, 2],
    ],
  );
  assert.deepEqual(f.ledger(), [
    {
      period: "2026-06",
      country: "US",
      messages: 3,
      segments: 5,
      cost_micros: 125000,
    },
  ]);
  const reads = state.fetched.length;
  await f.work();
  assert.equal(state.fetched.length, reads, "backoff not over");
  state.now += day + 1;
  await f.work();
  assert.equal(state.fetched.at(-1), b.sid);
  // Given up: the estimate stands and nothing is read again.
  assert.equal(f.messages()[1].counted, 2);
  await f.work();
  assert.equal(state.fetched.at(-1), b.sid);
  assert.equal(state.fetched.filter((s) => s === b.sid).length, 2);
  assert.equal(f.ledger()[0].segments, 5);
});

test("an uncertain send is looked for through the number's whole history", async (t) => {
  const f = await fixture(t);
  const { state } = f;
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  state.mode = "lost";
  await f.work();
  state.mode = "ok";
  state.now += 180000;
  const old = (n) => ({
    sid: sid(1000 + n),
    body: "An earlier text " + n,
    date_created: new Date(noon - 30 * day).toUTCString(),
    num_segments: "1",
  });
  // The text is on the second page, still queued: it has no date_sent.
  state.listed = Array.from({ length: 200 }, (_, n) => old(n));
  state.pages = [
    [
      old(200),
      {
        sid: sid(88),
        body: state.posts[0].get("Body"),
        date_created: new Date(state.now - 170000).toUTCString(),
        date_sent: null,
        status: "queued",
        num_segments: "0",
      },
    ],
  ];
  await f.work();
  assert.equal(state.posts.length, 1, "sent twice");
  assert.equal(state.reads.length, 2);
  assert.equal(f.messages()[0].state, "sent");
  assert.equal(f.messages()[0].sid, sid(88));
});

test("short links redirect, count clicks and store no buyer identity", async (t) => {
  const f = await fixture(t);
  const { d, app } = f;
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  await f.work();
  const { code } = d.one("select code from sms_links");
  assert.match(
    f.state.posts[0].get("Body"),
    new RegExp("https://app\\.test\\.invalid/f/sms/l/" + code + " "),
  );
  const visit = await request(app)
    .get("/f/sms/l/" + code)
    .set("Cookie", "buyer=1")
    .set("User-Agent", "Phone/1.0")
    .expect(302);
  assert.equal(
    visit.headers.location,
    "https://shop.example.com/products/mug?variant=11",
  );
  assert.equal(visit.headers["referrer-policy"], "no-referrer");
  assert.equal(visit.headers["set-cookie"], undefined);
  await request(app)
    .get("/f/sms/l/" + code)
    .expect(302);
  await request(app)
    .get("/f/sms/l/" + code)
    .set("Sec-Purpose", "prefetch")
    .expect(302);
  // The merchant's storefront domain reaches the same link through the
  // signed app proxy, and only for that shop.
  await request(app)
    .get(f.proxy("/l/" + code))
    .expect(302);
  await request(app)
    .get(f.proxy("/l/" + code, false))
    .expect(401);
  await request(app).get("/f/sms/l/AAAAAAAA").expect(404);
  await request(app)
    .get("/f/sms/l/" + encodeURIComponent("../../x"))
    .expect(404);
  // One shared link per variant: the click table is a counter per day.
  assert.deepEqual(f.all("select * from sms_clicks"), [
    { shop, code, day: "2026-06-15", n: 3 },
  ]);
  const { body } = await f.admin({ action: "load" }).expect(200);
  assert.equal(body.features.sms.clicks, 3);
  // A second buyer of the same variant gets the same link.
  f.item("11", 0);
  f.state.live.clear();
  d.run("delete from sms_messages");
  await f.subscribe().expect(202);
  f.restock();
  await f.work();
  assert.equal(d.one("select count(*) n from sms_links").n, 1);
});

test("a custom link domain must already point at the app", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  const custom = {
    ...f.settings,
    linkMode: "custom",
    linkHost: "go.example.com",
  };
  await f
    .admin({ ...custom, linkHost: "https://go.example.com/x" })
    .expect(200, {
      ok: false,
      reason: "domain_invalid",
    });
  await f.admin({ ...custom, linkHost: "127.0.0.1" }).expect(200, {
    ok: false,
    reason: "domain_invalid",
  });
  f.state.cname = ["elsewhere.example.net"];
  await f.admin(custom).expect(200, {
    ok: false,
    reason: "domain_unverified",
    target: "app.test.invalid",
  });
  assert.equal(f.d.one("select count(*) n from sms_settings").n, 0);
  f.state.cname = ["App.Test.Invalid."];
  await f.admin(custom).expect(200, { ok: true });
  await f.subscribe().expect(202);
  f.restock();
  await f.work();
  assert.match(
    f.state.posts[0].get("Body"),
    / https:\/\/go\.example\.com\/f\/sms\/l\/[A-Za-z0-9]{8} /,
  );
});

test("a paid preorder is confirmed by text only with the buyer's SMS consent", async (t) => {
  const f = await fixture(t);
  const { state, d } = f;
  await f.admin(f.settings).expect(200);
  d.run("insert into plans(shop,plan) values(?,'700')", shop);
  d.run(
    "insert into items(shop,id,title,url,stock,eta) values(?,'21','Lamp','https://shop.example.com/p',0,'2026-09-01')",
    shop,
  );
  const order = (marketingState, plan = "700") => ({
    id: "gid://shopify/Order/1",
    name: "#1001",
    cancelledAt: null,
    customerLocale: "es-MX",
    customer: { defaultPhoneNumber: { phoneNumber: phone, marketingState } },
    lineItems: {
      nodes: [
        {
          currentQuantity: 1,
          sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/" + plan },
          variant: { id: "gid://shopify/ProductVariant/21" },
        },
        {
          currentQuantity: 1,
          sellingPlan: null,
          variant: { id: "gid://shopify/ProductVariant/22" },
        },
      ],
    },
  });
  const paid = (id) => ({
    id,
    admin_graphql_api_id: "gid://shopify/Order/" + id,
  });
  await f.hook("orders/paid", paid(501), false).expect(401);
  assert.equal(d.one("select count(*) n from sms_orders").n, 0);
  // No consent, another app's selling plan, a cancelled order: no text.
  state.orders.set("501", order("NOT_SUBSCRIBED"));
  state.orders.set("502", order("SUBSCRIBED", "999"));
  state.orders.set("503", {
    ...order("SUBSCRIBED"),
    cancelledAt: "2026-06-15T00:00:00Z",
  });
  for (const id of [501, 502, 503])
    await f.hook("orders/paid", paid(id)).expect(200);
  // The webhook stores the order ID and nothing about the buyer.
  assert.deepEqual(
    f.all("select order_id,state from sms_orders order by order_id"),
    [501, 502, 503].map((id) => ({ order_id: String(id), state: "queued" })),
  );
  await f.work();
  assert.equal(state.posts.length, 0);
  assert.equal(
    d.one("select count(*) n from sms_orders where state='queued'").n,
    0,
  );
  state.orders.set("504", order("SUBSCRIBED"));
  await f.hook("orders/paid", paid(504)).expect(200);
  // Shopify delivers the same event again.
  await f.hook("orders/paid", paid(504)).expect(200);
  await f.work();
  await f.hook("orders/paid", paid(504)).expect(200);
  await f.work();
  assert.equal(state.posts.length, 1);
  assert.equal(
    state.posts[0].get("Body"),
    "Démo Store: tu pedido anticipado #1001 esta confirmado. Envio estimado: 1 sept 2026. Responde STOP para darte de baja.",
  );
  const [message] = f.messages();
  assert.equal(message.kind, "confirm");
  assert.equal(message.ref, "504");
  assert.ok(!JSON.stringify(message).includes("1001"));
  assert.equal(f.ledger()[0].messages, 1);
  // Confirmations switched off: later orders are not even queued.
  await f.admin({ ...f.settings, confirm: false }).expect(200);
  await f.hook("orders/paid", paid(505)).expect(200);
  assert.equal(
    d.one("select count(*) n from sms_orders where order_id='505'").n,
    0,
  );
});

test("privacy hooks erase numbers, texts and order records", async (t) => {
  const f = await fixture(t);
  const { d, state } = f;
  await f.admin(f.settings).expect(200);
  f.item("11", 0);
  f.item("12", 0);
  await f.subscribe().expect(202);
  await f.subscribe({ id: "12" }).expect(202);
  f.restock("11");
  await f.work();
  d.run("insert into plans(shop,plan) values(?,'700')", shop);
  state.orders.set("601", {
    id: "gid://shopify/Order/601",
    name: "#2001",
    cancelledAt: null,
    customerLocale: "en",
    customer: {
      defaultPhoneNumber: { phoneNumber: phone, marketingState: "SUBSCRIBED" },
    },
    lineItems: {
      nodes: [
        {
          currentQuantity: 1,
          sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/700" },
          variant: { id: "gid://shopify/ProductVariant/11" },
        },
      ],
    },
  });
  await f
    .hook("orders/paid", { admin_graphql_api_id: "gid://shopify/Order/601" })
    .expect(200);
  await f.work();
  assert.deepEqual(
    f.messages().map((m) => m.kind),
    ["restock", "confirm"],
  );
  assert.equal(d.one("select count(*) n from sms_subs").n, 1);
  // Unsigned requests erase nothing.
  await f
    .hook(
      "customers/redact",
      {
        shop_domain: shop,
        customer: { id: 9, phone },
        orders_to_redact: [601],
      },
      false,
    )
    .expect(401);
  assert.equal(f.messages().length, 2);
  // An order to redact, for a customer whose number Shopify did not send.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 10 },
      orders_to_redact: [601, 601],
    })
    .expect(200);
  assert.deepEqual(
    f.messages().map((m) => m.kind),
    ["restock"],
  );
  assert.equal(d.one("select count(*) n from sms_orders").n, 0);
  assert.equal(d.one("select count(*) n from sms_subs").n, 1);
  // The number: the waiting signup and the sent text both go.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 9, phone: "+1 415-555-0123" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(d.one("select count(*) n from sms_subs").n, 0);
  assert.equal(f.messages().length, 0);
  // Repeating the request is harmless.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 9, phone },
      orders_to_redact: [601],
    })
    .expect(200);
  // The ledger holds totals only and is kept for billing.
  assert.equal(f.ledger()[0].messages, 2);
  await f.subscribe({ id: "12" }).expect(202);
  await f.hook("shop/redact", { shop_domain: shop }).expect(200);
  for (const table of [
    "sms_subs",
    "sms_messages",
    "sms_orders",
    "sms_links",
    "sms_clicks",
    "sms_ledger",
    "sms_settings",
  ])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
});

test("with the flag off the feature is inert but still purges and erases", async (t) => {
  const f = await fixture(t, { flag: "0" });
  const { d, app, state } = f;
  await f.admin(f.settings).expect(400);
  await f.subscribe().expect(404);
  await request(app).get(f.proxy("/config")).expect(404);
  await request(app).get("/f/sms/l/AAAAAAAA").expect(404);
  await f
    .twilioPost("/f/sms/inbound", {
      AccountSid: account,
      From: phone,
      Body: "STOP",
    })
    .expect(404);
  await f
    .hook("orders/paid", { admin_graphql_api_id: "gid://shopify/Order/1" })
    .expect(400);
  const { body } = await f.admin({ action: "load" }).expect(200);
  assert.equal(body.features, undefined);
  // Rows written while the feature was on.
  d.run(
    "insert into sms_settings(shop,enabled,cap_micros,brand,updated) values(?,1,5000000,'Demo',1)",
    shop,
  );
  f.item("11", 3);
  state.live.add("11");
  const sub = (id, tag, created) =>
    d.run(
      "insert into sms_subs(shop,id,tag,phone,locale,country,consent,created) values(?,?,?,?,'en','US','v',?)",
      shop,
      id,
      tag,
      f.v.seal(shop, phone),
      created,
    );
  const text = (mid, updated) =>
    d.run(
      `insert into sms_messages(mid,shop,kind,ref,tag,payload,country,segments,cost_micros,period,state,started,created,updated)
       values(?,?,'restock','11','t',?,'US',1,25000,'2026-01','sent',1,1,?)`,
      mid,
      shop,
      f.v.seal(shop, { phone, body: "x" }),
      updated,
    );
  sub("11", "old", noon - 91 * day);
  sub("11", "new", noon - 89 * day);
  text("old", noon - 31 * day);
  text("new", noon - 29 * day);
  d.run(
    "insert into sms_orders(shop,order_id,state,queued) values(?,'1','done',?),(?,'2','done',?)",
    shop,
    noon - 31 * day,
    shop,
    noon - day,
  );
  d.run(
    "insert into sms_clicks values(?,'c','2025-01-01',4),(?,'c','2026-06-01',2)",
    shop,
    shop,
  );
  d.run(
    "insert into sms_ledger values(?,'2024-01','US',1,1,25000),(?,'2026-05','US',1,1,25000)",
    shop,
    shop,
  );
  await f.work();
  // No tick: the waiting signup was not sent although the item is back.
  assert.equal(state.posts.length, 0);
  assert.deepEqual(
    d.all("select tag from sms_subs").map((r) => r.tag),
    ["new"],
  );
  assert.deepEqual(
    d.all("select mid from sms_messages").map((r) => r.mid),
    ["new"],
  );
  assert.deepEqual(
    d.all("select order_id from sms_orders").map((r) => r.order_id),
    ["2"],
  );
  assert.deepEqual(
    d.all("select day from sms_clicks").map((r) => r.day),
    ["2026-06-01"],
  );
  assert.deepEqual(
    d.all("select period from sms_ledger").map((r) => r.period),
    ["2026-05"],
  );
  // Erasure still runs.
  d.run("update sms_subs set tag=(select tag from sms_subs limit 1)");
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 1 },
      orders_to_redact: [2],
    })
    .expect(200);
  assert.equal(d.one("select count(*) n from sms_orders").n, 0);
});

test("the signup block shows the consent wording the server records", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const block = read("./storefront/sms-signup.liquid");
  for (const wording of Object.values(consentText))
    assert.ok(block.includes(wording));
  assert.ok(block.includes(`data-consent="${consentVersion}"`));
  assert.ok(block.includes('"javascript": "sms.js"'));
  // The consent box is never pre-ticked.
  assert.ok(!/type="checkbox"[^>]*checked/.test(block));
  const source = read("./storefront/sms.js");
  assert.ok(source.includes("/f/sms/subscribe"));
  assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(source));
  JSON.parse(/{% schema %}([\s\S]*){% endschema %}/.exec(block)[1]);
});

// The block cannot ship without a size budget for its script: build.mjs
// enforces one budget per asset and a documented total, both listed in
// extensions/storefront-source/budget.mjs. Until the block is given a budget
// there, the block, its style sheet and its script source stay in
// features/sms/storefront, outside the extension.
test("the signup block is in the extension only with its script inside the budget", async () => {
  const at = (path) => new URL("../../extensions/" + path, import.meta.url);
  const read = (url) => readFileSync(url, "utf8");
  const { budget, total: allowed } = await import(
    at("storefront-source/budget.mjs")
  );
  // The same options and the same sum as build.mjs.
  const { code } = await minify(
    read(new URL("./storefront/sms.js", import.meta.url)),
    {
      ecma: 2022,
      compress: { passes: 2 },
      mangle: { properties: { regex: /^_psi/ } },
      format: { comments: false },
    },
  );
  const others = Object.keys(budget).filter((name) => name !== "sms");
  assert.ok(others.includes("stock"), "budget.mjs no longer lists the scripts");
  const total =
    gzipSync(code + "\n").length +
    others.reduce(
      (sum, name) =>
        sum + gzipSync(read(at("preorder/assets/" + name + ".js"))).length,
      0,
    );
  const shipped = existsSync(at("preorder/blocks/sms-signup.liquid"));
  if (!shipped) {
    // Nothing of the block may be half-installed.
    assert.ok(!existsSync(at("preorder/assets/sms.js")));
    assert.ok(!existsSync(at("preorder/assets/sms.css")));
    return;
  }
  assert.ok(budget.sms, "sms.js has no budget in budget.mjs");
  assert.ok(
    gzipSync(code + "\n").length <= budget.sms.gzip,
    "sms.js exceeds its compressed budget",
  );
  assert.ok(total <= allowed, "storefront scripts exceed the total: " + total);
  const block = read(at("preorder/blocks/sms-signup.liquid"));
  const schema = JSON.parse(
    /{% schema %}([\s\S]*){% endschema %}/.exec(block)[1],
  );
  // Every asset the block names exists, and the script is a built one.
  for (const asset of [schema.javascript, schema.stylesheet])
    assert.ok(existsSync(at("preorder/assets/" + asset)), asset);
  assert.ok(/"sms"/.test(names[1]), "build.mjs does not build sms.js");
  assert.equal(read(at("preorder/assets/sms.js")), code + "\n");
});

test("config views and link taps never use up the signup budget", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  await f.work();
  const { code } = f.d.one("select code from sms_links");
  f.item("12", 0);
  assert.ok(proxyLimits.config >= 1000 && proxyLimits.link >= 1000);
  // More product page views in a minute than the signup budget allows.
  for (let n = 0; n < proxyLimits.subscribe + 5; n++) {
    const response = await request(f.app).get(f.proxy("/config")).expect(200);
    assert.equal(response.headers["cache-control"], "public, max-age=60");
  }
  await request(f.app)
    .get(f.proxy("/l/" + code))
    .expect(302);
  await f.subscribe({ id: "12" }).expect(202);
  // A burst of taps on the branded link: every one lands and is counted.
  for (let n = 0; n < proxyLimits.subscribe + 5; n++)
    await request(f.app)
      .get(f.proxy("/l/" + code))
      .expect(302);
  assert.equal(
    f.d.one("select sum(n) n from sms_clicks").n,
    proxyLimits.subscribe + 6,
  );
  await f.subscribe({ id: "12" }).expect(202);
  // The signup route keeps its own limit, and exhausting it leaves the
  // other two answering.
  let refused = 0;
  for (let n = 0; n < proxyLimits.subscribe; n++)
    if ((await f.subscribe({ id: "12" })).status === 429) refused++;
  assert.equal(refused, 3);
  await request(f.app).get(f.proxy("/config")).expect(200);
  await request(f.app)
    .get(f.proxy("/l/" + code))
    .expect(302);
});

test("an opt-out lasts until START, and a replayed START cannot undo a later STOP", async (t) => {
  const f = await fixture(t);
  const { state, d } = f;
  f.item("11", 0);
  f.item("12", 0);
  await f.admin(f.settings).expect(200);
  const inbound = (Body, n) => ({
    AccountSid: account,
    From: phone,
    To: "+18005550100",
    Body,
    ...(n ? { MessageSid: sid(n) } : {}),
  });
  const optedOut = () => d.one(optouts).n === 1;
  // A text that is waiting for a retry when the buyer stops is withdrawn
  // at once: nothing more is sent for it.
  await f.subscribe().expect(202);
  f.restock();
  state.mode = "throttle";
  await f.work();
  assert.equal(f.messages()[0].state, "retry");
  await f.twilioPost("/f/sms/inbound", inbound("STOP", 901)).expect(200);
  assert.equal(f.messages()[0].state, "failed");
  assert.equal(f.messages()[0].reason, "opted_out");
  state.mode = "ok";
  state.now += 3600000;
  await f.work();
  assert.equal(state.posts.length, 1, "only the throttled attempt");
  // Weeks later the opt-out still holds: a new signup is not stored and
  // nothing is sent.
  state.now += 60 * day;
  await f.subscribe({ id: "12" }).expect(202, { accepted: true });
  f.restock("12");
  await f.work();
  await f.work();
  assert.equal(state.posts.length, 1);
  assert.equal(d.one("select count(*) n from sms_subs").n, 0);
  assert.ok(optedOut());
  // START lifts it, a later STOP sets it again.
  await f.twilioPost("/f/sms/inbound", inbound("START", 902)).expect(200);
  assert.ok(!optedOut());
  await f.twilioPost("/f/sms/inbound", inbound("STOP", 903)).expect(200);
  assert.ok(optedOut());
  // The same signed START again (a replay of a captured request) and a
  // START without a message ID change nothing.
  await f.twilioPost("/f/sms/inbound", inbound("START", 902)).expect(200);
  await f.twilioPost("/f/sms/inbound", inbound("START")).expect(200);
  assert.ok(optedOut());
  // A replayed STOP is harmless, and only a new START lifts the opt-out.
  await f.twilioPost("/f/sms/inbound", inbound("STOP", 903)).expect(200);
  assert.ok(optedOut());
  await f.twilioPost("/f/sms/inbound", inbound("UNSTOP", 904)).expect(200);
  assert.ok(!optedOut());
  // The replay record holds no number and no message ID in the clear.
  const seen = JSON.stringify(
    f.all("select * from sms_optouts where tag like 'start:%'"),
  );
  assert.equal(JSON.parse(seen).length, 2);
  assert.ok(!seen.includes(digits) && !seen.includes(sid(902)));
});

test("a text outside the 7-bit alphabet is metered at its UCS-2 segment count", async (t) => {
  const f = await fixture(t);
  f.item("11", 0, "日本語マグカップ");
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  await f.work();
  const [message] = f.messages();
  const { body } = f.v.open(shop, message.payload);
  assert.match(body, /日本語/);
  // Longer than 70 UTF-16 units, so two segments of 67, not one of 160.
  assert.ok(body.length > 70 && body.length <= 134);
  assert.equal(message.segments, 2);
  assert.equal(message.cost_micros, 50000);
  assert.deepEqual(f.ledger(), [
    {
      period: "2026-06",
      country: "US",
      messages: 1,
      segments: 2,
      cost_micros: 50000,
    },
  ]);
});

test("provider credentials stay out of logs, stored rows and the dashboard", async (t) => {
  const f = await fixture(t);
  f.item("11", 0);
  await f.admin(f.settings).expect(200);
  await f.subscribe().expect(202);
  f.restock();
  f.state.mode = "auth";
  let view;
  const output = await logged(t, async () => {
    await f.work();
    view = (await f.admin({ action: "load" }).expect(200)).body;
    await f
      .twilioPost(
        "/f/sms/inbound",
        { AccountSid: account, Body: "x" },
        {
          key: "wrong",
        },
      )
      .expect(403);
  });
  assert.equal(view.features.sms.providerFault, true);
  const stored = JSON.stringify(
    [
      "sms_settings",
      "sms_messages",
      "sms_subs",
      "sms_ledger",
      "sms_optouts",
    ].map((table) => f.all("select * from " + table)),
  );
  for (const text of [output, JSON.stringify(view), stored]) {
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes(service));
    assert.ok(
      !text.includes(Buffer.from(account + ":" + secret).toString("base64")),
    );
  }
});
