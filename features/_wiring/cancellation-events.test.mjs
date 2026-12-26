// What a buyer cancellation sets off in the other features: capacity under
// a cap is released exactly once, Shopify Flow and Klaviyo get their event
// exactly once, and a feature whose flag is off hears nothing.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { manageLink } from "../cancellation/link.js";
import { sold } from "../quantity-caps/engine.js";
import { settled } from "../quantity-caps/index.js";
import { order, shop, wired } from "./fixture.mjs";

const portal = (f, id) =>
  new URL(manageLink({ d: f.d, env: f.env }, shop, String(id))).pathname;
const cancel = (f, id) => request(f.app).post(portal(f, id)).expect(303);
// Variant 10 is the capped preorder item, on this app's selling plan 501.
function lamp(f, cap = 5) {
  const now = Date.now();
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,plan,groupid,eta,planonly,variant_count,has_group,product_gid)
     values(?,'10','Lamp · Brass',?,0,'CONTINUE','501','gid://shopify/SellingPlanGroup/54','2027-03-01',1,1,1,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/lamp",
  );
  f.d.run(
    `INSERT INTO quantity_caps_rules(shop,id,cap,per_order,hold_back,source,started,updated)
     VALUES(?,'10',?,NULL,0,'backorder',?,?)`,
    shop,
    cap,
    now - 3600000,
    now,
  );
}
const rule = (f) =>
  f.d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id='10'", shop);
const units = (f) => sold(f.d, shop, rule(f));
// A preorder order as Shopify reports and holds it.
function placed(id, quantity, extra = []) {
  const o = order(id, [
    {
      n: id * 10 + 1,
      title: "Lamp · Brass",
      price: "40.00",
      quantity,
      plan: 501,
    },
    ...extra,
  ]);
  o.lines[0].variant = "10";
  return o;
}
const created = (f, id, quantity) =>
  f
    .hook("orders/create", {
      id,
      created_at: new Date(f.state.placed).toISOString(),
      line_items: [{ variant_id: 10, quantity }],
    })
    .expect(200);
const listen = (f, ...topics) => {
  for (const topic of topics)
    f.d.run(
      "INSERT INTO flow_triggers(shop,topic,enabled,stamped) VALUES(?,?,1,?)",
      shop,
      topic,
      Date.now(),
    );
};
const outbox = (f, topic) =>
  f.d
    .all("SELECT * FROM flow_outbox WHERE shop=? AND topic=?", shop, topic)
    .map((row) => (row.payload ? f.v.open(shop, row.payload) : null));

test("a buyer cancellation releases capped units exactly once", async (t) => {
  const f = wired(
    t,
    ["cancellation", "quantity-caps"],
    [placed(9001, 2), placed(9002, 1)],
  );
  t.after(settled);
  lamp(f);
  await created(f, 9001, 2);
  await created(f, 9002, 1);
  await settled();
  assert.equal(units(f), 3);

  await cancel(f, 9001);
  await settled();
  // Released at once, by the event, before any webhook or read.
  assert.equal(units(f), 1);
  // Then Shopify reports the same change through three webhooks, twice
  // each, the worker confirms by reading, and the event is not repeated.
  for (let round = 0; round < 2; round++) {
    await f.hook("orders/cancelled", { id: 9001, line_items: [] }).expect(200);
    await f.hook("refunds/create", { order_id: 9001 }).expect(200);
    await f
      .hook("orders/edited", { order_edit: { order_id: 9001 } })
      .expect(200);
    await settled();
    await f.work();
    assert.equal(units(f), 1);
  }
  // The other buyer's unit is still counted, confirmed by a read.
  assert.equal(sold(f.d, shop, rule(f), true), 1);
  assert.equal(
    f.d.one("SELECT announced FROM cancellation_requests WHERE order_id='9001'")
      .announced,
    1,
  );
  // A late, repeated orders/create for the cancelled order adds nothing.
  await created(f, 9001, 2);
  await settled();
  assert.equal(units(f), 1);
});

test("removing the preorder line of a mixed order releases its units, and only those", async (t) => {
  const f = wired(
    t,
    ["cancellation", "quantity-caps"],
    [
      placed(9003, 2, [{ n: 5, title: "Candle", price: "20.00", quantity: 1 }]),
      placed(9004, 3),
    ],
  );
  t.after(settled);
  lamp(f, 10);
  await created(f, 9003, 2);
  await created(f, 9004, 3);
  await settled();
  assert.equal(units(f), 5);
  await cancel(f, 9003);
  await settled();
  await f.work();
  assert.equal(units(f), 3);
  await f.hook("orders/edited", { order_edit: { order_id: 9003 } }).expect(200);
  await f.hook("refunds/create", { order_id: 9003 }).expect(200);
  await settled();
  await f.work();
  assert.equal(units(f), 3);
  assert.equal(sold(f.d, shop, rule(f), true), 3);
});

test("Flow hears a partial cancellation, and a whole-order one only once", async (t) => {
  const f = wired(
    t,
    ["cancellation", "flow"],
    [
      placed(9005, 2, [{ n: 6, title: "Candle", price: "20.00", quantity: 1 }]),
      placed(9006, 1),
    ],
  );
  listen(f, "preorder_cancelled_by_buyer");
  await cancel(f, 9005);
  assert.deepEqual(outbox(f, "preorder_cancelled_by_buyer"), [
    { orderId: "9005", units: 2, wholeOrder: false },
  ]);
  // A whole order: our event first, then Shopify's own orders/cancelled,
  // which the Flow feature also turns into this trigger.
  await cancel(f, 9006);
  await f.hook("orders/cancelled", { id: 9006 }).expect(200);
  await f.work();
  await f.work();
  const events = f.d.all(
    "SELECT state FROM flow_outbox WHERE shop=? AND topic='preorder_cancelled_by_buyer'",
    shop,
  );
  assert.equal(events.length, 2);
  // Both were handed to Flow by the worker, once each.
  assert.deepEqual(
    f.state.triggers
      .map(({ handle, payload }) => [
        handle,
        payload.order_id,
        payload["Whole order cancelled"],
      ])
      .sort(),
    [
      ["preorder-cancelled-by-buyer", 9005, false],
      ["preorder-cancelled-by-buyer", 9006, true],
    ],
  );
});

test("Flow hears a cap being reached, once per offer", async (t) => {
  const f = wired(t, ["quantity-caps", "flow"], [placed(9007, 2)]);
  t.after(settled);
  lamp(f, 2);
  listen(f, "preorder_cap_reached");
  await created(f, 9007, 2);
  await settled();
  await f.work();
  await f.work();
  assert.deepEqual(outbox(f, "preorder_cap_reached").length, 1);
  assert.deepEqual(
    f.d
      .all(
        "SELECT reason FROM quantity_caps_pauses WHERE shop=? AND id='10'",
        shop,
      )
      .map(({ reason }) => reason),
    ["cap"],
  );
  const sent = f.state.triggers.filter(
    ({ handle }) => handle === "preorder-cap-reached",
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload, {
    product_id: 9,
    "Variant ID": "10",
    "Variant title": "Lamp · Brass",
    "Preorder cap": 2,
    "Units preordered": 2,
  });
});

test("nothing reaches Flow, the caps or Klaviyo while their flags are off", async (t) => {
  const f = wired(
    t,
    ["cancellation", "flow", "quantity-caps", "klaviyo"],
    [placed(9008, 2, [{ n: 7, title: "Candle", price: "20.00", quantity: 1 }])],
    {
      env: {
        FEATURE_FLOW: "0",
        FEATURE_QUANTITY_CAPS: "0",
        FEATURE_KLAVIYO: "0",
      },
    },
  );
  lamp(f);
  listen(f, "preorder_cancelled_by_buyer");
  connectKlaviyo(f);
  f.d.run(
    `INSERT INTO quantity_caps_orders(shop,order_tag,ref,created,dirty,updated)
     VALUES(?,'tag','ref',?,0,?)`,
    shop,
    Date.now(),
    Date.now(),
  );
  await cancel(f, 9008);
  await f.work();
  assert.equal(f.d.all("SELECT * FROM flow_outbox").length, 0);
  assert.equal(f.d.all("SELECT * FROM klaviyo_inbox").length, 0);
  assert.equal(
    f.d.all("SELECT * FROM quantity_caps_orders WHERE dirty=1").length,
    0,
  );
  // The cancellation itself is complete and recorded as announced.
  assert.deepEqual(
    f.d
      .all("SELECT state,announced FROM cancellation_requests")
      .map((row) => ({ ...row })),
    [{ state: "done", announced: 1 }],
  );
});

function connectKlaviyo(f, settings = { events: true, scope: "all" }) {
  f.d.run(
    "INSERT INTO klaviyo_account(shop,secret,label,settings,connected) VALUES(?,?,?,?,?)",
    shop,
    f.v.seal(shop, { apiKey: "pk_fixture_fixture" }),
    "Fixture",
    JSON.stringify(settings),
    Date.now(),
  );
}

test("Klaviyo gets Preorder Cancelled for the removed lines of a mixed order", async (t) => {
  const posted = [];
  const f = wired(
    t,
    ["cancellation", "klaviyo"],
    [placed(9009, 2, [{ n: 8, title: "Candle", price: "20.00", quantity: 1 }])],
    {
      http: {
        "a.klaviyo.com": async (url, init) => {
          posted.push(JSON.parse(init.body));
          return new Response(null, { status: 202 });
        },
      },
    },
  );
  connectKlaviyo(f);
  await cancel(f, 9009);
  assert.deepEqual(
    f.d
      .all("SELECT topic,order_id FROM klaviyo_inbox WHERE shop=?", shop)
      .map((row) => ({ ...row })),
    [{ topic: "preorder/cancelled", order_id: "9009" }],
  );
  await f.work();
  assert.equal(posted.length, 1);
  const { attributes } = posted[0].data;
  assert.equal(attributes.metric.data.attributes.name, "Preorder Cancelled");
  assert.equal(attributes.unique_id, "cancelled-9009");
  assert.equal(attributes.properties.WholeOrder, false);
  assert.deepEqual(attributes.properties.ItemNames, ["Lamp · Brass"]);
  assert.equal(attributes.properties.ItemCount, 2);
  // Nothing more on later passes.
  await f.work();
  assert.equal(posted.length, 1);
});
