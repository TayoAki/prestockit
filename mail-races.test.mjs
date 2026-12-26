import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import request from "supertest";
import { notifications, confirmAvailability } from "./alerts.js";
import { delays } from "./delays.js";
import { database, vault, expireRecords } from "./db.js";
import { build } from "./server.js";

const shop = "themelizard.myshopify.com",
  other = "second.myshopify.com";
const env = {
  SHOPIFY_API_KEY: "fixture",
  SHOPIFY_API_SECRET: "unit",
  DB_PATH: ":memory:",
  APP_URL: "https://example.test",
  DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
  QA_INBOX: "qa@example.test",
  NODE_ENV: "staging",
  RESEND_API_KEY: "unit",
  MAIL_FROM: "from@example.test",
};
const vaultForTest = () => ({
  ...vault(Buffer.from(env.DATA_KEY, "base64")),
  audit() {},
});
function capture(sent) {
  return async (_, init) => {
    sent.push(init);
    return { ok: true, json: async () => ({ id: "mock-" + sent.length }) };
  };
}
function inventory() {
  const d = database(":memory:"),
    sent = [];
  for (const name of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", name);
    for (const id of ["1", "2"])
      d.run(
        "insert into items(shop,id,stock,url) values(?,?,0,'https://example.test/item')",
        name,
        id,
      );
  }
  const queue = notifications(d, vaultForTest(), env, capture(sent));
  function event(which = shop, key = "change") {
    queue.hook(
      which,
      "inventory_levels/update",
      { available: 0 },
      key,
      "/hooks/inventory",
    );
  }
  const stock = (value) =>
    d.run("update items set stock=? where shop=?", value, shop);
  function read(quantity = 1, onRead) {
    return async (query, { ids }) => {
      const nodes = (
        ids ?? [
          "gid://shopify/ProductVariant/1",
          "gid://shopify/ProductVariant/2",
        ]
      ).map((id) => ({
        id,
        displayName: "Test",
        inventoryPolicy: "DENY",
        inventoryItem: { tracked: true },
        sellableOnlineQuantity: quantity,
        product: {
          status: "ACTIVE",
          requiresSellingPlan: false,
          onlineStoreUrl: "https://example.test/item",
        },
      }));
      onRead?.(query);
      return query === confirmAvailability
        ? { nodes }
        : { productVariants: { nodes, pageInfo: { hasNextPage: false } } };
    };
  }
  return { d, queue, event, read, sent, stock };
}

test("PS-11-16 a webhook arriving during confirmation invalidates a stale positive response and consumes no attempt", async () => {
  const { d, queue, event, read, sent, stock } = inventory();
  queue.subscribe(shop, "1", env.QA_INBOX);
  stock(1);
  await queue.tick(shop, read());
  await queue.tick(
    shop,
    read(1, () => event()),
  );
  assert.equal(sent.length, 0);
  assert.equal(d.one("select attempt from alerts").attempt, 0);
  assert.equal(
    d.one("select count(*) n from inventory_events where processed is null").n,
    1,
  );
  await queue.tick(shop, read(0));
  assert.equal(sent.length, 0);
  assert.equal(
    d.one("select stock from items where shop=? and id='1'", shop).stock,
    0,
  );
  event(shop, "restocked");
  await queue.tick(shop, read());
  await queue.tick(shop, read());
  assert.equal(sent.length, 1);
});
test("PS-11-16 no sends while successive stock updates race a full catalog sync, other stores stay isolated", async () => {
  const { d, queue, event, read, sent, stock } = inventory();
  queue.subscribe(shop, "1", env.QA_INBOX);
  stock(1);
  await queue.tick(shop, read());
  event();
  await queue.tick(
    shop,
    read(1, () => event(shop, "newer")),
  );
  assert.equal(sent.length, 0);
  assert.equal(d.one("select dirty from stores where shop=?", shop).dirty, 1);
  await queue.tick(shop, read());
  await queue.tick(
    shop,
    read(1, () => event(other)),
  );
  assert.equal(sent.length, 1);
});
test("PS-11-22 second recipient is held if its final read races inventory or product changes", async () => {
  for (const topic of ["inventory_levels/update", "products/update"]) {
    const { d, queue, read, sent, stock } = inventory();
    for (const id of ["1", "2"]) queue.subscribe(shop, id, env.QA_INBOX);
    stock(1);
    await queue.tick(shop, read());
    await queue.tick(
      shop,
      read(1, () => {
        if (sent.length === 1) queue.hook(shop, topic, {}, "new", "/hooks");
      }),
    );
    assert.equal(sent.length, 1, topic);
    assert.equal(d.one("select sum(attempt) n from alerts").n, 1);
    await queue.tick(shop, read(0));
    assert.equal(sent.length, 1);
  }
});
function notices(deliver) {
  const { app, d } = build(env),
    sent = [];
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run("insert into plans(shop,plan) values(?,'1')", shop);
  const updates = delays(d, vaultForTest(), env, deliver || capture(sent));
  const id = "gid://shopify/FulfillmentOrder/42";
  const body = (day) => ({
    fulfillment_order: { id, fulfill_at: "2099-01-" + day + "T12:00:00Z" },
  });
  const post = async (day, event, delivery = event) => {
    const payload = JSON.stringify(body(day));
    await request(app)
      .post("/hooks")
      .set({
        "X-Shopify-Topic": "fulfillment_orders/rescheduled",
        "X-Shopify-Shop-Domain": shop,
        "X-Shopify-API-Version": "2026-10",
        "X-Shopify-Event-Id": event,
        "X-Shopify-Webhook-Id": delivery,
        "X-Shopify-Hmac-Sha256": createHmac("sha256", env.SHOPIFY_API_SECRET)
          .update(payload)
          .digest("base64"),
      })
      .type("json")
      .send(payload)
      .expect(200);
  };
  const tick = async (day, onRead) =>
    updates.tick(shop, async (q) => {
      if (q.includes("DelayRecipient"))
        return { order: { email: env.QA_INBOX } };
      await onRead?.();
      return {
        fulfillmentOrder: {
          status: "SCHEDULED",
          fulfillAt: body(day).fulfillment_order.fulfill_at,
          order: { id: "gid://shopify/Order/17", name: "QA", test: true },
          lineItems: {
            nodes: [
              {
                remainingQuantity: 1,
                lineItem: {
                  name: "Test",
                  sellingPlan: {
                    name: "Preorder · ships 2099-01-01",
                    sellingPlanId: "gid://shopify/SellingPlan/1",
                  },
                },
              },
            ],
            pageInfo: {},
          },
        },
      };
    });
  return {
    d,
    post,
    tick,
    sent,
    legacy: (day) => updates.enqueue(shop, body(day)),
  };
}
test("PS-12 reschedule A → B → A creates a new idempotent notice and ignores replays and duplicate subscriptions", async () => {
  const { d, post, tick, sent } = notices();
  await post("10", "synthetic-event-1");
  await post("10", "synthetic-event-1", "duplicate-subscription");
  await tick("10");
  await post("08", "synthetic-event-2");
  await tick("08");
  await post("10", "synthetic-event-1");
  await tick("10");
  assert.equal(
    sent.length,
    2,
    "an old Shopify delivery is never a new transition",
  );
  await post("10", "synthetic-event-3");
  await tick("10");
  await post("10", "synthetic-event-3");
  await post("10", "synthetic-event-4");
  await tick("10");
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((r) => r.headers["Idempotency-Key"])).size, 3);
  assert.match(JSON.parse(sent[2].body).text, /2099-01-10/);
  const versions = d.all(
    "select c.prior from delays d join delay_context c using(shop,key) where d.state='accepted' order by d.rowid",
  );
  assert.deepEqual(
    versions.map((x) => x.prior),
    [null, "2099-01-10", "2099-01-08"],
  );
  for (const table of ["delays", "delay_context", "mail_jobs"])
    assert.doesNotMatch(
      JSON.stringify(d.all("select * from " + table)),
      /synthetic-event|gid:\/\/shopify|@example/,
    );
  expireRecords(d, shop, Date.now() + 31 * 86400000);
  for (const table of ["delays", "delay_context", "mail_jobs"])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
});
test("PS-12 migration replay and same-date updates do not resend an accepted transition", async () => {
  const { legacy, post, tick, sent } = notices();
  legacy("10");
  await tick("10");
  await post("10", "first-replay");
  await post("08", "out-of-order");
  await post("10", "still-current");
  await tick("10");
  assert.equal(sent.length, 1);
});
test("PS-12 changed schedule during Shopify lookup holds obsolete dates", async () => {
  const { post, tick, sent } = notices();
  await post("10", "first");
  await tick("10", () => post("12", "second"));
  assert.equal(sent.length, 0);
  await tick("12");
  assert.equal(sent.length, 1);
  assert.match(JSON.parse(sent[0].body).text, /2099-01-12/);
});

test("PS-12 a same-date event cannot start a second delivery while the first receipt is unresolved", async () => {
  const keys = [];
  const { post, tick, d } = notices(async (_, init) => {
    keys.push(init.headers["Idempotency-Key"]);
    if (keys.length === 1) throw Error("Lost response");
    return { ok: true, json: async () => ({ id: "receipt" }) };
  });
  await post("10", "one");
  await tick("10");
  await post("10", "another");
  await tick("10");
  assert.equal(keys.length, 1);
  d.run("update delays set retry=0");
  await tick("10");
  assert.equal(keys.length, 1);
  assert.equal(
    d.one(
      "select count(*) n from delays where state='uncertain' and payload is null",
    ).n,
    1,
  );
  assert.equal(
    d.one("select count(*) n from delays where state='accepted'").n,
    0,
  );
});

test("PS-12 headerless fixtures retain transition identity across the legacy format", async () => {
  const { legacy, tick, sent } = notices();
  for (const day of ["10", "08", "10"]) {
    legacy(day);
    legacy(day);
    await tick(day);
    legacy(day);
    await tick(day);
  }
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((r) => r.headers["Idempotency-Key"])).size, 3);
});
