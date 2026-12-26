import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "../_marketing/fixture.mjs";
import { expireMarketing } from "../_marketing/core.js";
import {
  klaviyoChannel,
  klaviyoDelivers,
  klaviyoSend,
  queueEvent,
} from "./events.js";

const apiKey = "pk_0123456789abcdef0123456789abcdef";
const host = "https://a.klaviyo.com/api";
const lists = [
  { id: "LISTA1", name: "Newsletter" },
  { id: "LISTB2", name: "VIP" },
];
const listPage = (list) => ({
  type: "list",
  id: list.id,
  attributes: { name: list.name },
});
function klaviyo(call) {
  if (call.method === "GET" && call.url === host + "/accounts")
    return {
      status: 200,
      body: {
        data: [
          {
            id: "AbC123",
            attributes: {
              contact_information: { organization_name: "Demo Org" },
            },
          },
        ],
      },
    };
  if (call.url === host + "/lists?fields[list]=name")
    return {
      status: 200,
      body: {
        data: [listPage(lists[0])],
        links: { next: host + "/lists?fields[list]=name&page[cursor]=two" },
      },
    };
  if (call.url === host + "/lists?fields[list]=name&page[cursor]=two")
    return {
      status: 200,
      // A cursor that points elsewhere is not followed.
      body: {
        data: [listPage(lists[1])],
        links: { next: "https://evil.example/api/lists?x" },
      },
    };
  const one = /\/lists\/([^/?]+)\?fields\[list\]=name$/.exec(call.url);
  if (one) {
    const list = lists.find(({ id }) => id === one[1]);
    return list
      ? { status: 200, body: { data: listPage(list) } }
      : { status: 404, body: { errors: [] } };
  }
  if (
    call.method === "POST" &&
    [
      host + "/events",
      host + "/profile-subscription-bulk-create-jobs",
    ].includes(call.url)
  )
    return { status: 202 };
  throw Error("Unexpected provider request");
}
async function connected(t, { settings, ...options } = {}) {
  const f = fixture(t, "klaviyo", { respond: klaviyo, ...options });
  await f.admin({ action: "klaviyoConnect", apiKey }).expect(200, { ok: true });
  await f
    .admin({ action: "klaviyoSave", listId: "LISTA1", ...settings })
    .expect(200, { ok: true });
  f.calls.length = 0;
  return f;
}
const events = (f) =>
  f.calls
    .filter((call) => call.url === host + "/events")
    .map((call) => call.body.data.attributes);
const metric = (event) => event.metric.data.attributes.name;
const profile = (event) => event.profile.data.attributes;

test("klaviyo connects as the owner, pages through lists and stores the key sealed", async (t) => {
  const f = fixture(t, "klaviyo", { respond: klaviyo });
  await f.admin({ action: "klaviyoConnect", apiKey }, null).expect(401);
  await f
    .admin({ action: "klaviyoConnect", apiKey }, "staff")
    .expect(403, { error: "staff_access" });
  await f.admin({ action: "klaviyoConnect", apiKey: "public" }).expect(400);
  assert.equal(f.calls.length, 0);
  await f.admin({ action: "klaviyoConnect", apiKey }).expect(200, { ok: true });
  assert.deepEqual(
    {
      Authorization: f.calls[0].headers.Authorization,
      revision: f.calls[0].headers.revision,
    },
    { Authorization: "Klaviyo-API-Key " + apiKey, revision: "2026-10-15" },
  );
  const row = f.d.one("select * from klaviyo_account");
  assert.ok(!JSON.stringify(row).includes(apiKey));
  assert.deepEqual(
    (await f.admin({ action: "klaviyoLists" }).expect(200)).body,
    { ok: true, lists, freeText: false },
  );
  assert.ok(!f.calls.some((call) => call.url.includes("evil")));
  await f.admin({ action: "klaviyoLists" }, "staff").expect(403);
  await f
    .admin({ action: "klaviyoSave", listId: "NOPE99" })
    .expect(200, { ok: false, reason: "list_missing" });
  await f
    .admin({ action: "klaviyoSave", listId: "LISTB2", scope: "everyone" })
    .expect(400);
  await f
    .admin({ action: "klaviyoSave", listId: "LISTB2" })
    .expect(200, { ok: true });
  const view = (await f.load()).features.klaviyo;
  assert.equal(view.label, "Demo Org");
  assert.deepEqual(view.list, { id: "LISTB2", name: "VIP" });
  assert.deepEqual(view.settings, {
    events: true,
    scope: "consented",
    delivery: "app",
  });
  assert.equal(view.deliveryAvailable, false);
  assert.ok(!JSON.stringify(view).includes(apiKey));
});

test("klaviyo is inert with its flag off", async (t) => {
  const f = fixture(t, "klaviyo", { flags: { FEATURE_KLAVIYO: "0" } });
  await f.admin({ action: "klaviyoConnect", apiKey }).expect(400);
  // No enabled feature handles the topic, so it is refused as before.
  await f
    .hook("orders/paid", { admin_graphql_api_id: "gid://shopify/Order/1" })
    .expect(400);
  f.signup("yes@example.test", { consent: true });
  await f.work();
  assert.equal(f.calls.length, 0);
  assert.equal(klaviyoDelivers(f, shop), false);
});

test("klaviyo subscribes only consenting signups to the chosen list, once", async (t) => {
  const f = await connected(t, { settings: { events: false } });
  f.signup("yes@example.test", { consent: true });
  f.signup("no@example.test");
  await f.work();
  await f.work();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, host + "/profile-subscription-bulk-create-jobs");
  assert.deepEqual(f.calls[0].body, {
    data: {
      type: "profile-subscription-bulk-create-job",
      attributes: {
        custom_source: "PreStockIt restock signup",
        profiles: {
          data: [
            {
              type: "profile",
              attributes: {
                email: "yes@example.test",
                subscriptions: {
                  email: { marketing: { consent: "SUBSCRIBED" } },
                },
              },
            },
          ],
        },
      },
      relationships: { list: { data: { type: "list", id: "LISTA1" } } },
    },
  });
  assert.ok(!f.lines.some((line) => /example\.test/i.test(line)));
});

test("klaviyo sends Restock Signup and Back In Stock with product properties", async (t) => {
  const f = await connected(t);
  const created = Date.now() - 60000;
  const yes = f.signup("yes@example.test", { consent: true, created });
  const no = f.signup("no@example.test", { created });
  await f.work();
  // Default scope: only the consenting buyer becomes a Klaviyo profile.
  let sent = events(f);
  assert.deepEqual(sent.map(metric), ["Restock Signup"]);
  assert.deepEqual(profile(sent[0]), { email: "yes@example.test" });
  assert.equal(sent[0].unique_id, yes.code);
  assert.equal(sent[0].time, new Date(created).toISOString());
  assert.deepEqual(sent[0].properties, {
    ProductName: "Linen Shirt " + yes.id,
    VariantID: yes.id,
    ProductID: "77",
    URL: "https://demo.example/products/linen-shirt?variant=" + yes.id,
    ShopDomain: shop,
    ExpectedDate: "2030-05-01",
    RemoveURL: sent[0].properties.RemoveURL,
    SendMessage: false,
  });
  assert.match(
    sent[0].properties.RemoveURL,
    /^https:\/\/test\.invalid\/forget\//,
  );
  // Back In Stock is parked, sealed, until the alert really goes out.
  assert.deepEqual((await f.load()).features.klaviyo.queue, {
    held: 1,
    pending: 0,
    done: 2,
    failed: 0,
  });
  const held = f.d.one("select payload from klaviyo_outbox where state='held'");
  assert.ok(!held.payload.includes("example.test"));
  await f.work();
  assert.equal(events(f).length, 1);

  // The built-in mailer marks the alert sent and wipes its address.
  const at = Date.now() - 5000;
  f.d.run("update alerts set sent=?,email='' where code=?", at, yes.code);
  await f.work();
  await f.work();
  sent = events(f);
  assert.deepEqual(sent.map(metric), ["Restock Signup", "Back In Stock"]);
  assert.equal(sent[1].unique_id, yes.code);
  assert.equal(sent[1].time, new Date(at).toISOString());
  assert.equal(sent[1].properties.ProductName, "Linen Shirt " + yes.id);
  assert.deepEqual(profile(sent[1]), { email: "yes@example.test" });

  // With "all", the other buyer gets events too, but never the list.
  await f.admin({ action: "klaviyoSave", scope: "all" }).expect(200);
  await f.work();
  sent = events(f);
  assert.deepEqual(sent.map(metric), [
    "Restock Signup",
    "Back In Stock",
    "Restock Signup",
  ]);
  assert.deepEqual(profile(sent[2]), { email: "no@example.test" });
  assert.equal(
    f.calls.filter((call) => call.url.includes("subscription")).length,
    1,
  );
  // The buyer withdraws: the parked event goes with the request.
  f.d.run("delete from alerts where code=?", no.code);
  await f.work();
  assert.equal(
    f.d.one("select count(*) n from klaviyo_outbox where state='held'").n,
    0,
  );
  assert.equal(events(f).length, 3);
  assert.ok(!f.lines.some((line) => /example\.test/i.test(line)));
});

const order = (overrides = {}) => ({
  id: "gid://shopify/Order/4001",
  name: "#1001",
  email: "buyer@example.test",
  phone: "+15005550006",
  test: false,
  cancelledAt: null,
  createdAt: "2030-01-02T03:04:05Z",
  currencyCode: "EUR",
  lineItems: {
    nodes: [
      {
        title: "Linen Shirt",
        quantity: 2,
        sellingPlan: {
          name: "Preorder",
          sellingPlanId: "gid://shopify/SellingPlan/555",
        },
        variant: { id: "gid://shopify/ProductVariant/9001" },
        product: {
          id: "gid://shopify/Product/77",
          onlineStoreUrl: "https://demo.example/products/linen-shirt",
        },
        originalUnitPriceSet: { shopMoney: { amount: "19.99" } },
      },
      {
        title: "Socks",
        quantity: 1,
        sellingPlan: null,
        variant: { id: "gid://shopify/ProductVariant/9002" },
        product: { id: "gid://shopify/Product/78", onlineStoreUrl: null },
        originalUnitPriceSet: { shopMoney: { amount: "5.00" } },
      },
      {
        title: "Another app's subscription",
        quantity: 1,
        sellingPlan: {
          name: "Monthly",
          sellingPlanId: "gid://shopify/SellingPlan/999",
        },
        variant: { id: "gid://shopify/ProductVariant/9003" },
        product: { id: "gid://shopify/Product/79", onlineStoreUrl: null },
        originalUnitPriceSet: { shopMoney: { amount: "9.00" } },
      },
    ],
  },
  ...overrides,
});
const paid = { admin_graphql_api_id: "gid://shopify/Order/4001", id: 4001 };

test("klaviyo sends Preorder Placed, Delayed and Cancelled from signed webhooks", async (t) => {
  const f = await connected(t, { settings: { scope: "all" } });
  f.d.run("insert into plans(shop,plan) values(?,'555')", shop);
  f.d.run(
    "insert into items(shop,id,title,url,stock,eta) values(?,'9001','Linen Shirt','https://demo.example/p',0,'2030-05-01')",
    shop,
  );
  let current = order();
  let reads = 0;
  f.shopify((query, variables) => {
    if (/KlaviyoOrder/.test(query)) {
      reads++;
      assert.equal(variables.id, "gid://shopify/Order/4001");
      return { order: current };
    }
    if (/KlaviyoSchedule/.test(query)) {
      reads++;
      return { fulfillmentOrder: { fulfillAt: null, order: current } };
    }
  });
  await f.hook("orders/paid", paid, { signed: false }).expect(401);
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
  // Shopify delivers twice. One event results.
  await f.hook("orders/paid", paid).expect(200);
  await f.hook("orders/paid", paid).expect(200);
  // A payload we cannot use is acknowledged and ignored.
  await f.hook("orders/paid", { admin_graphql_api_id: "x" }).expect(200);
  assert.deepEqual(
    { ...f.d.one("select topic,ref,order_id from klaviyo_inbox") },
    {
      topic: "orders/paid",
      ref: "gid://shopify/Order/4001",
      order_id: "4001",
    },
  );
  await f.work();
  await f.work();
  let sent = events(f);
  assert.deepEqual(sent.map(metric), ["Preorder Placed"]);
  assert.deepEqual(profile(sent[0]), {
    email: "buyer@example.test",
    phone_number: "+15005550006",
  });
  assert.equal(sent[0].unique_id, "placed-4001");
  assert.equal(sent[0].time, "2030-01-02T03:04:05.000Z");
  assert.equal(sent[0].value, 39.98);
  assert.equal(sent[0].value_currency, "EUR");
  assert.deepEqual(sent[0].properties, {
    OrderId: "4001",
    OrderName: "#1001",
    ShopDomain: shop,
    Test: false,
    ProductName: "Linen Shirt",
    URL: "https://demo.example/products/linen-shirt",
    ExpectedDate: "2030-05-01",
    ItemNames: ["Linen Shirt"],
    ItemCount: 2,
    Items: [
      {
        ProductName: "Linen Shirt",
        VariantID: "9001",
        ProductID: "77",
        Quantity: 2,
        SellingPlan: "Preorder",
        URL: "https://demo.example/products/linen-shirt",
        Price: 19.99,
        ExpectedDate: "2030-05-01",
      },
    ],
    SendMessage: false,
  });
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
  // A later redelivery of the same webhook cannot produce a second event.
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.equal(events(f).length, 1);

  // Rescheduled later than the planned date: a delay.
  const reschedule = (date) =>
    f.hook("fulfillment_orders/rescheduled", {
      fulfillment_order: {
        id: "gid://shopify/FulfillmentOrder/70",
        fulfill_at: date,
      },
    });
  await reschedule("2030-06-15T12:00:00Z").expect(200);
  await f.work();
  await f.work();
  sent = events(f);
  assert.deepEqual(sent.map(metric), ["Preorder Placed", "Preorder Delayed"]);
  assert.equal(sent[1].properties.NewShipDate, "2030-06-15");
  assert.equal(sent[1].properties.PreviousShipDate, "2030-05-01");
  assert.equal(sent[1].properties.ProductName, "Linen Shirt");
  // Moved earlier: good news is not a delay.
  await reschedule("2030-06-01T12:00:00Z").expect(200);
  await f.work();
  assert.equal(events(f).length, 2);
  // Later again, measured against the last date we saw.
  await reschedule("2030-07-01T12:00:00Z").expect(200);
  await f.work();
  await f.work();
  sent = events(f);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].properties.PreviousShipDate, "2030-06-01");

  // Cancelled, after one failed Shopify read that is retried with backoff.
  current = order({ cancelledAt: "2030-02-01T00:00:00Z" });
  await f.hook("orders/cancelled", paid).expect(200);
  f.shopify(() => null);
  await f.work();
  assert.equal(events(f).length, 3);
  const waiting = f.d.one("select attempts,next_at from klaviyo_inbox");
  assert.equal(waiting.attempts, 1);
  assert.ok(waiting.next_at > Date.now());
  f.d.run("update klaviyo_inbox set next_at=0");
  f.shopify((query) =>
    /KlaviyoOrder/.test(query) ? { order: current } : null,
  );
  await f.work();
  await f.work();
  sent = events(f);
  assert.equal(metric(sent[3]), "Preorder Cancelled");
  assert.equal(sent[3].unique_id, "cancelled-4001");
  assert.equal(sent[3].time, "2030-02-01T00:00:00.000Z");
  assert.ok(reads >= 5);
  assert.ok(!f.lines.some((line) => /example\.test|#1001/i.test(line)));
});

test("klaviyo ignores orders without our preorder lines and buyers without consent", async (t) => {
  const f = await connected(t);
  f.d.run("insert into plans(shop,plan) values(?,'555')", shop);
  let current = order({
    lineItems: { nodes: order().lineItems.nodes.slice(1) },
  });
  f.shopify((query) =>
    /KlaviyoOrder/.test(query) ? { order: current } : null,
  );
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.equal(f.d.one("select count(*) n from klaviyo_outbox").n, 0);
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
  // A preorder, but the default scope needs a marketing consent record.
  current = order();
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.equal(f.d.one("select count(*) n from klaviyo_outbox").n, 0);
  f.consent("buyer@example.test");
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.deepEqual(events(f).map(metric), ["Preorder Placed"]);
  // Events switched off: the webhook records nothing at all.
  await f.admin({ action: "klaviyoSave", events: false }).expect(200);
  await f.hook("orders/cancelled", paid).expect(200);
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
  assert.equal(
    queueEvent(f, shop, {
      metric: "Preorder Cancelled",
      uniqueId: "cancelled-4001",
      email: "buyer@example.test",
    }),
    "off",
  );
});

test("queueEvent is idempotent and refuses buyer data as an identifier", async (t) => {
  const f = await connected(t, { settings: { scope: "all" } });
  const event = {
    metric: "Preorder Cancelled",
    uniqueId: "cancelled-9",
    email: "buyer@example.test",
    orderId: "9",
    properties: { ProductName: "Linen Shirt" },
  };
  assert.equal(queueEvent(f, shop, event), "queued");
  assert.equal(queueEvent(f, shop, event), "duplicate");
  assert.throws(() =>
    queueEvent(f, shop, { ...event, uniqueId: "buyer@example.test" }),
  );
  assert.throws(() => queueEvent(f, shop, { ...event, metric: "Anything" }));
  await f.work();
  await f.work();
  assert.equal(events(f).length, 1);
  assert.equal(queueEvent(f, shop, event), "duplicate");
});

test("klaviyo delivery mode hands the mailer's message to Klaviyo", async (t) => {
  // Without KLAVIYO_DELIVERY the mode cannot be chosen: both would send.
  const plain = await connected(t);
  await plain
    .admin({ action: "klaviyoSave", delivery: "klaviyo" })
    .expect(200, { ok: false, reason: "delivery_unavailable" });
  assert.equal(klaviyoChannel(plain, shop, "restock"), null);

  const f = await connected(t, {
    flags: { KLAVIYO_DELIVERY: "1" },
    settings: { scope: "all" },
  });
  assert.equal(klaviyoChannel(f, shop, "restock"), null);
  await f
    .admin({ action: "klaviyoSave", delivery: "klaviyo" }, "staff")
    .expect(403);
  await f
    .admin({ action: "klaviyoSave", delivery: "klaviyo" })
    .expect(200, { ok: true });
  assert.equal((await f.load()).features.klaviyo.deliveryAvailable, true);
  const alert = f.signup("yes@example.test");
  await f.work();
  assert.equal(
    f.d.one("select count(*) n from klaviyo_outbox where state='held'").n,
    1,
  );
  f.calls.length = 0;

  // Exactly what alerts.js sends to Resend.
  const resend = (send) =>
    send("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer resend-key",
        "Content-Type": "application/json",
        "Idempotency-Key": alert.code,
      },
      body: JSON.stringify({
        from: "alerts@test.invalid",
        to: ["yes@example.test"],
        subject: "Back in stock",
        text: "Linen Shirt is available again.",
        html: "<p>Linen Shirt is available again.</p>",
      }),
    });
  const send = klaviyoChannel(f, shop, "restock");
  const first = await resend(send);
  assert.equal(first.ok, true);
  const receipt = (await first.json()).id;
  assert.match(receipt, /^klaviyo-[0-9a-f]{32}$/);
  const [event] = events(f);
  assert.equal(metric(event), "Back In Stock");
  assert.equal(event.unique_id, alert.code);
  assert.deepEqual(profile(event), { email: "yes@example.test" });
  assert.deepEqual(
    {
      SendMessage: event.properties.SendMessage,
      Channel: event.properties.Channel,
      Subject: event.properties.Subject,
      Text: event.properties.Text,
      Html: event.properties.Html,
      ProductName: event.properties.ProductName,
      VariantID: event.properties.VariantID,
    },
    {
      SendMessage: true,
      Channel: "email",
      Subject: "Back in stock",
      Text: "Linen Shirt is available again.",
      Html: "<p>Linen Shirt is available again.</p>",
      ProductName: "Linen Shirt " + alert.id,
      VariantID: alert.id,
    },
  );
  // The Resend key never travels to Klaviyo.
  assert.ok(!JSON.stringify(f.calls).includes("resend-key"));
  // The parked flow-trigger copy is dropped: one event, not two.
  assert.equal(
    f.d.one("select count(*) n from klaviyo_outbox where state='held'").n,
    0,
  );
  // A retry carries the same unique_id, so Klaviyo keeps the first.
  const again = await resend(send);
  assert.equal((await again.json()).id, receipt);
  assert.equal(events(f)[1].unique_id, alert.code);

  // Outcomes map onto what the mailer already understands.
  f.answer(() => ({ status: 429 }));
  assert.equal((await resend(send)).status, 429);
  f.answer(() => ({ status: 400 }));
  assert.equal((await resend(send)).status, 422);
  f.answer(() => {
    throw Error("offline");
  });
  await assert.rejects(resend(send));
  assert.equal(
    (await send("https://api.resend.com/emails", { body: "{}" })).status,
    422,
  );

  // SMS and other kinds go through klaviyoSend directly.
  f.answer(klaviyo);
  f.calls.length = 0;
  const sms = {
    kind: "delayed",
    channel: "sms",
    to: "+15005550006",
    uniqueId: "delay-abc",
    text: "Your preorder now ships on 15 June.",
  };
  assert.equal(await klaviyoSend(f, shop, sms), "accepted");
  assert.equal(metric(events(f)[0]), "Preorder Delayed");
  assert.deepEqual(profile(events(f)[0]), { phone_number: "+15005550006" });
  assert.equal(events(f)[0].properties.Channel, "sms");
  assert.equal(await klaviyoSend(f, shop, { ...sms, to: "12345" }), "failed");
  assert.equal(f.calls.length, 1);

  // A revoked key is a definite refusal, is shown to the owner, and the
  // shop falls back to the app's own mailer until it is fixed.
  f.answer(() => ({ status: 401 }));
  assert.equal((await resend(send)).status, 429);
  const view = (await f.load()).features.klaviyo;
  assert.equal(view.status, "error");
  assert.equal(view.error, "auth");
  assert.equal(klaviyoChannel(f, shop, "restock"), null);
  assert.equal(await klaviyoSend(f, shop, sms), "unavailable");
  assert.ok(!f.lines.some((line) => /example\.test|5005550006/.test(line)));
});

test("klaviyo privacy hooks: redact buyer and order, retention, disconnect", async (t) => {
  const f = await connected(t, { settings: { scope: "all" } });
  const day = 86400000;
  f.d.run(
    "insert into klaviyo_inbox(shop,topic,ref,order_id,received) values(?,'orders/paid','gid://shopify/Order/1','1',?)",
    shop,
    Date.now() - 3 * day,
  );
  f.d.run(
    "insert into klaviyo_schedule(shop,ref,order_id,fulfill_ms,seen) values(?,'old','1',0,?),(?,'new','4001',0,?)",
    shop,
    Date.now() - 181 * day,
    shop,
    Date.now(),
  );
  f.answer(() => ({ status: 503 }));
  f.signup("yes@example.test");
  for (const [uniqueId, email, orderId] of [
    ["placed-4001", "buyer@example.test", "4001"],
    ["placed-4002", "other@example.test", "4002"],
  ])
    queueEvent(f, shop, {
      metric: "Preorder Placed",
      uniqueId,
      email,
      orderId,
    });
  await f.work();
  // Retention ran on the first pass.
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
  assert.deepEqual(
    f.d.all("select ref from klaviyo_schedule").map((r) => r.ref),
    ["new"],
  );
  assert.equal(f.d.one("select count(*) n from klaviyo_outbox").n, 4);
  // The buyer's parked and queued events go with a customers/redact.
  await f
    .hook("customers/redact", {
      customer: { id: 1, email: "yes@example.test" },
      orders_to_redact: [4001],
    })
    .expect(200);
  assert.deepEqual(
    f.d.all("select order_id from klaviyo_outbox").map((r) => r.order_id),
    ["4002"],
  );
  assert.equal(f.d.one("select count(*) n from klaviyo_schedule").n, 0);
  await f.hook("orders/paid", paid).expect(200);
  await f.admin({ action: "klaviyoDisconnect" }).expect(200, { ok: true });
  for (const table of [
    "klaviyo_outbox",
    "klaviyo_inbox",
    "klaviyo_schedule",
    "klaviyo_account",
  ])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
  // Disconnected: webhooks record nothing.
  await f.hook("orders/paid", paid).expect(200);
  assert.equal(f.d.one("select count(*) n from klaviyo_inbox").n, 0);
});

test("klaviyo sends no event to a buyer who withdrew consent while it waited", async (t) => {
  const f = await connected(t);
  const yes = f.signup("yes@example.test", { consent: true });
  queueEvent(f, shop, {
    metric: "Preorder Placed",
    uniqueId: "placed-4001",
    email: "yes@example.test",
    orderId: "4001",
  });
  f.answer((call) =>
    call.method === "POST" ? { status: 503 } : klaviyo(call),
  );
  await f.work();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    f.d
      .all("select kind,state from klaviyo_outbox order by seq")
      .map((r) => r.kind + ":" + r.state),
    ["event:pending", "subscribe:pending", "event:pending", "event:held"],
  );
  // Scope "consented": the buyer withdraws during the backoff.
  f.consent("yes@example.test", Date.now(), "withdrawn");
  f.d.run("update klaviyo_outbox set next_at=0");
  f.answer(klaviyo);
  f.calls.length = 0;
  await f.work();
  assert.equal(f.calls.length, 0);
  // The parked Back In Stock is not released to them either.
  f.d.run(
    "update alerts set sent=?,email='' where code=?",
    Date.now(),
    yes.code,
  );
  await f.work();
  await f.work();
  assert.equal(f.calls.length, 0);
  assert.equal(f.d.one("select count(*) n from klaviyo_outbox").n, 0);

  // Scope "all" is the merchant's choice to send transactional events
  // without marketing consent. The list still needs it.
  const all = await connected(t, { settings: { scope: "all" } });
  all.signup("no@example.test");
  all.answer((call) =>
    call.method === "POST" ? { status: 503 } : klaviyo(call),
  );
  await all.work();
  all.d.run("update klaviyo_outbox set next_at=0");
  all.answer(klaviyo);
  all.calls.length = 0;
  await all.work();
  assert.deepEqual(events(all).map(metric), ["Restock Signup"]);
  // Switching back to "consented" stops what is still queued.
  const no = all.d.one("select code from alerts").code;
  await all.admin({ action: "klaviyoSave", scope: "consented" }).expect(200);
  all.d.run("update alerts set sent=?,email='' where code=?", Date.now(), no);
  await all.work();
  await all.work();
  assert.equal(events(all).length, 1);
  assert.equal(
    all.d.one("select count(*) n from klaviyo_outbox where state<>'done'").n,
    0,
  );
});

test("klaviyo stages events for a waitlist older than 30 days", async (t) => {
  const f = await connected(t);
  const day = 86400000;
  const created = Date.now() - 60 * day;
  // On the waitlist for 60 days when the merchant connects Klaviyo.
  const old = f.signup("old@example.test", { consent: created, created });
  // Past the 90-day life of a request: not visited.
  f.signup("expired@example.test", {
    consent: true,
    created: Date.now() - 91 * day,
  });
  await f.work();
  let sent = events(f);
  assert.deepEqual(sent.map(metric), ["Restock Signup"]);
  assert.equal(sent[0].unique_id, old.code);
  assert.equal(sent[0].time, new Date(created).toISOString());
  // The list is only offered a signup from the last 30 days.
  assert.equal(
    f.calls.filter((call) => call.url.includes("subscription")).length,
    0,
  );
  assert.equal(
    f.d.one("select count(*) n from klaviyo_outbox where state='held'").n,
    1,
  );
  // The marker of the sent event outlives 45 days while the request is
  // open, so the hourly rescan does not queue Restock Signup again.
  f.d.run(
    "update klaviyo_outbox set updated=? where state='done'",
    Date.now() - 46 * day,
  );
  expireMarketing(f.d, "klaviyo", shop, Date.now(), ["subscribe", "event"]);
  f.d.run("update klaviyo_account set wrapped=0,cursor_created=0");
  await f.work();
  await f.work();
  assert.equal(events(f).length, 1);
  // The product returns and the alert goes out.
  const at = Date.now() - 5000;
  f.d.run("update alerts set sent=?,email='' where code=?", at, old.code);
  await f.work();
  await f.work();
  sent = events(f);
  assert.deepEqual(sent.map(metric), ["Restock Signup", "Back In Stock"]);
  assert.equal(sent[1].unique_id, old.code);
  assert.deepEqual(profile(sent[1]), { email: "old@example.test" });
  // Once the request is closed its old markers expire as before.
  f.d.run("update klaviyo_outbox set updated=?", Date.now() - 46 * day);
  expireMarketing(f.d, "klaviyo", shop, Date.now(), ["subscribe", "event"]);
  assert.equal(f.d.one("select count(*) n from klaviyo_outbox").n, 0);
});
