// Klaviyo delivery from the real event points: for a shop that chose it,
// the restock alert, the order confirmation and the delay notice are handed
// to Klaviyo and the mail provider gets nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { delays } from "../../delays.js";
import { klaviyoChannel } from "../klaviyo/events.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

function setup(t, names, { delivery = "klaviyo", env = {}, orders = [] } = {}) {
  const posted = [];
  const f = wired(t, names, orders, {
    env: { KLAVIYO_DELIVERY: "1", ...env },
    http: {
      "a.klaviyo.com": async (url, init) => {
        posted.push(JSON.parse(init.body).data.attributes);
        return new Response(null, { status: 202 });
      },
    },
    shopify: {
      ConfirmAvailability: ({ ids }) => ({
        nodes: ids.map((id) => ({
          id,
          sellableOnlineQuantity: 5,
          inventoryItem: { tracked: true },
          product: {
            status: "ACTIVE",
            requiresSellingPlan: false,
            onlineStoreUrl: "https://" + shop + "/products/mug",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        })),
      }),
    },
  });
  f.d.run(
    "INSERT INTO klaviyo_account(shop,secret,label,settings,connected) VALUES(?,?,?,?,?)",
    shop,
    f.v.seal(shop, { apiKey: "pk_fixture_fixture" }),
    "Fixture",
    JSON.stringify({ events: false, delivery }),
    Date.now(),
  );
  return { ...f, posted };
}
// One waiting restock request for a variant that is back in stock.
function waiting(f) {
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
     values(?,'101','Mug',?,0,'DENY',0,1,0,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/mug",
  );
  return f
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202)
    .then(() => f.d.run("update items set stock=5 where id='101'"));
}
const sendMessage = (event) => event.properties.SendMessage === true;

test("a restock alert goes to Klaviyo, not to the mail provider", async (t) => {
  const f = setup(t, ["klaviyo"]);
  await waiting(f);
  // The built-in sender looks twice before it sends.
  await f.work();
  await f.work();
  assert.equal(f.mail.length, 0);
  const events = f.posted.filter(sendMessage);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.metric.data.attributes.name, "Back In Stock");
  assert.equal(event.profile.data.attributes.email, buyer);
  assert.equal(event.properties.Channel, "email");
  assert.match(event.properties.Text, /Mug is available again/);
  assert.equal(event.properties.VariantID, "101");
  // The alert is closed exactly as after an accepted email.
  const alert = f.d.one("select sent,email from alerts");
  assert.ok(alert.sent);
  assert.equal(alert.email, "");
  await f.work();
  await f.work();
  assert.equal(f.posted.filter(sendMessage).length, 1);
});

for (const [name, options] of [
  ["the shop kept the app's own mailer", { delivery: "app" }],
  ["KLAVIYO_DELIVERY is not set", { env: { KLAVIYO_DELIVERY: "0" } }],
  ["the Klaviyo flag is off", { env: { FEATURE_KLAVIYO: "0" } }],
])
  test(
    "the restock alert stays with the mail provider when " + name,
    async (t) => {
      const f = setup(t, ["klaviyo"], options);
      await waiting(f);
      await f.work();
      await f.work();
      assert.equal(f.mail.length, 1);
      assert.deepEqual(f.mail[0].to, [buyer]);
      assert.equal(f.posted.filter(sendMessage).length, 0);
    },
  );

test("the order confirmation goes to Klaviyo as Preorder Placed", async (t) => {
  const f = setup(t, ["klaviyo", "order-mail", "cancellation"], {
    orders: [
      order(5001, [
        { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
  });
  await f
    .hook("orders/paid", {
      id: 5001,
      admin_graphql_api_id: "gid://shopify/Order/5001",
      customer: { id: 7 },
    })
    .expect(200);
  await f.work();
  assert.equal(f.mail.length, 0);
  const events = f.posted.filter(sendMessage);
  assert.equal(events.length, 1);
  assert.equal(events[0].metric.data.attributes.name, "Preorder Placed");
  assert.equal(events[0].profile.data.attributes.email, buyer);
  // The message still carries the cancellation link.
  assert.match(
    events[0].properties.Text,
    /https:\/\/test\.invalid\/f\/cancellation\/m\//,
  );
  assert.equal(f.d.one("select state from order_mail_jobs").state, "sent");
  await f.work();
  assert.equal(f.posted.filter(sendMessage).length, 1);
});

test("the delay notice goes to Klaviyo as Preorder Delayed", async (t) => {
  const f = setup(t, ["klaviyo"]);
  const env = { ...f.env, NODE_ENV: "production" };
  const resend = [];
  // The hooks server.js hands to delays(): the Klaviyo channel per shop.
  const jobs = delays(
    f.d,
    f.v,
    env,
    async (url, init) => {
      resend.push(init);
      return { ok: true, status: 200, json: async () => ({ id: "x" }) };
    },
    async () => null,
    {
      channel: (target, kind) =>
        klaviyoChannel({ d: f.d, v: f.v, env }, target, kind),
    },
  );
  jobs.enqueue(shop, {
    fulfillment_order: {
      id: "gid://shopify/FulfillmentOrder/987",
      fulfill_at: "2099-01-08T12:00:00Z",
    },
  });
  await jobs.tick(shop, async (query) =>
    query.includes("DelayRecipient")
      ? { order: { email: buyer, cancelledAt: null } }
      : {
          fulfillmentOrder: {
            status: "SCHEDULED",
            fulfillAt: "2099-01-08T12:00:00Z",
            order: {
              id: "gid://shopify/Order/5001",
              name: "#5001",
              test: true,
            },
            lineItems: {
              nodes: [
                {
                  remainingQuantity: 1,
                  lineItem: {
                    name: "Lamp",
                    sellingPlan: {
                      name: "Preorder · ships 2099-01-01",
                      sellingPlanId: "gid://shopify/SellingPlan/501",
                    },
                  },
                },
              ],
              pageInfo: {},
            },
          },
        },
  );
  assert.equal(resend.length, 0);
  const events = f.posted.filter(sendMessage);
  assert.equal(events.length, 1);
  assert.equal(events[0].metric.data.attributes.name, "Preorder Delayed");
  assert.match(events[0].properties.Text, /2099-01-08/);
});
