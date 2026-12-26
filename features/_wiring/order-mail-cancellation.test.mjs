// order-mail and delays.js -> cancellation: the emails carry a link that the
// cancellation portal accepts, and nothing breaks when that feature is off.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { delays } from "../../delays.js";
import { manageLink as resolveManageLink } from "../order-mail/manage.js";
import { manageLink } from "../cancellation/link.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

const preorder = () =>
  order(5001, [
    { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
  ]);
const paid = (id) => ({
  id,
  admin_graphql_api_id: "gid://shopify/Order/" + id,
  customer: { id: 7 },
});
const linkIn = (text) =>
  /https:\/\/test\.invalid\/f\/cancellation\/m\/[A-Za-z0-9_.-]+/.exec(
    text,
  )?.[0];

test("a preorder confirmation carries a link the cancellation portal accepts", async (t) => {
  const f = wired(t, ["order-mail", "cancellation"], [preorder()]);
  await f.hook("orders/paid", paid(5001)).expect(200);
  await f.work();
  assert.equal(f.mail.length, 1);
  const [message] = f.mail;
  assert.deepEqual(message.to, [buyer]);
  const url = linkIn(message.text);
  assert.ok(url, "the confirmation has a manage link");
  assert.ok(message.html.includes(url));
  // It is the link the cancellation feature itself issues for this order.
  assert.equal(url, manageLink({ d: f.d, env: f.env }, shop, "5001"));
  const path = new URL(url).pathname;

  // The portal shows this order, asks for confirmation and cancels it.
  const page = await request(f.app).get(path).expect(200);
  assert.match(page.text, /Lamp · Brass/);
  assert.match(page.text, /40\.00/);
  await request(f.app)
    .get(path + "?confirm=1")
    .expect(200);
  assert.equal(f.count("CancellationCancel"), 0);
  await request(f.app).post(path).expect(303);
  assert.equal(f.count("CancellationCancel"), 1);
  assert.ok(f.fake.store.get("5001").cancelledAt);
  assert.equal(f.fake.net(f.fake.store.get("5001")), 0);
  // The same link now reports the finished cancellation.
  const done = await request(f.app).get(path).expect(200);
  assert.doesNotMatch(done.text, /<form/);

  // A link for another order, or a changed one, opens nothing.
  await request(f.app)
    .get(path.slice(0, -1) + (path.endsWith("A") ? "B" : "A"))
    .expect(404);
});

test("the delay email carries the same link as the confirmation", async (t) => {
  const f = wired(t, ["order-mail", "cancellation"], [preorder()]);
  await f.hook("orders/paid", paid(5001)).expect(200);
  await f.work();
  const confirmed = linkIn(f.mail[0].text);
  // The resolver delays.js uses by default (its fifth parameter).
  assert.equal(
    await resolveManageLink(
      { d: f.d, v: f.v, env: f.env },
      shop,
      "gid://shopify/Order/5001",
    ),
    confirmed,
  );
  // And a real delay notice, built by delays.js with that default, for the
  // same order. Production rules: only there may a non-pilot shop be mailed.
  const sent = [];
  const jobs = delays(
    f.d,
    f.v,
    { ...f.env, NODE_ENV: "production" },
    async (url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ id: "delay-1" }) };
    },
  );
  const fulfillment = "gid://shopify/FulfillmentOrder/987";
  jobs.enqueue(shop, {
    fulfillment_order: { id: fulfillment, fulfill_at: "2099-01-08T12:00:00Z" },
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
                    name: "Lamp · Brass",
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
  assert.equal(sent.length, 1);
  assert.equal(linkIn(sent[0].text), confirmed);
  await request(f.app).get(new URL(confirmed).pathname).expect(200);
});

test("with the cancellation feature off the emails go out without a link", async (t) => {
  const f = wired(t, ["order-mail", "cancellation"], [preorder()], {
    env: { FEATURE_CANCELLATION: "0" },
  });
  await f.hook("orders/paid", paid(5001)).expect(200);
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.equal(linkIn(f.mail[0].text), undefined);
  assert.doesNotMatch(f.mail[0].text, /f\/cancellation/);
  assert.equal(
    await resolveManageLink(
      { d: f.d, v: f.v, env: f.env },
      shop,
      "gid://shopify/Order/5001",
    ),
    null,
  );
  // No link was minted for a portal that does not answer.
  assert.equal(f.d.all("select * from cancellation_links").length, 0);
  await request(f.app).get("/f/cancellation/m/anything").expect(404);
});

test("an order without a preorder line gets no confirmation and no link", async (t) => {
  const f = wired(
    t,
    ["order-mail", "cancellation"],
    [order(5002, [{ n: 1, title: "Candle", price: "20.00", quantity: 1 }])],
  );
  await f.hook("orders/paid", paid(5002)).expect(200);
  await f.work();
  assert.equal(f.mail.length, 0);
  assert.equal(f.d.all("select * from cancellation_links").length, 0);
});
