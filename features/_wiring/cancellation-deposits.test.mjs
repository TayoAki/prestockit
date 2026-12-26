// cancellation <-> deposits: a buyer who paid only a deposit is refunded
// what was actually paid, and the balance is never collected afterwards.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { manageLink } from "../cancellation/link.js";
import { paidSoFar } from "../deposits/index.js";
import { graphql } from "../../shop.js";
import { order, shop, wired } from "./fixture.mjs";

const day = 86400000;
// One order tracked by the deposits feature with its balance due yesterday.
function track(f, id, fields = {}) {
  const now = Date.now();
  f.d.run(
    `INSERT OR IGNORE INTO deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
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
  f.d.run(
    `INSERT INTO deposits_orders(shop,order_id,plan,mode,state,currency,total,paid,refunded,owed,agreed,due,next,schedule,created,updated)
     VALUES(?,?,'501','date','scheduled','EUR','100.00','20.00','0.00','80.00',?,?,0,?,?,?)`,
    shop,
    String(id),
    now - day,
    now - day,
    "gid://shopify/PaymentSchedule/1",
    now,
    now,
  );
  if (Object.keys(fields).length)
    f.d.run(
      `UPDATE deposits_orders SET ${Object.keys(fields)
        .map((name) => name + "=?")
        .join(",")} WHERE shop=? AND order_id=?`,
      ...Object.values(fields),
      shop,
      String(id),
    );
  Object.assign(f.fake.store.get(String(id)), {
    deposit: {
      schedule: "gid://shopify/PaymentSchedule/1",
      mandate: "gid://shopify/PaymentMandate/7",
    },
  });
}
const tracked = (f, id) =>
  f.d.one(
    "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
    shop,
    String(id),
  );
const depositOrder = (id) =>
  order(
    id,
    [{ n: 1, title: "Lamp · Brass", price: "100.00", quantity: 1, plan: 501 }],
    { paid: "20.00" },
  );
const portal = (f, id) =>
  new URL(manageLink({ d: f.d, env: f.env }, shop, String(id))).pathname;
const features = ["cancellation", "deposits"];

test("a due balance is collected when nobody cancels (the control)", async (t) => {
  const f = wired(t, features, [depositOrder(8000)]);
  track(f, 8000);
  await f.work();
  assert.equal(f.count("DepositsCollect"), 1);
});

test("a deposit order is refunded the deposit, not the price, and its balance is never charged", async (t) => {
  const f = wired(t, features, [depositOrder(8001)]);
  track(f, 8001, { next: Date.now() + day });
  // The portal quotes what was paid.
  const page = await request(f.app).get(portal(f, 8001)).expect(200);
  assert.match(page.text, /20\.00/);
  assert.doesNotMatch(page.text, /100\.00/);
  // deposits.paidSoFar, the figure that team offered, says the same.
  const sums = await paidSoFar(
    { d: f.d, shop, now: Date.now(), g: graphql(shop, "token") },
    shop,
    "8001",
  );
  assert.equal(sums.presentment.net, "20.00");
  assert.equal(sums.presentment.owed, "80.00");
  assert.equal(sums.pending, false);
  f.d.run("UPDATE deposits_orders SET dirty=0 WHERE order_id='8001'");
  await request(f.app).post(portal(f, 8001)).expect(303);
  const o = f.fake.store.get("8001");
  assert.ok(o.cancelledAt);
  // Exactly the 20.00 went back.
  assert.deepEqual(
    o.transactions.map((tx) => [tx.kind, tx.amount]),
    [
      ["SALE", 2000],
      ["REFUND", 2000],
    ],
  );
  const row = f.d.one(
    "SELECT * FROM cancellation_requests WHERE order_id='8001'",
  );
  assert.equal(row.refund_amount, "20.00");
  assert.equal(row.state, "done");
  assert.equal(row.refund_state, "verified");
  assert.equal(row.announced, 1);
  // The deposits feature heard about it: the order is read at once, ahead
  // of its schedule, closed, and never charged, however often the worker runs.
  assert.equal(tracked(f, 8001).dirty, 1);
  await f.work();
  await f.work();
  assert.equal(tracked(f, 8001).state, "cancelled");
  f.d.run("UPDATE deposits_orders SET next=0,dirty=1 WHERE order_id='8001'");
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
  assert.equal(tracked(f, 8001).state, "cancelled");
});

test("no balance is charged while a buyer cancellation is still being carried out", async (t) => {
  const f = wired(t, features, [depositOrder(8002)], { slowJob: true });
  // Not due until the cancellation has been sent.
  track(f, 8002, { next: Date.now() + day });
  await request(f.app).post(portal(f, 8002)).expect(303);
  assert.equal(
    f.d.one("SELECT state FROM cancellation_requests WHERE order_id='8002'")
      .state,
    "pending",
  );
  // Shopify does not show the cancellation yet and the balance is due.
  assert.equal(f.fake.store.get("8002").cancelledAt, null);
  f.d.run("UPDATE deposits_orders SET next=0 WHERE order_id='8002'");
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
  assert.equal(tracked(f, 8002).state, "scheduled");
  // A merchant pressing "Collect now" is refused the same way.
  const manual = await f
    .admin({ action: "depositsCollect", order: "8002" })
    .expect(200);
  assert.equal(manual.body.ok, false);
  assert.equal(manual.body.result, "cancelling");
  assert.equal(f.count("DepositsCollect"), 0);
  // The job finishes. The order closes and is never charged.
  f.fake.finishJobs();
  await f.work();
  f.d.run("UPDATE deposits_orders SET next=0,dirty=1 WHERE order_id='8002'");
  await f.work();
  assert.equal(tracked(f, 8002).state, "cancelled");
  assert.equal(f.count("DepositsCollect"), 0);
  assert.equal(f.fake.net(f.fake.store.get("8002")), 0);
});

test("a cancellation waits while a balance charge is in flight, and changes nothing", async (t) => {
  const f = wired(t, features, [depositOrder(8003)]);
  track(f, 8003, {
    state: "charging",
    attempts: 1,
    attempt_started: Date.now(),
    next: Date.now() + day,
  });
  const path = portal(f, 8003);
  const answer = await request(f.app).post(path).expect(303);
  assert.match(answer.headers.location, /retry=1/);
  assert.equal(f.count("CancellationCancel"), 0);
  assert.equal(f.fake.store.get("8003").cancelledAt, null);
  assert.equal(
    f.d.all("SELECT * FROM cancellation_requests WHERE order_id='8003'").length,
    0,
  );
  // Once the charge has settled the buyer can cancel, and gets back
  // everything that was paid by then.
  f.fake.store.get("8003").transactions.push({
    id: "gid://shopify/OrderTransaction/balance",
    kind: "SALE",
    status: "SUCCESS",
    gateway: "bogus",
    amount: 8000,
    parent: null,
  });
  f.d.run("UPDATE deposits_orders SET state='paid' WHERE order_id='8003'");
  await request(f.app).post(path).expect(303);
  assert.equal(f.fake.net(f.fake.store.get("8003")), 0);
  assert.equal(
    f.d.one("SELECT refund_amount a FROM cancellation_requests").a,
    "100.00",
  );
});

test("removing the deposit lines of a mixed order refunds the deposit and stops the balance", async (t) => {
  // A candle paid in full (50.00) and a lamp on a 20% deposit (20.00 of 100.00).
  const f = wired(t, features, [
    order(
      8004,
      [
        {
          n: 1,
          title: "Lamp · Brass",
          price: "100.00",
          quantity: 1,
          plan: 501,
        },
        { n: 2, title: "Candle", price: "50.00", quantity: 1 },
      ],
      { paid: "70.00" },
    ),
  ]);
  track(f, 8004, { next: Date.now() + day });
  const page = await request(f.app).get(portal(f, 8004)).expect(200);
  assert.match(page.text, /20\.00/);
  await request(f.app).post(portal(f, 8004)).expect(303);
  const o = f.fake.store.get("8004");
  assert.equal(o.cancelledAt, null);
  assert.deepEqual(
    o.lines.map((line) => line.currentQuantity),
    [0, 1],
  );
  // 70.00 paid, the candle costs 50.00: 20.00 goes back.
  assert.equal(f.fake.net(o), 5000);
  assert.equal(
    f.d.one("SELECT refund_amount a FROM cancellation_requests").a,
    "20.00",
  );
  // The order lives on, so Shopify sends no orders/cancelled. The deposits
  // feature still closes it, from the event and its own read of the lines.
  await f.work();
  await f.work();
  assert.equal(tracked(f, 8004).state, "cancelled");
  f.d.run("UPDATE deposits_orders SET next=0,dirty=1 WHERE order_id='8004'");
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
});

test("with the deposits feature off a cancellation still works and nothing listens", async (t) => {
  const f = wired(t, features, [depositOrder(8005)], {
    env: { FEATURE_DEPOSITS: "0" },
  });
  track(f, 8005);
  await request(f.app).post(portal(f, 8005)).expect(303);
  assert.ok(f.fake.store.get("8005").cancelledAt);
  assert.equal(tracked(f, 8005).dirty, 0);
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
});

test("cancelling another line does not bring a declined balance's retry forward", async (t) => {
  // Line 1: a deposit line that already shipped, its balance declined once
  // and waiting for the retry the buyer was told about. Line 2: a plain
  // preorder line the buyer now cancels.
  const mixed = order(
    8500,
    [
      {
        n: 1,
        title: "Lamp",
        price: "100.00",
        quantity: 1,
        plan: 501,
        fulfilled: 1,
      },
      { n: 2, title: "Mug", price: "30.00", quantity: 1, plan: 502 },
    ],
    { paid: "50.00" },
  );
  const f = wired(t, features, [mixed]);
  f.d.run("insert into plans(shop,plan) values(?,'502')", shop);
  const retryAt = Date.now() + 3 * day;
  track(f, 8500, {
    state: "failed",
    reason: "card_declined",
    total: "130.00",
    paid: "50.00",
    attempts: 1,
    next: retryAt,
  });
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
  await request(f.app).post(portal(f, 8500)).expect(303);
  const request_ = f.d.one("SELECT mode,state FROM cancellation_requests");
  assert.deepEqual({ ...request_ }, { mode: "partial", state: "done" });
  // The order is read again, but the charge time is the one announced.
  assert.equal(tracked(f, 8500).dirty, 1);
  assert.equal(tracked(f, 8500).next, retryAt);
  await f.work();
  await f.work();
  assert.equal(f.count("DepositsCollect"), 0);
  const row = tracked(f, 8500);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 1);
  assert.equal(row.next, retryAt);
});

test("the balance emails carry the buyer's own cancellation link, and never name the store as the way to cancel", async (t) => {
  const buyerAnswer = {
    DepositsBuyer: async () => ({
      order: {
        name: "#8600",
        email: "merchant@example.test",
        customerLocale: "en",
        statusPageUrl: "https://demo.myshopify.com/orders/status",
        totalOutstandingSet: {
          presentmentMoney: { amount: "80.00", currencyCode: "EUR" },
        },
      },
    }),
  };
  const send = async (names) => {
    const f = wired(t, names, [depositOrder(8600)], { shopify: buyerAnswer });
    track(f, 8600, {
      state: "failed",
      reason: "card_declined",
      attempts: 1,
      next: Date.now() + 3 * day,
      notice: "failed",
      notice_n: 1,
      notice_next: 0,
    });
    await f.work();
    assert.equal(f.mail.length, 1);
    return { f, text: f.mail[0].text };
  };
  const on = await send(features);
  const link = portal(on.f, 8600);
  assert.match(
    on.text,
    /To cancel your preorder and get your deposit back, use this link:\nhttps:\/\/test\.invalid\/f\/cancellation\/m\//,
  );
  assert.ok(on.text.includes("https://test.invalid" + link));
  assert.doesNotMatch(on.text, /want to cancel/);
  // Cancellation off: no link exists, so the email says nothing about
  // cancelling rather than sending the buyer to the store for it.
  const off = await send(["deposits"]);
  assert.doesNotMatch(off.text, /cancel/i);
  assert.doesNotMatch(off.text, /f\/cancellation/);
});
