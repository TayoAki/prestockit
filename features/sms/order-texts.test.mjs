// Order texts: the confirmation with the ship date and the cancel link, and
// the delay notice text, which exist only with FEATURE_SMS and
// FEATURE_ORDER_MAIL both on (order-texts.js). Nothing here reaches the
// network: Twilio and Shopify are fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { createSms } from "./index.js";
import { sign } from "./twilio.js";
import { countSegments } from "./segments.js";
import { delayText, orderConfirmText } from "./order-messages.js";
import { settle } from "./order-texts.js";

const shop = "demo.myshopify.com";
const account = "AC" + "a".repeat(32);
const service = "MG" + "b".repeat(32);
const secret = "twilio-auth-token-fixture";
const phone = "+14155550123";
const day = 86400000;
// 17:00 UTC tomorrow: midday in New York, morning in Los Angeles, inside
// the US window in summer and winter. Ahead of the real clock, because the
// built-in purge (which reads the real clock) deletes old delay notices.
const noon = (Math.floor(Date.now() / day) + 1) * day + 17 * 3600000;
const loaded = await loadFeatures(new URL("..", import.meta.url));
const manage = (id) => "https://app.test.invalid/f/cancellation/m/page-" + id;

// link: "stub" answers a fixed manage page per order, "none" answers as if
// the cancellation feature were off, "real" uses the cancellation feature.
async function fixture(t, { mail = "1", link = "stub", extra = {} } = {}) {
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
    FEATURE_SMS: "1",
    FEATURE_ORDER_MAIL: mail,
    ...extra,
  };
  const state = { now: noon, posts: [], counter: 0, orders: new Map() };
  const transport = async (url, options) => {
    assert.equal(new URL(url).hostname, "api.twilio.com");
    if (options.method === "GET") {
      const one = /\/Messages\/(SM[0-9a-f]{32})\.json$/.exec(
        new URL(url).pathname,
      );
      return Response.json(
        one
          ? { sid: one[1], status: "sent", num_segments: "2" }
          : { messages: [], next_page_uri: null },
      );
    }
    state.posts.push(new URLSearchParams(options.body));
    return Response.json(
      {
        sid: "SM" + String(++state.counter).padStart(32, "0"),
        status: "accepted",
        num_segments: "0",
      },
      { status: 201 },
    );
  };
  const feature = createSms({
    transport,
    clock: () => state.now,
    resolve: async () => [],
    ...(link === "real"
      ? {}
      : {
          manage: async (host, s, id) => (link === "stub" ? manage(id) : null),
        }),
  });
  const features = loaded
    .filter(({ name }) =>
      ["sms", ...(link === "real" ? ["cancellation"] : [])].includes(name),
    )
    .map((item) => (item.name === "sms" ? { ...item, feature } : item));
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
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
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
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
          name: "Demo Store",
          primaryDomain: { host: "shop.example.com" },
        },
      });
    if (/SmsOrder/.test(query))
      return data({
        order: state.orders.get(variables.id.split("/").pop()) ?? null,
      });
    if (/productVariants/.test(query))
      return data({
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      });
    // Other features in the build read nothing this test cares about.
    return data({});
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
  d.run("insert into plans(shop,plan) values(?,'700')", shop);
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer owner").send(body);
  const settings = {
    action: "smsSave",
    enabled: true,
    restock: true,
    confirm: true,
    capUsd: 5,
    linkMode: "app",
  };
  const hook = (topic, id) =>
    request(app)
      .post("/hooks")
      .set("Content-Type", "application/json")
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Event-Id", "event-" + Math.random())
      .set("x-fixture", "signed")
      .send(
        JSON.stringify({
          id,
          admin_graphql_api_id: "gid://shopify/Order/" + id,
        }),
      );
  // One order as Shopify answers SmsOrder. ships: the selling plan dates.
  const order = (id, options = {}) => {
    const value = {
      id: "gid://shopify/Order/" + id,
      name: options.name ?? "#" + id,
      cancelledAt: options.cancelledAt ?? null,
      customerLocale: options.locale ?? "en",
      customer: {
        defaultPhoneNumber: {
          phoneNumber: options.phone ?? phone,
          marketingState: options.consent ?? "SUBSCRIBED",
        },
      },
      lineItems: {
        nodes: (options.ships ?? ["2031-03-01"]).map((date, index) => ({
          currentQuantity: 1,
          sellingPlan: {
            sellingPlanId: "gid://shopify/SellingPlan/700",
            name: date ? "Preorder · ships " + date : "Renamed plan",
          },
          variant: { id: "gid://shopify/ProductVariant/2" + index },
        })),
      },
    };
    state.orders.set(String(id), value);
    return value;
  };
  // A delay notice as delays.js leaves it once its email was accepted.
  let serial = 0;
  const delay = (id, options = {}) => {
    const key = "notice" + String(++serial).padStart(4, "0");
    d.run(
      "insert into delays(shop,key,payload,created,state) values(?,?,null,?,?)",
      shop,
      key,
      options.created ?? state.now,
      options.state ?? "accepted",
    );
    d.run(
      "insert into delay_context(shop,key,group_tag,revision_ms,order_ref) values(?,?,?,?,?)",
      shop,
      key,
      options.group ?? "group-" + id,
      options.when ?? Date.UTC(2031, 3, 9, 12),
      v.seal(shop, "gid://shopify/Order/" + id),
    );
    return key;
  };
  const all = (query, ...values) =>
    d.all(query, ...values).map((row) => ({ ...row }));
  const bodies = () => state.posts.map((post) => post.get("Body"));
  const twilioPost = (path, params) =>
    request(app)
      .post(path)
      .type("form")
      .set("X-Twilio-Signature", sign(secret, env.APP_URL + path, params))
      .send(params);
  return {
    env,
    state,
    app,
    d,
    v,
    work,
    admin,
    settings,
    hook,
    order,
    delay,
    all,
    bodies,
    twilioPost,
  };
}
const codeOf = (body) => /\/c\/([A-Za-z0-9]{16})(?= )/.exec(body)?.[1];

test("the order texts are worded in three languages and stay short", () => {
  const link = "https://app.test.invalid/f/sms/c/AbCdEfGh12345678";
  const input = { brand: "Demo", name: "#1001", dates: ["2031-03-01"] };
  assert.equal(
    orderConfirmText("en-US", { ...input, cancel: link }),
    `Demo: your preorder #1001 is confirmed. Estimated shipping: Mar 1, 2031. Manage or cancel: ${link} Reply STOP to opt out.`,
  );
  assert.equal(
    orderConfirmText("fr", { ...input, cancel: link }),
    `Demo : votre précommande #1001 est confirmée. Expédition estimée : 1 mars 2031. Gérer ou annuler : ${link} Répondez STOP pour vous désabonner.`,
  );
  assert.equal(
    orderConfirmText("es-MX", { ...input, cancel: link }),
    `Demo: tu pedido anticipado #1001 esta confirmado. Envio estimado: 1 mar 2031. Gestionar o cancelar: ${link} Responde STOP para darte de baja.`,
  );
  // Several ship dates are a range, an unknown language is English, and
  // anything but a plain https link is left out.
  assert.equal(
    orderConfirmText("de", {
      ...input,
      dates: ["2031-04-09", "2031-03-01", "2031-03-01", "soon"],
      cancel: "javascript:alert(1)",
    }),
    "Demo: your preorder #1001 is confirmed. Estimated shipping: Mar 1, 2031 - Apr 9, 2031. Reply STOP to opt out.",
  );
  assert.equal(
    orderConfirmText("en", { ...input, dates: [], cancel: null }),
    "Demo: your preorder #1001 is confirmed. Reply STOP to opt out.",
  );
  assert.equal(
    delayText("en", { ...input, when: "2031-04-09", cancel: link }),
    `Demo: your preorder #1001 is delayed. New estimated shipping: Apr 9, 2031. Manage or cancel: ${link} Reply STOP to opt out.`,
  );
  assert.equal(
    delayText("fr-CA", { ...input, when: "2031-04-09", cancel: null }),
    "Demo : votre précommande #1001 est retardée. Nouvelle expédition estimée : 9 avr. 2031. Répondez STOP pour vous désabonner.",
  );
  assert.equal(
    delayText("es", { ...input, when: "2031-04-09", cancel: null }),
    "Demo: tu pedido anticipado #1001 se retrasa. Nuevo envio estimado: 9 abr 2031. Responde STOP para darte de baja.",
  );
  // No date, no delay text.
  assert.equal(delayText("en", { ...input, when: "later" }), null);
  // Every text is plain GSM-7 and at most two segments with a long link.
  for (const locale of ["en", "fr", "es"])
    for (const body of [
      orderConfirmText(locale, { ...input, cancel: link }),
      delayText(locale, { ...input, when: "2031-04-09", cancel: link }),
    ])
      assert.ok(countSegments(body) <= 2, body);
});

test("with order mail on, the confirmation carries the ship date and a short cancel link, once per order", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  f.order(701, { locale: "es-MX" });
  await f.hook("orders/paid", 701).expect(200);
  await f.hook("orders/paid", 701).expect(200);
  await f.work();
  await f.hook("orders/paid", 701).expect(200);
  await f.work();
  assert.equal(f.state.posts.length, 1);
  const [body] = f.bodies();
  const code = codeOf(body);
  assert.ok(code);
  assert.equal(
    body,
    `Demo Store: tu pedido anticipado #701 esta confirmado. Envio estimado: 1 mar 2031. Gestionar o cancelar: https://app.test.invalid/f/sms/c/${code} Responde STOP para darte de baja.`,
  );
  assert.equal(f.state.posts[0].get("To"), phone);
  // Intent, ledger and one confirmation per order.
  const [message] = f.all("select * from sms_messages");
  assert.equal(message.kind, "confirm");
  assert.equal(message.ref, "701");
  assert.equal(message.state, "sent");
  assert.ok(!JSON.stringify(message).includes(code));
  assert.deepEqual(f.all("select messages,segments from sms_ledger"), [
    { messages: 1, segments: countSegments(body) },
  ]);
  // The short link opens the buyer's manage page and counts nothing.
  await request(f.app)
    .get("/f/sms/c/" + code)
    .expect(302)
    .expect("Location", manage("701"))
    .expect("Cache-Control", "no-store")
    .expect("Referrer-Policy", "no-referrer");
  await request(f.app)
    .get("/proxy/f/sms/c/" + code + "?shop=" + shop + "&signature=good")
    .expect(302)
    .expect("Location", manage("701"));
  await request(f.app)
    .get("/proxy/f/sms/c/" + code + "?shop=" + shop)
    .expect((res) => assert.notEqual(res.status, 302));
  await request(f.app)
    .get("/proxy/f/sms/c/" + code + "?shop=other.myshopify.com&signature=good")
    .expect((res) => assert.notEqual(res.status, 302));
  await request(f.app).get("/f/sms/c/AAAAAAAAAAAAAAAA").expect(404);
  await request(f.app).get("/f/sms/c/short").expect(404);
  assert.equal(f.d.one("select count(*) n from sms_clicks").n, 0);
  // A second text for the same order reuses the link.
  assert.equal(f.d.one("select count(*) n from sms_order_links").n, 1);
});

test("the link follows the merchant's link domain, and without a manage page the text has none", async (t) => {
  const f = await fixture(t);
  await f.admin({ ...f.settings, linkMode: "storefront" }).expect(200);
  f.order(702, { ships: ["2031-03-01", "2031-05-20"] });
  await f.hook("orders/paid", 702).expect(200);
  await f.work();
  assert.match(
    f.bodies()[0],
    /^Demo Store: your preorder #702 is confirmed\. Estimated shipping: Mar 1, 2031 - May 20, 2031\. Manage or cancel: https:\/\/shop\.example\.com\/apps\/stock-options\/f\/sms\/c\/[A-Za-z0-9]{16} Reply STOP to opt out\.$/,
  );
  const g = await fixture(t, { link: "none" });
  await g.admin(g.settings).expect(200);
  // A renamed selling plan: the date falls back to the product's own.
  g.d.run(
    "insert into items(shop,id,title,url,stock,eta) values(?,'20','Lamp','https://shop.example.com/p',0,'2026-09-01')",
    shop,
  );
  g.order(703, { ships: [null] });
  await g.hook("orders/paid", 703).expect(200);
  await g.work();
  assert.deepEqual(g.bodies(), [
    "Demo Store: your preorder #703 is confirmed. Estimated shipping: Sep 1, 2026. Reply STOP to opt out.",
  ]);
  assert.equal(g.d.one("select count(*) n from sms_order_links").n, 0);
});

test("an order not paid at checkout is confirmed after the settling wait, and a paid event makes it due", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  f.order(711);
  f.order(712);
  await f.hook("orders/create", 711).expect(200);
  await f.hook("orders/create", 712).expect(200);
  await f.hook("orders/create", 712).expect(200);
  assert.deepEqual(f.all("select order_id,retry-queued wait from sms_orders"), [
    { order_id: "711", wait: settle },
    { order_id: "712", wait: settle },
  ]);
  await f.work();
  assert.equal(f.state.posts.length, 0);
  // Paid: due at once. The other order waits out the settling time.
  await f.hook("orders/paid", 712).expect(200);
  await f.work();
  assert.equal(f.state.posts.length, 1);
  assert.match(f.bodies()[0], /#712/);
  f.state.now += settle;
  await f.work();
  await f.hook("orders/paid", 711).expect(200);
  await f.hook("orders/create", 711).expect(200);
  await f.work();
  assert.deepEqual(
    f.bodies().map((body) => /#\d+/.exec(body)[0]),
    ["#712", "#711"],
  );
  assert.deepEqual(
    f.all("select ref from sms_messages order by ref").map((r) => r.ref),
    ["711", "712"],
  );
});

test("no order text without Shopify SMS consent, after STOP, to an unpriced country or with confirmations off", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  f.order(721, { consent: "NOT_SUBSCRIBED" });
  f.order(722, { consent: "PENDING" });
  f.order(723, { phone: "+447700900123" });
  f.order(724, { cancelledAt: "2026-06-15T00:00:00Z" });
  for (const id of [721, 722, 723, 724]) {
    await f.hook("orders/create", id).expect(200);
    await f.hook("orders/paid", id).expect(200);
    f.delay(id);
  }
  await f.work();
  await f.work();
  assert.equal(f.state.posts.length, 0);
  assert.equal(f.d.one("select count(*) n from sms_messages").n, 0);
  assert.equal(
    f.d.one("select count(*) n from sms_delay_texts where state='queued'").n,
    0,
  );
  // STOP from the buyer's phone: neither text is sent afterwards.
  const stop = {
    AccountSid: account,
    From: phone,
    Body: "STOP",
    MessageSid: "SM" + "9".repeat(32),
  };
  await f.twilioPost("/f/sms/inbound", stop).expect(200);
  f.order(725);
  await f.hook("orders/paid", 725).expect(200);
  f.delay(725);
  await f.work();
  await f.work();
  assert.equal(f.state.posts.length, 0);
  // Confirmations switched off by the merchant: nothing is queued or sent.
  const g = await fixture(t);
  await g.admin({ ...g.settings, confirm: false }).expect(200);
  g.order(726);
  await g.hook("orders/create", 726).expect(200);
  g.delay(726);
  await g.work();
  assert.equal(g.d.one("select count(*) n from sms_orders").n, 0);
  assert.equal(g.d.one("select count(*) n from sms_delay_texts").n, 0);
  assert.equal(g.state.posts.length, 0);
});

test("a moved ship date is texted once per notice, in the buyer's language, and metered", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  f.order(731, { locale: "fr-CA", name: "#1031" });
  const key = f.delay(731);
  // A notice whose email is not accepted yet is not texted.
  f.order(732);
  const waiting = f.delay(732, { state: "pending" });
  await f.work();
  await f.work();
  assert.equal(f.state.posts.length, 1);
  const [body] = f.bodies();
  const code = codeOf(body);
  assert.equal(
    body,
    `Demo Store : votre précommande #1031 est retardée. Nouvelle expédition estimée : 9 avr. 2031. Gérer ou annuler : https://app.test.invalid/f/sms/c/${code} Répondez STOP pour vous désabonner.`,
  );
  await request(f.app)
    .get("/f/sms/c/" + code)
    .expect(302)
    .expect("Location", manage("731"));
  const [message] = f.all("select * from sms_messages");
  assert.equal(message.kind, "confirm");
  assert.equal(message.ref, "delay:" + key);
  assert.equal(message.state, "sent");
  // Sealed: no number, order name or link in the row.
  for (const secretValue of [phone, "1031", code])
    assert.ok(!JSON.stringify(message).includes(secretValue));
  assert.deepEqual(f.all("select key,order_id,state from sms_delay_texts"), [
    { key, order_id: "731", state: "done" },
  ]);
  assert.deepEqual(f.all("select messages,segments from sms_ledger"), [
    { messages: 1, segments: countSegments(body) },
  ]);
  // Its email is accepted later: one more text, and a second date for the
  // first order is a new notice with its own text.
  f.d.run("update delays set state='accepted' where key=?", waiting);
  f.state.now += 60000;
  const second = f.delay(731, { when: Date.UTC(2031, 4, 20, 12) });
  await f.work();
  await f.work();
  assert.equal(f.state.posts.length, 3);
  assert.deepEqual(
    f
      .all("select ref from sms_messages order by ref")
      .map((row) => row.ref)
      .sort(),
    ["delay:" + key, "delay:" + second, "delay:" + waiting].sort(),
  );
  assert.match(f.bodies().at(-1), /20 mai 2031/);
  assert.equal(f.d.one("select messages n from sms_ledger").n, 3);
  // The provider's segment count becomes the bill, and the other features
  // hear about each text once.
  f.state.now += 120000;
  await f.work();
  assert.equal(f.d.one("select segments n from sms_ledger").n, 6);
});

test("a delay text waits for quiet hours and the budget, and is dropped when it is no longer news", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  // The middle of the night in New York.
  f.state.now = noon + 14 * 3600000;
  await f.admin(f.settings).expect(200);
  f.order(741);
  f.delay(741);
  await f.work();
  assert.equal(f.state.posts.length, 0);
  const held = f.d.one("select retry,state from sms_delay_texts");
  assert.equal(held.state, "queued");
  assert.ok(held.retry > f.state.now);
  f.state.now = held.retry;
  await f.work();
  assert.equal(f.state.posts.length, 1);

  // A notice from before order texts were switched on, one replaced by a
  // newer date, one whose date has passed and one that waited over a day.
  const g = await fixture(t);
  for (const id of [751, 752, 753, 754]) g.order(id);
  g.delay(751, { created: noon - 3600000 });
  await g.admin(g.settings).expect(200);
  g.delay(752, { group: "same" });
  g.delay(752, { group: "same", state: "pending" });
  g.delay(753, { when: noon - 1 });
  await g.work();
  assert.equal(g.state.posts.length, 0);
  assert.deepEqual(
    g.all("select state,count(*) n from sms_delay_texts group by state"),
    [{ state: "done", n: 2 }],
  );
  // Budget used up: held, then too old.
  await g.admin({ ...g.settings, capUsd: 0.01 }).expect(200);
  g.delay(754);
  await g.work();
  assert.equal(g.state.posts.length, 0);
  assert.equal(
    g.d.one("select count(*) n from sms_delay_texts where state='queued'").n,
    1,
  );
  g.state.now += day + 3600000;
  await g.work();
  assert.equal(g.state.posts.length, 0);
  assert.equal(
    g.d.one("select count(*) n from sms_delay_texts where state='queued'").n,
    0,
  );
});

test("with order mail off the texts are the earlier ones: no link, no orders/create, no delay text", async (t) => {
  const f = await fixture(t, { mail: "0" });
  await f.admin(f.settings).expect(200);
  f.d.run(
    "insert into items(shop,id,title,url,stock,eta) values(?,'20','Lamp','https://shop.example.com/p',0,'2026-09-01')",
    shop,
  );
  f.order(761);
  f.order(762);
  await f.hook("orders/create", 762);
  f.delay(761);
  await f.hook("orders/paid", 761).expect(200);
  await f.work();
  await f.work();
  assert.deepEqual(f.bodies(), [
    "Demo Store: your preorder #761 is confirmed. Estimated shipping: Sep 1, 2026. Reply STOP to opt out.",
  ]);
  assert.deepEqual(f.all("select order_id from sms_orders"), [
    { order_id: "761" },
  ]);
  assert.equal(f.d.one("select count(*) n from sms_delay_texts").n, 0);
  assert.equal(f.d.one("select count(*) n from sms_order_links").n, 0);
  // A link issued while the flag was on does not open with it off.
  f.d.run(
    "insert into sms_order_links(code,shop,order_id,created) values('AbCdEfGh12345678',?,'761',?)",
    shop,
    noon,
  );
  await request(f.app).get("/f/sms/c/AbCdEfGh12345678").expect(404);
  const load = await f.admin({ action: "load" }).expect(200);
  assert.equal(load.body.features.sms.orderTexts, false);
  const on = await fixture(t);
  assert.equal(
    (await on.admin({ action: "load" }).expect(200)).body.features.sms
      .orderTexts,
    true,
  );
});

test("erasing an order removes its link, notice rows and texts, and old rows expire", async (t) => {
  const f = await fixture(t);
  await f.admin(f.settings).expect(200);
  f.order(771);
  f.order(772);
  await f.hook("orders/paid", 771).expect(200);
  f.delay(771);
  await f.hook("orders/paid", 772).expect(200);
  f.delay(772);
  await f.work();
  await f.work();
  assert.equal(f.state.posts.length, 4);
  await request(f.app)
    .post("/hooks")
    .set("Content-Type", "application/json")
    .set("X-Shopify-Topic", "customers/redact")
    .set("X-Shopify-Shop-Domain", shop)
    .set("X-Shopify-Event-Id", "erase-1")
    .set("x-fixture", "signed")
    .send(
      JSON.stringify({
        shop_domain: shop,
        customer: { id: 7, email: "buyer@example.test" },
        orders_to_redact: [771],
      }),
    )
    .expect(200);
  assert.deepEqual(f.all("select order_id from sms_order_links"), [
    { order_id: "772" },
  ]);
  assert.deepEqual(f.all("select order_id from sms_delay_texts"), [
    { order_id: "772" },
  ]);
  assert.deepEqual(
    f
      .all("select ref from sms_messages")
      .map((row) => row.ref.replace(/^delay:.*/, "delay"))
      .sort(),
    ["772", "delay"],
  );
  // Retention, also with the feature switched off: notice rows 30 days,
  // links 400 days. The purge runs on the first worker pass.
  const g = await fixture(t, { extra: { FEATURE_SMS: "0" } });
  for (const [key, age] of [
    ["old", 31],
    ["new", 29],
  ])
    g.d.run(
      "insert into sms_delay_texts(shop,key,order_id,state,queued) values(?,?,'1','done',?)",
      shop,
      key,
      noon - age * day,
    );
  for (const [code, age] of [
    ["A".repeat(16), 401],
    ["B".repeat(16), 399],
  ])
    g.d.run(
      "insert into sms_order_links(code,shop,order_id,created) values(?,?,?,?)",
      code,
      shop,
      code,
      noon - age * day,
    );
  await g.work();
  assert.deepEqual(g.all("select key from sms_delay_texts"), [{ key: "new" }]);
  assert.deepEqual(g.all("select code from sms_order_links"), [
    { code: "B".repeat(16) },
  ]);
});

test("with the cancellation feature on, the short link leads to the buyer's signed manage page", async (t) => {
  const f = await fixture(t, {
    link: "real",
    extra: { FEATURE_CANCELLATION: "1" },
  });
  await f.admin(f.settings).expect(200);
  f.order(781);
  await f.hook("orders/paid", 781).expect(200);
  await f.work();
  assert.equal(f.state.posts.length, 1);
  const code = codeOf(f.bodies()[0]);
  assert.ok(code);
  const res = await request(f.app)
    .get("/f/sms/c/" + code)
    .expect(302);
  assert.match(
    res.headers.location,
    /^https:\/\/app\.test\.invalid\/f\/cancellation\/m\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/,
  );
  assert.deepEqual(f.all("select order_id from cancellation_links"), [
    { order_id: "781" },
  ]);
  // Cancellation switched off: no link in the text.
  const g = await fixture(t, { link: "real" });
  await g.admin(g.settings).expect(200);
  g.order(782);
  await g.hook("orders/paid", 782).expect(200);
  await g.work();
  assert.deepEqual(g.bodies(), [
    "Demo Store: your preorder #782 is confirmed. Estimated shipping: Mar 1, 2031. Reply STOP to opt out.",
  ]);
});

test("the panel names the cancel link and delay notices only when order texts are on", (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const view = {
    owner: true,
    configured: true,
    enabled: true,
    restock: true,
    confirm: true,
    brand: "Demo",
    capUsd: 5,
    linkMode: "app",
    linkHost: "",
    appHost: "app.test.invalid",
    prices: [],
    period: "2026-06",
    usage: [],
    spentUsd: 0,
    warning: null,
    providerFault: false,
    waiting: 0,
    sent: 0,
    delivered: 0,
    undelivered: 0,
    clicks: 0,
  };
  const label = (language, orderTexts) => {
    const w = new JSDOM("<main id=cards></main>" + html, {
      runScripts: "outside-only",
    }).window;
    t.after(() => w.close());
    Object.defineProperty(w.navigator, "language", { value: language });
    w.eval(w.document.querySelector("script").textContent);
    w.psFeatures.sms(
      w.document.getElementById("cards"),
      { ...view, orderTexts },
      {},
      async () => ({}),
      async () => {},
    );
    return w.document.getElementById("smsConfirmLabel").textContent;
  };
  assert.match(
    label("en", true),
    /cancel link, and a notice when the ship date moves/,
  );
  assert.match(
    label("fr", true),
    /lien d’annulation.*date d’expédition change/,
  );
  assert.match(label("es", true), /enlace de cancelación.*fecha de envío/);
  assert.doesNotMatch(label("en", false), /cancel link|ship date/);
});
