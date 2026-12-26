// deposits <-> quantity-caps, both switched on for one item: a capped
// preorder sold with a deposit. The balance charge is not a new sale and
// never counts against the cap; a pause at the cap never stops a balance
// that is already owed; a cancellation or a removed line releases the
// capacity exactly once and is never charged.
import test from "node:test";
import assert from "node:assert/strict";
import { sold } from "../quantity-caps/engine.js";
import { settled } from "../quantity-caps/index.js";
import { order, shop, wired } from "../_wiring/fixture.mjs";

const day = 86400000;
const features = ["deposits", "quantity-caps"];
const schedule = "gid://shopify/PaymentSchedule/1";

// Variant 10 on this app's selling plan 501: capped, 20% deposit, balance
// due yesterday.
function lamp(f, cap) {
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
  f.d.run(
    `INSERT INTO deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
     VALUES(?,'501','10','gid://shopify/SellingPlanGroup/54','active',?,?,?,?)`,
    shop,
    JSON.stringify({
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "date", date: "2026-12-20" },
      discount: null,
    }),
    "2027-03-01",
    now,
    now,
  );
}
// A deposit order: 100.00 a unit, 20% paid at checkout.
function placed(id, quantity, extra = []) {
  const o = order(
    id,
    [
      {
        n: id * 10 + 1,
        title: "Lamp · Brass",
        price: "100.00",
        quantity,
        plan: 501,
      },
      ...extra,
    ],
    { paid: (20 * quantity).toFixed(2) },
  );
  o.lines[0].variant = "10";
  o.deposit = { schedule, mandate: "gid://shopify/PaymentMandate/7" };
  return o;
}
// The order as the deposits feature holds it once taken in. `next` decides
// when the worker may charge it.
function track(f, id, quantity, next = 0) {
  const now = Date.now();
  f.d.run(
    `INSERT INTO deposits_orders(shop,order_id,plan,mode,state,currency,total,paid,refunded,owed,agreed,due,next,schedule,created,updated)
     VALUES(?,?,'501','date','scheduled','EUR',?,?,'0.00',?,?,?,?,?,?,?)`,
    shop,
    String(id),
    (100 * quantity).toFixed(2),
    (20 * quantity).toFixed(2),
    (80 * quantity).toFixed(2),
    now - day,
    now - day,
    next,
    schedule,
    now,
    now,
  );
}
const created = (f, id, quantity) =>
  f
    .hook("orders/create", {
      id,
      created_at: new Date(f.state.placed).toISOString(),
      financial_status: "partially_paid",
      line_items: [{ variant_id: 10, quantity }],
    })
    .expect(200);
const rule = (f) =>
  f.d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id='10'", shop);
const units = (f) => sold(f.d, shop, rule(f));
const tracked = (f, id) =>
  f.d.one(
    "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
    shop,
    String(id),
  );
const charges = (f, id) =>
  f.requests.filter(
    (r) =>
      r.name === "DepositsCollect" && String(r.variables.id).endsWith("/" + id),
  ).length;
const sales = (f, id) =>
  f.fake.store
    .get(String(id))
    .transactions.filter((tx) => tx.kind === "SALE")
    .map((tx) => tx.amount);
const pauses = (f) =>
  f.d.all("SELECT * FROM quantity_caps_pauses WHERE shop=?", shop).length;

test("at the cap the offer pauses once, and every balance already owed is still collected exactly once", async (t) => {
  const f = wired(t, features, [placed(7001, 2), placed(7002, 1)]);
  t.after(settled);
  lamp(f, 3);
  track(f, 7001, 2);
  track(f, 7002, 1);
  await created(f, 7001, 2);
  await created(f, 7002, 1);
  await settled();
  assert.equal(units(f), 3);
  for (let pass = 0; pass < 4; pass++) await f.work();
  // The worker looks at a sent charge again a little later.
  f.d.run("UPDATE deposits_orders SET next=0 WHERE shop=?", shop);
  for (let pass = 0; pass < 2; pass++) await f.work();
  // The cap was reached: one pause, however often the worker runs.
  assert.equal(pauses(f), 1);
  // A paused offer stops new orders only. Both balances were charged, once
  // each, for what Shopify said was outstanding.
  assert.equal(charges(f, 7001), 1);
  assert.equal(charges(f, 7002), 1);
  assert.deepEqual(sales(f, 7001), [4000, 16000]);
  assert.deepEqual(sales(f, 7002), [2000, 8000]);
  assert.equal(tracked(f, 7001).state, "paid");
  assert.equal(tracked(f, 7002).state, "paid");
  // The balance payment is not a sale of more units: the count is the
  // same, also after the payment webhooks and a confirming read.
  for (const id of [7001, 7002]) {
    await f.hook("orders/paid", { id }).expect(200);
  }
  await settled();
  await f.work();
  await f.work();
  assert.equal(units(f), 3);
  assert.equal(sold(f.d, shop, rule(f), true), 3);
  assert.equal(pauses(f), 1);
  assert.equal(charges(f, 7001) + charges(f, 7002), 2);
});

test("a cancelled deposit order frees its capped units exactly once and is never charged", async (t) => {
  const f = wired(t, features, [placed(7003, 2), placed(7004, 1)]);
  t.after(settled);
  lamp(f, 5);
  // Neither balance is due yet.
  track(f, 7003, 2, Date.now() + day);
  track(f, 7004, 1, Date.now() + day);
  await created(f, 7003, 2);
  await created(f, 7004, 1);
  await settled();
  await f.work();
  assert.equal(units(f), 3);
  // The merchant cancels 7003 in Shopify. Every webhook arrives twice.
  f.fake.store.get("7003").cancelledAt = new Date().toISOString();
  for (let round = 0; round < 2; round++) {
    await f
      .hook("orders/cancelled", {
        id: 7003,
        line_items: [{ variant_id: 10, quantity: 2, current_quantity: 2 }],
      })
      .expect(200);
    await f.hook("refunds/create", { order_id: 7003 }).expect(200);
    await settled();
    await f.work();
    assert.equal(units(f), 1);
  }
  assert.equal(sold(f.d, shop, rule(f), true), 1);
  assert.equal(tracked(f, 7003).state, "cancelled");
  // Both balances fall due. Only the live order is charged, once.
  f.d.run("UPDATE deposits_orders SET next=0,dirty=1 WHERE shop=?", shop);
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(charges(f, 7003), 0);
  assert.deepEqual(sales(f, 7003), [4000]);
  assert.equal(charges(f, 7004), 1);
  assert.deepEqual(sales(f, 7004), [2000, 8000]);
  assert.equal(tracked(f, 7003).state, "cancelled");
  assert.equal(units(f), 1);
});

test("a deposit line removed by an order edit frees its units once and leaves nothing to charge", async (t) => {
  const f = wired(t, features, [
    placed(7005, 2, [{ n: 9, title: "Candle", price: "20.00", quantity: 1 }]),
    placed(7006, 2),
  ]);
  t.after(settled);
  lamp(f, 5);
  track(f, 7005, 2, Date.now() + day);
  track(f, 7006, 2, Date.now() + day);
  await created(f, 7005, 2);
  await created(f, 7006, 2);
  await settled();
  await f.work();
  assert.equal(units(f), 4);
  // 7005 loses its preorder line; the deposit paid for it is refunded.
  // 7006 goes from two units to one.
  const whole = f.fake.store.get("7005");
  whole.lines[0].currentQuantity = 0;
  whole.transactions.push({
    id: "gid://shopify/OrderTransaction/r1",
    kind: "REFUND",
    status: "SUCCESS",
    gateway: "bogus",
    amount: 2000,
    parent: whole.transactions[0].id,
  });
  f.fake.store.get("7006").lines[0].currentQuantity = 1;
  for (let round = 0; round < 2; round++) {
    for (const id of [7005, 7006]) {
      await f
        .hook("orders/edited", { order_edit: { order_id: id } })
        .expect(200);
      await f.hook("refunds/create", { order_id: id }).expect(200);
    }
    await settled();
    await f.work();
    assert.equal(units(f), 1);
  }
  assert.equal(sold(f.d, shop, rule(f), true), 1);
  // Due now. The removed line is never charged; the reduced order is
  // charged once for what is still outstanding on one unit, not two.
  f.d.run("UPDATE deposits_orders SET next=0,dirty=1 WHERE shop=?", shop);
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(charges(f, 7005), 0);
  assert.notEqual(tracked(f, 7005).state, "scheduled");
  assert.notEqual(tracked(f, 7005).state, "charging");
  assert.equal(charges(f, 7006), 1);
  assert.deepEqual(sales(f, 7006), [4000, 6000]);
  assert.equal(units(f), 1);
});

test("with either flag off the other feature behaves the same", async (t) => {
  // Caps alone: the count works and nothing is ever charged.
  const caps = wired(t, features, [placed(7007, 2)], {
    env: { FEATURE_DEPOSITS: "0" },
  });
  t.after(settled);
  lamp(caps, 5);
  track(caps, 7007, 2);
  await created(caps, 7007, 2);
  await settled();
  await caps.work();
  await caps.work();
  assert.equal(units(caps), 2);
  assert.equal(charges(caps, 7007), 0);
  assert.equal(tracked(caps, 7007).state, "scheduled");
  // Deposits alone: the balance is collected once and nothing is counted.
  const deposits = wired(t, features, [placed(7008, 2)], {
    env: { FEATURE_QUANTITY_CAPS: "0" },
  });
  lamp(deposits, 1);
  track(deposits, 7008, 2);
  await created(deposits, 7008, 2);
  await deposits.work();
  await deposits.work();
  assert.equal(charges(deposits, 7008), 1);
  assert.equal(
    deposits.d.all("SELECT * FROM quantity_caps_orders WHERE shop=?", shop)
      .length,
    0,
  );
  assert.equal(pauses(deposits), 0);
});
