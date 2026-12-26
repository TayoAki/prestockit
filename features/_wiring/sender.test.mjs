// messaging -> every mail path: the built-in mailers and every feature's
// mail carry the From and Reply-To the sender feature resolved for the shop.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { delays } from "../../delays.js";
import { manageLink } from "../cancellation/link.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

const merchantFrom = "Demo Store <hello@mail.demo.example>";
const replyTo = "care@demo.example";
const names = ["sender", "order-mail", "cancellation", "signup"];

async function everyPath(t, env = {}) {
  const f = wired(
    t,
    names,
    [
      order(5001, [
        { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
    {
      env,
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
    },
  );
  // The identity the sender feature records once a domain is verified.
  f.d.run(
    "INSERT INTO sender_history(shop,effective,from_address,reply_to) VALUES(?,?,?,?)",
    shop,
    Date.now() - 60000,
    merchantFrom,
    replyTo,
  );
  for (const id of ["101", "102"])
    f.d.run(
      `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
       values(?,?,'Mug',?,0,'DENY',0,1,0,'gid://shopify/Product/9')`,
      shop,
      id,
      "https://" + shop + "/products/mug",
    );
  const sent = {};
  const since = () => f.mail.splice(0);

  // 1. Signup confirmation (double opt-in), a feature's mail.
  await f
    .admin({
      action: "signupSave",
      confirm: "all",
      consent: false,
      askName: false,
      rejoin: false,
      saveCustomers: false,
    })
    .expect(200);
  await f
    .proxy("f/signup/subscribe", { id: "102", email: buyer, version: 2 })
    .expect(202);
  await f.work();
  [sent.signup] = since();

  // 2. The built-in restock alert.
  await f
    .admin({
      action: "signupSave",
      confirm: "off",
      consent: false,
      askName: false,
      rejoin: false,
      saveCustomers: false,
    })
    .expect(200);
  await f
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  f.d.run("update items set stock=5 where id='101'");
  await f.work();
  await f.work();
  [sent.restock] = since();

  // 3. The order confirmation.
  await f
    .hook("orders/paid", {
      id: 5001,
      admin_graphql_api_id: "gid://shopify/Order/5001",
      customer: { id: 7 },
    })
    .expect(200);
  await f.work();
  [sent.confirmation] = since();

  // 4. The merchant's notice after a buyer cancellation.
  await request(f.app)
    .post(new URL(manageLink({ d: f.d, env: f.env }, shop, "5001")).pathname)
    .expect(303);
  await f.work();
  [sent.notice] = since();

  // 5. The built-in delay notice.
  const jobs = delays(
    f.d,
    f.v,
    { ...f.env, NODE_ENV: "production" },
    async (url, init) => {
      sent.delay = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ id: "x" }) };
    },
    async () => null,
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
              id: "gid://shopify/Order/5002",
              name: "#5002",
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
  return { f, sent };
}
const paths = ["signup", "restock", "confirmation", "notice", "delay"];

test("every mail path carries the shop's resolved sender and reply-to", async (t) => {
  const { sent } = await everyPath(t);
  for (const path of paths) {
    assert.ok(sent[path], path + " was sent");
    assert.equal(sent[path].from, merchantFrom, path);
    assert.equal(sent[path].reply_to, replyTo, path);
  }
});

test("with the sender feature off every path uses the app's own sender", async (t) => {
  const { f, sent } = await everyPath(t, { FEATURE_SENDER: "0" });
  for (const path of paths) {
    assert.ok(sent[path], path + " was sent");
    assert.equal(sent[path].from, f.env.MAIL_FROM, path);
    assert.equal("reply_to" in sent[path], false, path);
  }
});
