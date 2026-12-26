import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { database, vault } from "../../db.js";
import {
  migrateKit,
  sendMail,
  signLink,
  verifyLink,
} from "../../feature-kit.js";
import {
  confirmAvailability,
  notifications,
  recipientDigest,
} from "../../alerts.js";
import { catalogLevels } from "../../inventory.js";
import feature, {
  applyGroups,
  applyLocationHolds,
  join,
  lease,
  measure,
  productState,
} from "./index.js";

const shop = "demo.myshopify.com";
const hour = 3600000;
const day = 24 * hour;
const product = "gid://shopify/Product/900";

// One in-memory database, a fake Shopify reader and a fake mail provider.
// Nothing here reaches the network.
function world() {
  const env = {
    NODE_ENV: "production",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "Shop <alerts@example.test>",
  };
  const d = database(":memory:", [migrateKit, feature.migrate]);
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run("insert into stores(shop) values(?)", shop);
  const state = {
    sent: [],
    keys: [],
    replies: [],
    queries: [],
    levels: {},
    online: {},
    products: {},
  };
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    state.keys.push(init.headers["Idempotency-Key"]);
    const reply = state.replies.shift();
    if (reply === "throw") throw Error("socket closed");
    if (reply) return new Response("{}", { status: reply });
    state.sent.push(JSON.parse(init.body));
    return Response.json({ id: "message-" + state.sent.length });
  };
  const g = async (query, variables) => {
    state.queries.push(query);
    if (query === catalogLevels) {
      const id = variables.id.split("/").pop();
      if (!state.levels[id]) return { productVariant: null };
      return {
        productVariant: {
          id: variables.id,
          sellableOnlineQuantity: state.online[id] ?? 0,
          product: { id: product },
          inventoryItem: {
            id: "gid://shopify/InventoryItem/" + id,
            tracked: true,
            inventoryLevels: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(state.levels[id]).map(
                ([location, available]) => ({
                  location: { id: "gid://shopify/Location/" + location },
                  quantities: [
                    { name: "available", quantity: available },
                    { name: "incoming", quantity: 0 },
                    { name: "committed", quantity: 0 },
                  ],
                }),
              ),
            },
          },
        },
      };
    }
    if (query === confirmAvailability)
      return {
        nodes: variables.ids.map((gid) => ({
          id: gid,
          sellableOnlineQuantity: state.online[gid.split("/").pop()] ?? 0,
          inventoryItem: { tracked: true },
          product: {
            status: "ACTIVE",
            requiresSellingPlan: false,
            onlineStoreUrl: "https://demo.example/products/shirt",
            publishedAt: null,
          },
        })),
      };
    if (query === productState)
      return {
        nodes: variables.ids.map(
          (gid) => state.products[gid.split("/").pop()] ?? null,
        ),
      };
    if (/locations\(/.test(query)) throw Error("ACCESS_DENIED");
    throw Error("Unexpected Shopify request");
  };
  const ctx = (extra = {}) => ({
    feature: "alert-triggers",
    d,
    v,
    env,
    shop,
    now: Date.now(),
    g,
    mail: {
      send: (target, mail) =>
        sendMail(d, env, target, "alert-triggers", mail, deliver),
    },
    token: {
      sign: (parts) => signLink(env, "alert-triggers", parts),
      verify: (parts, signature) =>
        verifyLink(env, "alert-triggers", parts, signature),
    },
    permitted: () => true,
    staff: { canEdit: true },
    ...extra,
  });
  const item = (id, stock, title = "Shirt - " + id) => {
    state.online[id] = stock;
    d.run(
      `insert into items(shop,id,title,url,stock,product_gid) values(?,?,?,?,?,?)
       on conflict(shop,id) do update set stock=excluded.stock`,
      shop,
      id,
      title,
      "https://demo.example/products/shirt",
      stock,
      product,
    );
  };
  // A signup as the built-in subscribe leaves it.
  const alert = (id, email, code, created = Date.now()) =>
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
      shop,
      id,
      recipientDigest(env.DATA_KEY, shop, email),
      v.seal(shop, email),
      code,
      created,
    );
  // Simulate a buyer requesting reminders immediately after delivery.
  const delivered = (code, when) => {
    d.run(
      `update alert_triggers_followups set opted_at=?,opted_max=3,opted_hours=1,
          email=(select email from alerts where shop=? and code=?) where shop=? and code=?`,
      when,
      shop,
      code,
      shop,
      code,
    );
    d.run(
      "update alerts set sent=?,email='',attempt=1 where shop=? and code=?",
      when,
      shop,
      code,
    );
  };
  const save = (settings) =>
    feature.actions.alertTriggersSave.handler(
      ctx({
        body: {
          action: "alertTriggersSave",
          followupMax: 0,
          followupHours: 24,
          locations: null,
          groupSize: 0,
          groupMinutes: 15,
          anyOption: false,
          ...settings,
        },
      }),
    );
  const holds = () =>
    d
      .all(
        "select id,code from alert_holds where shop=? and until_ms>? order by id,code",
        shop,
        Date.now(),
      )
      .map((row) => row.id + ":" + row.code);
  return {
    env,
    d,
    v,
    state,
    g,
    ctx,
    item,
    alert,
    delivered,
    save,
    holds,
    deliver,
    tick: () => feature.tick(ctx()),
  };
}

test("the built-in restock email respects a leased hold and ignores a lapsed one", async () => {
  const w = world();
  w.item("1", 3);
  w.alert("1", "buyer@example.test", "v2-held");
  const built = notifications(w.d, w.v, w.env, w.deliver);
  w.d.run(
    "insert into alert_holds(shop,id,code,until_ms) values(?,?,'',?)",
    shop,
    "1",
    Date.now() + lease,
  );
  await built.send(shop);
  assert.equal(w.state.sent.length, 0);
  // A hold for another request of the same variant does not apply.
  w.d.run("update alert_holds set code='v2-other' where shop=?", shop);
  w.d.run("update alert_holds set code='v2-held' where shop=?", shop);
  await built.send(shop);
  assert.equal(w.state.sent.length, 0);
  // A feature that stops renewing can never block alerts for good.
  w.d.run(
    "update alert_holds set until_ms=? where shop=?",
    Date.now() - 1,
    shop,
  );
  await built.send(shop);
  assert.equal(w.state.sent.length, 1);
  assert.deepEqual(w.state.sent[0].to, ["buyer@example.test"]);
});

test("alerts wait for stock at the chosen locations and the source is recorded", async () => {
  const w = world();
  w.item("1", 5);
  w.alert("1", "buyer@example.test", "v2-a");
  // Five units online, all of them at a location the merchant excluded.
  w.state.levels["1"] = { 11: 0, 22: 5 };
  w.save({ locations: ["11"] });
  // Saving the rule holds the variant before the next built-in send.
  assert.deepEqual(w.holds(), ["1:"]);
  await w.tick();
  assert.deepEqual(w.holds(), ["1:"]);
  const source = w.d.one(
    "select state,online,counted,levels from alert_triggers_source where shop=? and id='1'",
    shop,
  );
  assert.equal(source.state, "short");
  assert.equal(source.online, 5);
  assert.equal(source.counted, 0);
  assert.deepEqual(JSON.parse(source.levels), [
    { location: "11", available: 0, counts: true },
    { location: "22", available: 5, counts: false },
  ]);
  const built = notifications(w.d, w.v, w.env, w.deliver);
  await built.send(shop);
  assert.equal(w.state.sent.length, 0);

  w.state.levels["1"] = { 11: 2, 22: 5 };
  await w.tick();
  assert.deepEqual(w.holds(), []);
  await built.send(shop);
  assert.equal(w.state.sent.length, 1);
});

test("an unreadable inventory answer keeps the hold, and a stale reading restores it", async () => {
  const w = world();
  w.item("1", 5);
  w.alert("1", "buyer@example.test", "v2-a");
  w.save({ locations: ["11"] });
  // Shopify returns nothing usable for the variant.
  await w.tick();
  assert.equal(
    w.d.one("select state from alert_triggers_source where shop=?", shop).state,
    "unknown",
  );
  assert.deepEqual(w.holds(), ["1:"]);
  w.state.levels["1"] = { 11: 9 };
  await w.tick();
  assert.deepEqual(w.holds(), []);
  // A reading made under an earlier restriction never clears the new one.
  w.save({ locations: ["33"] });
  assert.deepEqual(w.holds(), ["1:"]);
  // Nor does an old reading.
  w.save({ locations: ["11"] });
  w.d.run("update alert_triggers_source set checked=checked-600000");
  applyLocationHolds(w.ctx());
  assert.deepEqual(w.holds(), ["1:"]);
  // A variant may count every location even when the shop restricts them.
  await feature.actions.alertTriggersVariant.handler(
    w.ctx({
      body: {
        action: "alertTriggersVariant",
        id: "1",
        followupMax: null,
        followupHours: null,
        locations: "all",
        groupSize: null,
        groupMinutes: null,
      },
    }),
  );
  assert.deepEqual(w.holds(), []);
});

test("the inventory source report marks which locations count", async () => {
  const w = world();
  w.item("1", 4);
  w.state.levels["1"] = { 11: 1, 22: 3 };
  w.save({ locations: ["22"] });
  const report = await feature.actions.alertTriggersSource.handler(
    w.ctx({ body: { action: "alertTriggersSource", id: "1" } }),
  );
  assert.equal(report.ok, true);
  assert.equal(report.restricted, true);
  assert.equal(report.state, "ok");
  assert.equal(report.online, 4);
  assert.equal(report.counted, 3);
  // The location name needs a scope this app may not hold. IDs still show.
  assert.deepEqual(report.levels, [
    { location: "11", available: 1, counts: false, name: null },
    { location: "22", available: 3, counts: true, name: null },
  ]);
  assert.deepEqual(
    await feature.actions.alertTriggersSource.handler(
      w.ctx({ body: { action: "alertTriggersSource", id: "404" } }),
    ),
    { ok: false, reason: "unknown_variant" },
  );
  const reading = await measure(w.ctx(), w.g, "1", null, 5);
  assert.equal(reading.state, "short");
  assert.equal(reading.counted, 4);
});

test("alerts are released in timed groups, in signup order", async () => {
  const w = world();
  w.item("1", 50);
  const start = Date.now();
  for (const n of [1, 2, 3, 4, 5])
    w.alert("1", `b${n}@example.test`, "v2-" + n, start - 1000 + n);
  w.save({ groupSize: 2, groupMinutes: 10 });
  // The first group is free at once, everyone else is held by code.
  assert.deepEqual(w.holds(), ["1:v2-3", "1:v2-4", "1:v2-5"]);
  const built = notifications(w.d, w.v, w.env, w.deliver);
  await built.send(shop);
  assert.deepEqual(
    w.state.sent.map((mail) => mail.to[0]),
    ["b1@example.test", "b2@example.test"],
  );
  // Before the interval nothing more is released, however often it runs.
  applyGroups(w.ctx(), start + 9 * 60000);
  applyGroups(w.ctx(), start + 9 * 60000);
  assert.equal(
    w.d.one("select count(*) n from alert_triggers_released where shop=?", shop)
      .n,
    0,
    "sent requests leave the released list",
  );
  assert.deepEqual(w.holds(), ["1:v2-3", "1:v2-4", "1:v2-5"]);
  applyGroups(w.ctx(), start + 10 * 60000 + 5000);
  assert.deepEqual(w.holds(), ["1:v2-5"]);
  // A newcomer joins the queue behind the others.
  w.alert("1", "b6@example.test", "v2-6", start + 5);
  applyGroups(w.ctx(), start + 12 * 60000);
  assert.deepEqual(w.holds(), ["1:v2-5", "1:v2-6"]);
  // Nothing is released while the variant cannot be sold.
  w.item("1", 0);
  applyGroups(w.ctx(), start + 30 * 60000);
  assert.deepEqual(w.holds(), ["1:v2-5", "1:v2-6"]);
  // Switching groups off frees everyone.
  w.item("1", 50);
  w.save({ groupSize: 0 });
  assert.deepEqual(w.holds(), []);
});

test("a reminder goes to a subscriber who has not bought while stock remains", async () => {
  const w = world();
  w.item("1", 0);
  w.save({ followupMax: 2, followupHours: 24 });
  w.alert("1", "buyer@example.test", "v2-11111111-1111-4111-8111-111111111111");
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  const row = () =>
    w.d.one("select * from alert_triggers_followups where shop=?", shop);
  assert.equal(row().email, "");

  // The built-in alert goes out and erases its copy of the address.
  w.item("1", 4);
  w.delivered(row().code, Date.now() - 23 * hour);
  assert.equal(w.v.open(shop, row().email), "buyer@example.test");
  await w.tick();
  assert.equal(w.state.sent.length, 0, "not due yet");
  w.d.run(
    "update alert_triggers_followups set opted_at=? where shop=?",
    Date.now() - 25 * hour,
    shop,
  );
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  const [mail] = w.state.sent;
  assert.deepEqual(mail.to, ["buyer@example.test"]);
  assert.match(mail.subject, /^Still available: Shirt - 1$/);
  assert.match(
    mail.text,
    /https:\/\/demo\.example\/products\/shirt\?variant=1/,
  );
  assert.match(
    mail.text,
    /https:\/\/test\.invalid\/forget\/v2-11111111-1111-4111-8111-111111111111\.[\w-]{43}/,
  );
  assert.equal(row().count, 1);
  assert.equal(row().message, null);

  // Running again sends nothing until the next interval has passed.
  await w.tick();
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  w.d.run("update alert_triggers_followups set last=last-?", 25 * hour);
  await w.tick();
  assert.equal(w.state.sent.length, 2);
  // The limit is reached, so the address is purged.
  assert.equal(row(), undefined);
  w.d.run("update alerts set sent=sent-?", 30 * day);
  await w.tick();
  assert.equal(w.state.sent.length, 2);
});

test("reminders use the subscriber's language", async () => {
  const w = world();
  w.item("1", 0);
  w.save({ followupMax: 1, followupHours: 1 });
  w.alert("1", "acheteur@example.test", "v2-fr");
  w.d.run(
    "insert into mail_languages(shop,code,locale) values(?,?,'fr')",
    shop,
    "v2-fr",
  );
  await w.tick();
  w.item("1", 2);
  w.delivered("v2-fr", Date.now() - 2 * hour);
  await w.tick();
  assert.match(w.state.sent[0].subject, /^Toujours disponible : /);
  assert.match(w.state.sent[0].text, /supprimer vos données/);
});

test("no reminder after withdrawal, purchase, a sold-out variant or a bounce", async () => {
  const w = world();
  w.save({ followupMax: 3, followupHours: 1 });
  const cases = ["withdrawn", "bought", "soldout", "bounced", "renewed", "off"];
  for (const [index, name] of cases.entries()) {
    w.item(String(index + 1), 0);
    w.alert(String(index + 1), name + "@example.test", "v2-" + name);
  }
  await w.tick();
  assert.equal(
    w.d.one("select count(*) n from alert_triggers_followups").n,
    cases.length,
  );
  for (const [index, name] of cases.entries()) {
    w.item(String(index + 1), 5);
    w.delivered("v2-" + name, Date.now() - 2 * hour);
  }
  // The buyer used the removal link of the first email.
  w.d.run("delete from alerts where code='v2-withdrawn'");
  // The buyer bought the variant.
  await feature.webhooks["orders/paid"](w.ctx(), {
    email: "Bought@Example.test",
    line_items: [{ variant_id: 2, product_id: 900 }],
  });
  // Stock ran out after the alert.
  w.item("3", 0);
  // The first email bounced.
  w.d.run(
    `insert into mail_jobs(shop,job,kind,alert_code,state,started,updated)
     values(?,'j1','restock','v2-bounced','bounced',1,1)`,
    shop,
  );
  // The buyer signed up again: the built-in path issues a new code.
  w.d.run(
    "update alerts set code='v2-renewed-2',sent=null where code='v2-renewed'",
  );
  // The merchant switched reminders off for one variant.
  await feature.actions.alertTriggersVariant.handler(
    w.ctx({
      body: {
        action: "alertTriggersVariant",
        id: "6",
        followupMax: 0,
        followupHours: null,
        locations: null,
        groupSize: null,
        groupMinutes: null,
      },
    }),
  );
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  const left = w.d.all(
    "select code,state,email from alert_triggers_followups order by code",
  );
  // The purchase keeps only a marker without the address.
  assert.deepEqual(
    left.map((row) => [row.code, row.state, row.email === ""]),
    [["v2-bought", "purchased", true]],
  );
});

test("a withdrawal that lands while Shopify answers still stops the reminder", async () => {
  const w = world();
  w.item("1", 0);
  w.save({ followupMax: 1, followupHours: 1 });
  w.alert("1", "buyer@example.test", "v2-race");
  await w.tick();
  w.item("1", 5);
  w.delivered("v2-race", Date.now() - 2 * hour);
  const g = async (query, variables) => {
    // The removal page does not take the shop lock.
    if (query === confirmAvailability)
      w.d.run("delete from alerts where code='v2-race'");
    return w.g(query, variables);
  };
  await feature.tick(w.ctx({ g }));
  assert.equal(w.state.sent.length, 0);
  assert.equal(w.d.one("select count(*) n from alert_triggers_followups").n, 0);
});

test("a throttled or lost reminder is retried with the same payload and key, never doubled", async () => {
  const w = world();
  w.item("1", 0);
  w.save({ followupMax: 1, followupHours: 1 });
  w.alert("1", "buyer@example.test", "v2-retry");
  await w.tick();
  w.item("1", 5);
  w.delivered("v2-retry", Date.now() - 2 * hour);
  w.state.replies.push(429, "throw");
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  const pending = w.d.one("select message,retry from alert_triggers_followups");
  assert.ok(pending.message, "the exact payload is kept sealed");
  assert.ok(pending.retry > Date.now());
  // Not retried before the backoff.
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  // The title changes in between. The retry must not.
  w.d.run("update items set title='Renamed'");
  w.d.run("update alert_triggers_followups set retry=0");
  await w.tick();
  assert.equal(w.state.sent.length, 0, "the response was lost");
  w.d.run("update alert_triggers_followups set retry=0");
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  assert.match(w.state.sent[0].subject, /Shirt - 1/);
  assert.equal(new Set(w.state.keys).size, 1, "one provider idempotency key");
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  assert.equal(w.d.one("select count(*) n from alert_triggers_followups").n, 0);
});

test("a reminder waits for the chosen locations and a fresh Shopify reading", async () => {
  const w = world();
  w.item("1", 0);
  w.save({ followupMax: 1, followupHours: 1, locations: ["11"] });
  w.alert("1", "buyer@example.test", "v2-loc");
  await w.tick();
  w.item("1", 5);
  w.delivered("v2-loc", Date.now() - 2 * hour);
  w.state.levels["1"] = { 11: 0, 22: 5 };
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  w.state.levels["1"] = { 11: 5 };
  // The synced row says five, Shopify now says none.
  w.state.online["1"] = 0;
  w.d.run("update alert_triggers_followups set retry=0");
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  w.state.online["1"] = 5;
  w.d.run("update alert_triggers_followups set retry=0");
  await w.tick();
  assert.equal(w.state.sent.length, 1);
});

// A small app with the feature's storefront and public routes mounted the
// way the registry mounts them, after the proxy checks.
function storefront(w) {
  const app = express();
  app.use(express.json());
  const proxy = express.Router();
  feature.proxy(proxy, w.ctx());
  app.use("/proxy/f/alert-triggers", proxy);
  const open = express.Router();
  feature.routes(open, w.ctx());
  app.use("/f/alert-triggers", open);
  app.use((error, req, res, next) => res.sendStatus(400));
  const post = (path, body) =>
    request(app)
      .post("/proxy/f/alert-triggers/" + path + "?shop=" + shop)
      .send(body);
  return { app, post };
}

test("any-option subscribers hear once when a sold-out option returns", async () => {
  const w = world();
  w.item("1", 0, "Shirt - Small");
  w.item("2", 6, "Shirt - Medium");
  w.item("3", 0, "Shirt - Large");
  const { app, post } = storefront(w);
  const body = {
    version: 1,
    kind: "any",
    product: "900",
    email: " Buyer@example.test ",
    locale: "es-MX",
  };
  // The merchant has not switched the option on.
  await post("join", body).expect(409, { error: "unavailable" });
  w.save({ anyOption: true });
  await post("join", { ...body, email: "nope" }).expect(400);
  await post("join", { ...body, shop: "other.myshopify.com" }).expect(400);
  const first = await post("join", body).expect(200);
  assert.equal(first.body.accepted, true);
  assert.match(first.body.receipt, /^w-[a-f0-9-]{36}\.[\w-]{43}$/);
  const stored = w.d.one("select * from alert_triggers_waitlist");
  assert.equal(stored.email.includes("uyer"), false, "sealed at rest");
  assert.equal(stored.locale, "es");
  assert.deepEqual(JSON.parse(stored.seen), ["2"]);
  // A duplicate looks the same and changes nothing.
  const again = await post("join", body).expect(200);
  assert.match(again.body.receipt, /^w-[a-f0-9-]{36}\.[\w-]{43}$/);
  assert.notEqual(again.body.receipt, first.body.receipt);
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 1);

  // The option that was already on sale is not a return.
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  w.item("3", 2, "Shirt - Large");
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  const [mail] = w.state.sent;
  assert.deepEqual(mail.to, ["Buyer@example.test"]);
  assert.match(mail.subject, /^Una opción ha vuelto: Shirt - Large$/);
  assert.match(mail.text, /\?variant=3/);
  const sent = w.d.one("select * from alert_triggers_waitlist");
  assert.equal(sent.email, "", "the address is erased once the email is out");
  assert.equal(sent.variant, "3");
  await w.tick();
  assert.equal(w.state.sent.length, 1);

  // The removal link in the email works without a login and is neutral.
  const link = /https:\/\/test\.invalid(\/f\/alert-triggers\/forget\/\S+)/.exec(
    mail.text,
  )[1];
  const shown = await request(app)
    .get(link)
    .set("Accept-Language", "fr-FR")
    .expect(200);
  assert.match(shown.text, /Supprimer la demande/);
  assert.match(shown.get("Content-Security-Policy"), /default-src 'none'/);
  assert.equal(shown.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 1);
  const forged = link.slice(0, -1) + (link.endsWith("A") ? "B" : "A");
  const refused = await request(app).post(forged).expect(200);
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 1);
  const done = await request(app).post(link).expect(200);
  assert.equal(done.text, refused.text);
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 0);
});

test("a waitlist signup can be cancelled with its receipt only", async () => {
  const w = world();
  w.item("1", 0);
  w.item("2", 1);
  w.save({ anyOption: true });
  const { post } = storefront(w);
  const { body } = await post("join", {
    version: 1,
    kind: "any",
    product: "900",
    email: "buyer@example.test",
  }).expect(200);
  const count = () =>
    w.d.one("select count(*) n from alert_triggers_waitlist").n;
  await post("leave", { version: 1, receipt: "w-nope" }).expect(202);
  await post("leave", {
    version: 1,
    receipt: body.receipt.replace(/.$/, (c) => (c === "A" ? "B" : "A")),
  }).expect(202);
  assert.equal(count(), 1);
  await post("leave", { version: 1, receipt: body.receipt }).expect(202);
  assert.equal(count(), 0);
  // A buyer who then orders any option leaves the list too.
  await post("join", {
    version: 1,
    kind: "any",
    product: "900",
    email: "buyer@example.test",
  }).expect(200);
  assert.equal(count(), 1);
  feature.webhooks["orders/create"](w.ctx(), {
    contact_email: "buyer@example.test",
    line_items: [{ variant_id: "2", product_id: "900" }],
  });
  assert.equal(count(), 0);
  // An unreadable payload changes nothing and does not throw.
  feature.webhooks["orders/create"](w.ctx(), { line_items: "x" });
});

test("signups are limited per address without revealing it", async () => {
  const w = world();
  w.save({ anyOption: true });
  for (let n = 1; n <= 7; n++) {
    w.d.run(
      `insert into items(shop,id,title,url,stock,product_gid) values(?,?,?,?,0,?)`,
      shop,
      String(n),
      "Item " + n,
      "https://demo.example/products/p" + n,
      "gid://shopify/Product/" + (900 + n),
    );
    const result = join(w.ctx(), shop, {
      version: 1,
      kind: "any",
      product: String(900 + n),
      email: "buyer@example.test",
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.accepted, true);
  }
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 5);
});

test("a coming-soon waitlist is alerted once, on first publication", async () => {
  const w = world();
  const launch = (id, enabled = true) =>
    feature.actions.alertTriggersLaunch.handler(
      w.ctx({ body: { action: "alertTriggersLaunch", product: id, enabled } }),
    );
  assert.deepEqual(await launch("700"), {
    ok: false,
    reason: "unknown_product",
  });
  w.state.products["700"] = {
    id: "gid://shopify/Product/700",
    title: "Live already",
    handle: "live",
    status: "ACTIVE",
    onlineStoreUrl: "https://demo.example/products/live",
    publishedAt: "2026-01-01T00:00:00Z",
  };
  assert.deepEqual(await launch("700"), {
    ok: false,
    reason: "already_published",
  });
  w.state.products["800"] = {
    id: "gid://shopify/Product/800",
    title: "Winter coat",
    handle: "winter-coat",
    status: "DRAFT",
    onlineStoreUrl: null,
    publishedAt: null,
  };
  assert.deepEqual(await launch("800"), { ok: true, title: "Winter coat" });

  const signup = (email, id = "800") =>
    join(w.ctx(), shop, { version: 1, kind: "launch", product: id, email });
  // Only a product the merchant marked as coming soon accepts signups.
  assert.equal(signup("a@example.test", "801").status, 409);
  assert.equal(signup("a@example.test").status, 200);
  assert.equal(signup("b@example.test").status, 200);
  await w.tick();
  assert.equal(w.state.sent.length, 0);

  w.state.products["800"] = {
    ...w.state.products["800"],
    title: "Winter coat 2027",
    status: "ACTIVE",
    onlineStoreUrl: "https://demo.example/products/winter-coat",
  };
  // The product is polled at most every two minutes.
  await w.tick();
  assert.equal(w.state.sent.length, 0);
  w.d.run("update alert_triggers_products set checked=0");
  await w.tick();
  assert.deepEqual(w.state.sent.map((mail) => mail.to[0]).sort(), [
    "a@example.test",
    "b@example.test",
  ]);
  assert.equal(w.state.sent[0].subject, "Now available: Winter coat 2027");
  assert.match(w.state.sent[0].text, /products\/winter-coat\n/);
  // Later passes, an unpublish and a republish never alert again.
  w.d.run("update alert_triggers_products set checked=0");
  await w.tick();
  assert.equal(w.state.sent.length, 2);
  // And the list is closed to new signups.
  assert.equal(signup("c@example.test").status, 409);
  const view = feature.load(w.ctx());
  assert.deepEqual(
    view.launches.map(({ product: id, title, waiting, sent }) => ({
      id,
      title,
      waiting,
      sent,
    })),
    [{ id: "800", title: "Winter coat 2027", waiting: 0, sent: 2 }],
  );
});

test("removing a coming-soon product deletes its waiting signups", async () => {
  const w = world();
  w.state.products["800"] = {
    id: "gid://shopify/Product/800",
    title: "Coat",
    handle: "coat",
    status: "DRAFT",
    onlineStoreUrl: null,
    publishedAt: null,
  };
  const launch = (enabled) =>
    feature.actions.alertTriggersLaunch.handler(
      w.ctx({
        body: { action: "alertTriggersLaunch", product: "800", enabled },
      }),
    );
  await launch(true);
  join(w.ctx(), shop, {
    version: 1,
    kind: "launch",
    product: "800",
    email: "a@example.test",
  });
  await launch(false);
  assert.equal(w.d.one("select count(*) n from alert_triggers_waitlist").n, 0);
  w.state.products["800"].status = "ACTIVE";
  w.state.products["800"].onlineStoreUrl = "https://demo.example/products/coat";
  await w.tick();
  assert.equal(w.state.sent.length, 0);
});

test("the shop's group size also paces waitlist emails", async () => {
  const w = world();
  w.item("1", 0);
  w.item("2", 0);
  w.save({ anyOption: true, groupSize: 2, groupMinutes: 30 });
  for (const n of [1, 2, 3])
    join(w.ctx(), shop, {
      version: 1,
      kind: "any",
      product: "900",
      email: `b${n}@example.test`,
    });
  w.item("1", 9);
  await w.tick();
  await w.tick();
  assert.equal(w.state.sent.length, 2);
  w.d.run(
    "update alert_triggers_waitlist set sent=sent-? where sent is not null",
    hour,
  );
  await w.tick();
  assert.equal(w.state.sent.length, 3);
});

test("a paced product does not hold back another product's waitlist emails", async () => {
  const w = world();
  w.state.products["800"] = {
    id: "gid://shopify/Product/800",
    title: "Coat",
    handle: "coat",
    status: "DRAFT",
    onlineStoreUrl: null,
    publishedAt: null,
  };
  await feature.actions.alertTriggersLaunch.handler(
    w.ctx({
      body: { action: "alertTriggersLaunch", product: "800", enabled: true },
    }),
  );
  w.save({ anyOption: true, groupSize: 1, groupMinutes: 600 });
  // More launch signups than one pass reads, all older than the other one.
  for (let n = 1; n <= 25; n++)
    assert.equal(
      join(w.ctx(), shop, {
        version: 1,
        kind: "launch",
        product: "800",
        email: `launch${n}@example.test`,
      }).status,
      200,
    );
  w.d.run("update alert_triggers_waitlist set created=created-?", hour);
  w.item("1", 0);
  w.item("2", 0);
  assert.equal(
    join(w.ctx(), shop, {
      version: 1,
      kind: "any",
      product: "900",
      email: "other@example.test",
    }).status,
    200,
  );
  w.state.products["800"] = {
    ...w.state.products["800"],
    status: "ACTIVE",
    onlineStoreUrl: "https://demo.example/products/coat",
  };
  w.d.run("update alert_triggers_products set checked=0");
  w.item("1", 4);
  await w.tick();
  await w.tick();
  // One email per product: the launch group is full, the other is not.
  assert.deepEqual(w.state.sent.map((mail) => mail.to[0]).sort(), [
    "launch1@example.test",
    "other@example.test",
  ]);
  await w.tick();
  assert.equal(w.state.sent.length, 2);
  // The next launch group follows once the interval has passed.
  w.d.run(
    "update alert_triggers_waitlist set sent=sent-? where sent is not null",
    601 * 60000,
  );
  await w.tick();
  assert.deepEqual(
    w.state.sent.map((mail) => mail.to[0]),
    ["launch1@example.test", "other@example.test", "launch2@example.test"],
  );
});

test("a refused waitlist email is closed and its address erased", async () => {
  const w = world();
  w.item("1", 0);
  w.item("2", 0);
  w.save({ anyOption: true });
  join(w.ctx(), shop, {
    version: 1,
    kind: "any",
    product: "900",
    email: "buyer@example.test",
  });
  w.item("1", 3);
  w.state.replies.push(422);
  await w.tick();
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  const row = w.d.one(
    "select email,sent,attempts from alert_triggers_waitlist",
  );
  assert.deepEqual({ ...row }, { email: "", sent: null, attempts: 7 });
});

test("customer erasure removes reminders and waitlist rows", async () => {
  const w = world();
  w.item("1", 0);
  w.item("2", 0);
  w.save({ followupMax: 1, anyOption: true });
  w.alert("1", "buyer@example.test", "v2-a");
  w.alert("2", "other@example.test", "v2-b");
  w.alert("2", "third@example.test", "v2-c");
  for (const email of ["buyer@example.test", "other@example.test"])
    join(w.ctx(), shop, { version: 1, kind: "any", product: "900", email });
  await w.tick();
  const counts = () => [
    w.d.one("select count(*) n from alert_triggers_followups").n,
    w.d.one("select count(*) n from alert_triggers_waitlist").n,
  ];
  assert.deepEqual(counts(), [3, 2]);
  // The built-in erasure also removed a request found by customer ID.
  w.d.run("delete from alerts where code='v2-c'");
  feature.erase.customer(w.ctx(), {
    customer: { id: 5, email: "BUYER@example.test" },
  });
  assert.deepEqual(counts(), [1, 1]);
  // Idempotent, and safe without an address.
  feature.erase.customer(w.ctx(), { customer: { id: 5 } });
  assert.deepEqual(counts(), [1, 1]);
  feature.erase.shop(w.ctx());
  assert.deepEqual(counts(), [0, 0]);
});

test("retention removes what has outlived its purpose", async () => {
  const w = world();
  w.item("1", 0);
  w.alert("1", "keep@example.test", "v2-keep");
  const now = Date.now();
  const followup = (code, created) =>
    w.d.run(
      "insert into alert_triggers_followups(shop,code,id,recipient,email,created) values(?,?,'1','r','e',?)",
      shop,
      code,
      created,
    );
  followup("v2-keep", now);
  followup("v2-gone", now);
  const waiting = (code, kind, created, sent = null, attempts = 0) =>
    w.d.run(
      `insert into alert_triggers_waitlist(shop,kind,product,recipient,email,code,created,sent,attempts)
       values(?,?,'900',?,'e',?,?,?,?)`,
      shop,
      kind,
      code,
      code,
      created,
      sent,
      attempts,
    );
  waiting("fresh", "any", now - 89 * day);
  waiting("stale", "any", now - 91 * day);
  waiting("launch-waiting", "launch", now - 170 * day);
  waiting("launch-stale", "launch", now - 181 * day);
  waiting("sent-recent", "any", now - 40 * day, now - 29 * day);
  waiting("sent-old", "any", now - 40 * day, now - 31 * day);
  waiting("failed-old", "any", now - 31 * day, null, 7);
  w.d.run(
    "insert into alert_holds(shop,id,code,until_ms) values(?,?,'',?),(?,?,'x',?)",
    shop,
    "1",
    now - 2 * day,
    shop,
    "1",
    now + lease,
  );
  assert.equal(feature.expire(w.ctx()), false);
  assert.deepEqual(
    w.d
      .all("select code from alert_triggers_followups order by code")
      .map((row) => row.code),
    ["v2-keep"],
  );
  assert.deepEqual(
    w.d
      .all("select code from alert_triggers_waitlist order by code")
      .map((row) => row.code),
    ["fresh", "launch-waiting", "sent-recent"],
  );
  assert.deepEqual(w.holds(), ["1:x"]);
  assert.equal(feature.expire(w.ctx()), false);
});

test("the dashboard view carries counts and settings, never an address", async () => {
  const w = world();
  w.item("1", 0);
  w.save({
    followupMax: 2,
    followupHours: 12,
    locations: ["11"],
    anyOption: true,
  });
  w.alert("1", "secret-buyer@example.test", "v2-a");
  join(w.ctx(), shop, {
    version: 1,
    kind: "any",
    product: "900",
    email: "secret-buyer@example.test",
  });
  const lines = [];
  const { info, warn, error, log } = console;
  console.info =
    console.warn =
    console.error =
    console.log =
      (...args) => lines.push(args.join(" "));
  try {
    await w.tick();
    w.item("1", 3);
    w.state.levels["1"] = { 11: 3 };
    w.delivered("v2-a", Date.now() - 13 * hour);
    await w.tick();
  } finally {
    Object.assign(console, { info, warn, error, log });
  }
  assert.equal(w.state.sent.length, 2);
  assert.equal(lines.join("\n").includes("secret-buyer"), false);
  assert.ok(lines.some((line) => /personal_data_access/.test(line)));
  const view = feature.load(w.ctx());
  assert.deepEqual(view.settings, {
    followupMax: 2,
    followupHours: 12,
    locations: ["11"],
    groupSize: 0,
    groupMinutes: 15,
    anyOption: true,
  });
  assert.equal(view.waiting.reminders, 1);
  assert.equal(JSON.stringify(view).includes("secret-buyer"), false);
});

test("after a restart the first sender pass renews location and batch holds", async () => {
  for (const settings of [{ locations: ["11"] }, { groupSize: 1 }]) {
    const w = world();
    w.env.FEATURE_ALERT_TRIGGERS = "1";
    w.save(settings);
    w.item("1", 4);
    w.alert("1", "first@example.test", "v2-first", Date.now() - 10000);
    w.alert("1", "second@example.test", "v2-second");
    w.d.run("delete from alert_holds");
    const built = notifications(w.d, w.v, w.env, w.deliver);
    await built.send(shop);
    await built.send(shop);
    assert.deepEqual(
      w.state.sent.map((m) => m.to[0]),
      settings.locations ? [] : ["first@example.test"],
    );
  }
});

test("one-time alerts remain single unless the buyer confirms a signed reminder offer", async () => {
  const w = world();
  w.env.FEATURE_ALERT_TRIGGERS = "1";
  w.save({ followupMax: 1, followupHours: 6 });
  w.item("1", 4);
  w.alert("1", "buyer@example.test", "v2-reminder");
  await notifications(w.d, w.v, w.env, w.deliver).send(shop);
  assert.equal(w.state.sent.length, 1);
  const link = new URL(
    w.state.sent[0].text.match(
      /https:\/\/test\.invalid\/f\/alert-triggers\/remind\/\S+/,
    )[0],
  );
  assert.doesNotMatch(link.href, /buyer/);
  const router = express.Router();
  feature.routes(router, w.ctx());
  const app = express().use("/f/alert-triggers", router);
  const row = () => w.d.one("select * from alert_triggers_followups");
  const post = (url, email = "buyer@example.test") =>
    request(app).post(url).type("form").send({ email });
  await request(app)
    .get(link.pathname)
    .expect(200, /Request reminders/);
  await post(link.pathname + "x").expect(200);
  await post(link.pathname, "other@example.test").expect(
    200,
    /Enter the email address/,
  );
  assert.equal(row().opted_at, null);
  assert.equal(row().email, "");
  assert.equal(feature.load(w.ctx()).waiting.reminders, 0);
  w.d.run("update alerts set sent=sent-?", 7 * hour);
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  await post(link.pathname).expect(200, /You requested reminders/);
  assert.ok(row().opted_at);
  assert.equal(w.v.open(shop, row().email), "buyer@example.test");
  assert.equal(feature.load(w.ctx()).waiting.reminders, 1);
  await post(link.pathname)
    .expect(200)
    .expect((res) => assert.doesNotMatch(res.text, /You requested reminders/));
  // A shop cannot increase the count or accelerate an existing consent.
  w.save({ followupMax: 3, followupHours: 1 });
  w.d.run("update alert_triggers_followups set opted_at=opted_at-?", 2 * hour);
  await w.tick();
  assert.equal(w.state.sent.length, 1);
  w.d.run("update alert_triggers_followups set opted_at=opted_at-?", 5 * hour);
  await w.tick();
  await w.tick();
  assert.equal(w.state.sent.length, 2);
  assert.equal(row(), undefined);
});

test("a throttled reminder no longer qualifies after an inventory change", async () => {
  const w = world();
  w.save({ followupMax: 1, followupHours: 1 });
  w.item("1", 4);
  w.alert("1", "buyer@example.test", "v2-retry");
  await w.tick();
  w.delivered("v2-retry", Date.now() - 2 * hour);
  w.state.replies.push(429);
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  w.d.run("update alert_triggers_followups set retry=0");
  w.state.online["1"] = 0;
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  assert.equal(w.state.sent.length, 0);
});

test("scheduled publication and a subsequent unpublish block stale launch emails", async () => {
  const w = world();
  w.state.products["800"] = {
    id: "gid://shopify/Product/800",
    title: "Future coat",
    handle: "future",
    status: "ACTIVE",
    onlineStoreUrl: "https://demo.example/products/future",
    publishedAt: new Date(Date.now() + day).toISOString(),
  };
  const result = await feature.actions.alertTriggersLaunch.handler(
    w.ctx({
      body: { action: "alertTriggersLaunch", product: "800", enabled: true },
    }),
  );
  assert.equal(result.ok, true);
  join(w.ctx(), shop, {
    version: 1,
    kind: "launch",
    product: "800",
    email: "buyer@example.test",
  });
  await w.tick();
  assert.equal(w.state.keys.length, 0);
  w.state.products["800"].publishedAt = new Date(
    Date.now() - 1000,
  ).toISOString();
  w.d.run("update alert_triggers_products set checked=0");
  w.state.replies.push(429);
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  w.state.products["800"].status = "DRAFT";
  w.d.run("update alert_triggers_waitlist set retry=0");
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  assert.equal(w.state.sent.length, 0);
});

test("an any-option retry checks the same variant and the merchant switch", async () => {
  const w = world();
  w.save({ anyOption: true });
  w.item("1", 0);
  w.item("2", 0);
  join(w.ctx(), shop, {
    version: 1,
    kind: "any",
    product: "900",
    email: "buyer@example.test",
  });
  w.item("1", 1);
  w.state.replies.push(429);
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  w.item("1", 0);
  w.item("2", 4);
  w.d.run("update alert_triggers_waitlist set retry=0");
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  w.item("1", 1);
  w.save({ anyOption: false });
  w.d.run("update alert_triggers_waitlist set retry=0");
  await w.tick();
  assert.equal(w.state.keys.length, 1);
  assert.equal(w.state.sent.length, 0);
});

test("withdrawal and renewal remove reminder consent and sealed retries synchronously, even with the worker off", async () => {
  const { withdraw } = await import("../../mail.js");
  const w = world();
  w.item("1", 5);
  w.save({ followupMax: 2, followupHours: 1 });
  for (const name of ["removed", "renewed", "kept"])
    w.alert("1", name + "@example.test", "v2-" + name);
  await w.tick();
  for (const name of ["removed", "renewed", "kept"])
    w.delivered("v2-" + name, Date.now() - 2 * hour);
  w.state.replies.push(429, 429, 429);
  await w.tick();
  const queued = () =>
    w.d
      .all(
        "select code from alert_triggers_followups where opted_at is not null and message is not null order by code",
      )
      .map((r) => r.code);
  assert.equal(queued().length, 3);
  w.env.FEATURE_ALERT_TRIGGERS = "0";
  withdraw(w.d, "v2-removed");
  w.d.run(
    "update alerts set code='v2-replacement',sent=null where code='v2-renewed'",
  );
  assert.deepEqual(queued(), ["v2-kept"]);
  assert.equal(w.d.one("select count(*) n from alert_triggers_followups").n, 1);
});
