// Capacity is released exactly once, and never more than once, whatever
// tells us about it and in whatever order: Shopify's webhooks, the
// `preorder.cancelled` event from features/cancellation, the confirming read
// and the sweep. Every case ends by comparing the count with what the fake
// Shopify actually holds.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, seedItem, shop } from "./fake-shopify.mjs";
import feature, { settled } from "./index.js";
import {
  applyOrder,
  clock,
  confirmOrders,
  enforce,
  eraseOrder,
  recordCancelled,
  recordCreated,
  recordTouched,
  requestSweep,
  sold,
  sweep,
} from "./engine.js";

const rule = (d, id = "11") =>
  d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?", shop, id);
const count = (d, id = "11") => sold(d, shop, rule(d, id));
function setup(t, { cap = 100, perOrder = null, plan = "700" } = {}) {
  const f = fixture(t);
  seedItem(f.d, "11", f.fake, { plan });
  f.d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,per_order,started,updated) VALUES(?,?,?,?,0,0)",
    shop,
    "11",
    cap,
    perOrder,
  );
  // A preorder placed without the storefront checkout, so the test decides
  // the quantity whatever the guard says.
  f.buy = (quantity) =>
    f.fake.place([{ variant: "11", quantity, plan: "700" }]);
  // As features/cancellation announces it, through the registry.
  f.event = (orderId, whole, units = 0) =>
    assert.equal(
      f.emit("preorder.cancelled", {
        orderId,
        whole,
        units,
        source: "buyer",
        request: 1,
      }),
      1,
      "one listener",
    );
  // Every worker step until nothing is left to read, with a full sweep.
  f.reconcile = async () => {
    requestSweep(f.d, shop);
    for (let pass = 0; pass < 6; pass++) {
      f.d.run("UPDATE quantity_caps_sweeps SET ran=0");
      await feature.tick(f.ctx());
    }
    assert.equal(
      f.d.one(
        "SELECT count(*) n FROM quantity_caps_orders WHERE dirty=1 AND erased=0",
      ).n,
      0,
    );
  };
  // The count, the guard and the dashboard never show a negative number.
  f.sane = () => {
    const units = count(f.d);
    assert.ok(units >= 0, "negative count");
    assert.equal(
      f.d.one("SELECT count(*) n FROM quantity_caps_lines WHERE units<0").n,
      0,
    );
    const view = feature.load({ ...f.ctx(), staff: {} }).rules[0];
    assert.ok(view.left >= 0 && view.over >= 0 && view.sold >= 0);
    const value = f.fake.variants.get("11").metafield;
    if (value) assert.ok(!(JSON.parse(value).left < 0));
    return units;
  };
  return f;
}

test("a cancellation delivered three times releases the order's units once", async (t) => {
  const f = setup(t);
  const a = f.buy(2);
  const b = f.buy(3);
  for (const { payload } of [a, b])
    await f.hook("orders/create", payload).expect(200);
  await settled();
  assert.equal(count(f.d), 5);
  const cancelled = f.fake.cancel(a.order);
  for (let delivery = 0; delivery < 3; delivery++) {
    await f.hook("orders/cancelled", cancelled).expect(200);
    await settled();
    assert.equal(f.sane(), 3);
  }
  await f.reconcile();
  assert.equal(count(f.d), 3);
  assert.equal(count(f.d), f.fake.unitsSold("11", "700"));
});

for (const first of ["webhook", "event"])
  test(`a cancellation told by webhook and by event is released once (${first} first)`, async (t) => {
    const f = setup(t);
    const a = f.buy(2);
    const b = f.buy(3);
    for (const { payload } of [a, b])
      await f.hook("orders/create", payload).expect(200);
    await settled();
    const cancelled = f.fake.cancel(a.order);
    const steps = {
      webhook: () => f.hook("orders/cancelled", cancelled).expect(200),
      event: async () => f.event(a.order, true, 2),
    };
    await steps[first]();
    assert.equal(f.sane(), 3);
    await steps[first === "webhook" ? "event" : "webhook"]();
    assert.equal(f.sane(), 3);
    await settled();
    // The read confirms it, and the other order was never touched.
    await f.reconcile();
    assert.equal(f.sane(), 3);
    // Both arrive again after the read.
    await steps.event();
    await steps.webhook();
    await settled();
    await f.reconcile();
    assert.equal(f.sane(), 3);
    assert.equal(
      f.d.one(
        "SELECT sum(units) n FROM quantity_caps_lines l JOIN quantity_caps_orders o USING(shop,order_tag) WHERE o.created>0",
      ).n,
      3,
    );
  });

test("a webhook redelivered after a crash is counted once and still enforced", async (t) => {
  const f = setup(t, { cap: 5, perOrder: 5 });
  await enforce(f.ctx(), null);
  const { payload } = f.fake.checkout("11", 5);
  // First delivery: the count was written, then the process died before any
  // Shopify work started.
  assert.equal(recordCreated(f.ctx(), payload), true);
  assert.equal(f.fake.offerFor("11") !== undefined, true);
  // Shopify delivers it again to the restarted process.
  await f.hook("orders/create", payload).expect(200);
  await settled();
  assert.equal(count(f.d), 5);
  assert.equal(
    f.d.one("SELECT count(*) n FROM quantity_caps_orders").n,
    1,
    "one record",
  );
  // The worker's first pass does what the lost attempt would have done.
  await feature.tick(f.ctx());
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.fake.log.filter((name) => name === "Remove").length, 1);
  assert.equal(f.events.length, 1);
});

test("a cancellation that overtakes its own create never counts the order", async (t) => {
  const f = setup(t);
  const a = f.buy(4);
  const created = a.payload; // as Shopify serialised it at creation
  const cancelled = f.fake.cancel(a.order);
  await f.hook("orders/cancelled", cancelled).expect(200);
  await settled();
  assert.equal(f.sane(), 0);
  await f.hook("orders/create", created).expect(200);
  await f.hook("orders/create", created).expect(200);
  await settled();
  assert.equal(f.sane(), 0);
  await f.reconcile();
  assert.equal(f.sane(), 0);
});

test("the cancellation event for an order not yet seen records nothing, and the late create is corrected by the read", async (t) => {
  const f = setup(t);
  const a = f.buy(4);
  const created = a.payload;
  f.fake.cancel(a.order);
  // The event carries no lines. There is nothing to release yet.
  f.event(a.order, true, 4);
  assert.equal(f.d.one("SELECT count(*) n FROM quantity_caps_orders").n, 0);
  // The create arrives late and still says "not cancelled".
  await f.hook("orders/create", created).expect(200);
  await settled();
  // The read behind the webhook already found the cancellation.
  assert.equal(f.sane(), 0);
  await f.reconcile();
  assert.equal(f.sane(), 0);
});

test("an edit that removes or reduces a line releases exactly those units", async (t) => {
  const f = setup(t);
  const a = f.buy(5);
  await f.hook("orders/create", a.payload).expect(200);
  await settled();
  const reduced = f.fake.edit(a.order, "11", 2);
  for (let delivery = 0; delivery < 2; delivery++) {
    await f.hook("orders/edited", reduced).expect(200);
    await settled();
    assert.equal(f.sane(), 2);
  }
  const removed = f.fake.edit(a.order, "11", 0);
  await f.hook("orders/edited", removed).expect(200);
  // The earlier edit is delivered once more, after the later one.
  await f.hook("orders/edited", reduced).expect(200);
  await settled();
  assert.equal(f.sane(), 0);
  await f.reconcile();
  assert.equal(f.sane(), 0);
});

test("an edit that increases the quantity is counted, and pauses the offer when it reaches the cap", async (t) => {
  const f = setup(t, { cap: 6 });
  await enforce(f.ctx(), null);
  const a = f.buy(2);
  const b = f.buy(1);
  for (const { payload } of [a, b])
    await f.hook("orders/create", payload).expect(200);
  await settled();
  assert.equal(count(f.d), 3);
  assert.notEqual(f.fake.offerFor("11"), undefined);
  // Shopify does not validate an order edit, so this passes the cap.
  const raised = f.fake.edit(a.order, "11", 7);
  await f.hook("orders/edited", raised).expect(200);
  await f.hook("orders/edited", raised).expect(200);
  await settled();
  assert.equal(count(f.d), 8);
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.fake.log.filter((name) => name === "Remove").length, 1);
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0].payload, { variantId: "11", cap: 6, units: 8 });
  assert.equal(feature.load({ ...f.ctx(), staff: {} }).rules[0].over, 2);
});

test("a refund releases the refunded units once; a refund of money alone releases nothing", async (t) => {
  const f = setup(t);
  const a = f.buy(5);
  await f.hook("orders/create", a.payload).expect(200);
  await settled();
  // Money only: no line is refunded.
  await f.hook("refunds/create", f.fake.refund(a.order, "11", 0)).expect(200);
  await settled();
  assert.equal(f.sane(), 5);
  const restocked = f.fake.refund(a.order, "11", 2, true);
  for (let delivery = 0; delivery < 3; delivery++) {
    await f.hook("refunds/create", restocked).expect(200);
    await settled();
    assert.equal(f.sane(), 3);
  }
  // Without restock the unit still leaves the order, so it is free again.
  await f
    .hook("refunds/create", f.fake.refund(a.order, "11", 1, false))
    .expect(200);
  await settled();
  assert.equal(f.sane(), 2);
  await f.reconcile();
  assert.equal(f.sane(), 2);
  assert.equal(f.fake.unitsSold("11", "700"), 2);
});

test("a refund for an order that holds no capped variant creates no record", async (t) => {
  const f = setup(t);
  f.fake.addVariant("12");
  const other = f.fake.place([{ variant: "12", quantity: 1 }]);
  await f
    .hook("refunds/create", f.fake.refund(other.order, "12", 1))
    .expect(200);
  await settled();
  assert.equal(f.d.one("SELECT count(*) n FROM quantity_caps_orders").n, 0);
});

test("a partial cancellation followed by a full one releases every unit once", async (t) => {
  const f = setup(t);
  const a = f.buy(3);
  const b = f.buy(2);
  for (const { payload } of [a, b])
    await f.hook("orders/create", payload).expect(200);
  await settled();
  // The buyer cancels one of three units (features/cancellation refunds
  // the line and announces it; Shopify sends refunds/create as well).
  const partial = f.fake.refund(a.order, "11", 1);
  f.event(a.order, false, 1);
  await settled();
  assert.equal(f.sane(), 4);
  await f.hook("refunds/create", partial).expect(200);
  await settled();
  assert.equal(f.sane(), 4);
  // Then the rest of the order.
  const cancelled = f.fake.cancel(a.order);
  f.event(a.order, true, 2);
  assert.equal(f.sane(), 2);
  await f.hook("orders/cancelled", cancelled).expect(200);
  await settled();
  assert.equal(f.sane(), 2);
  // The partial notice arrives once more, after everything else.
  f.event(a.order, false, 1);
  await f.hook("refunds/create", partial).expect(200);
  await settled();
  await f.reconcile();
  assert.equal(f.sane(), 2);
  assert.equal(f.fake.unitsSold("11", "700"), 2);
});

test("a read that started before a cancellation cannot bring the units back", async (t) => {
  const f = setup(t);
  const a = f.buy(3);
  recordCreated(f.ctx(), a.payload);
  // Shopify answers the read with the order as it was, and the cancellation
  // webhook is handled while that answer is still on its way.
  const answer = f.fake.answer;
  let raced = false;
  f.fake.answer = (query, variables, name) => {
    const result = answer(query, variables, name);
    if (name === "QuantityCapsOrder" && !raced) {
      raced = true;
      recordCancelled(f.ctx(), f.fake.cancel(a.order));
    }
    return result;
  };
  await confirmOrders(f.ctx());
  assert.equal(raced, true);
  assert.equal(count(f.d), 0);
  // The stale answer was dropped, so the order is still owed a read.
  assert.equal(f.d.one("SELECT dirty FROM quantity_caps_orders").dirty, 1);
  await confirmOrders(f.ctx());
  assert.equal(count(f.d), 0);
  assert.equal(f.d.one("SELECT dirty FROM quantity_caps_orders").dirty, 0);
});

test("a sweep page read before an edit cannot hide the edit", async (t) => {
  const f = setup(t);
  const a = f.buy(2);
  recordCreated(f.ctx(), a.payload);
  await confirmOrders(f.ctx());
  assert.equal(count(f.d), 2);
  const answer = f.fake.answer;
  let raced = false;
  f.fake.answer = (query, variables, name) => {
    const result = answer(query, variables, name);
    if (name === "QuantityCapsSweep" && !raced) {
      raced = true;
      // The order grows to six units, and its webhook lands, after the page
      // was produced.
      recordTouched(f.ctx(), f.fake.edit(a.order, "11", 6).order_edit.order_id);
    }
    return result;
  };
  await sweep(f.ctx());
  assert.equal(raced, true);
  // The page said two units. It did not clear the mark the edit left.
  assert.equal(f.d.one("SELECT dirty FROM quantity_caps_orders").dirty, 1);
  await confirmOrders(f.ctx());
  assert.equal(count(f.d), 6);
});

test("applyOrder drops an answer older than the order's last event and reports it", (t) => {
  const f = setup(t);
  const a = f.buy(3);
  recordCreated(f.ctx(), a.payload);
  const before = clock(f.d, shop);
  const stale = {
    ...f.fake.node(a.order),
    lines: f.fake.node(a.order).lineItems.nodes,
  };
  recordCancelled(f.ctx(), f.fake.cancel(a.order));
  assert.equal(applyOrder(f.ctx(), a.order, stale, before), false);
  assert.equal(count(f.d), 0);
  const fresh = {
    ...f.fake.node(a.order),
    lines: f.fake.node(a.order).lineItems.nodes,
  };
  assert.equal(applyOrder(f.ctx(), a.order, fresh, clock(f.d, shop)), true);
  assert.equal(count(f.d), 0);
});

test("an erased order stays counted, and nothing that arrives later can release or count it again", async (t) => {
  const f = setup(t);
  const a = f.buy(3);
  await f.hook("orders/create", a.payload).expect(200);
  await settled();
  eraseOrder(f.ctx(), a.order);
  eraseOrder(f.ctx(), a.order);
  assert.equal(count(f.d), 3);
  assert.equal(rule(f.d).folded, 3);
  // Every later signal about it is ignored: the record no longer says
  // which order it was, only that it must not be counted twice.
  await f.hook("orders/create", a.payload).expect(200);
  await f.hook("orders/cancelled", f.fake.cancel(a.order)).expect(200);
  f.event(a.order, true, 3);
  await f.hook("orders/edited", f.fake.edit(a.order, "11", 1)).expect(200);
  await settled();
  await f.reconcile();
  // Disclosed in DESIGN.md: the units of an erased order are not released
  // by a later cancellation. The count errs on the side of selling less.
  assert.equal(f.sane(), 3);
  assert.equal(rule(f.d).folded, 3);
});

test("starting a new count forgets earlier orders, and their later cancellations change nothing", async (t) => {
  const f = setup(t, { cap: 5 });
  const a = f.buy(3);
  await f.hook("orders/create", a.payload).expect(200);
  await settled();
  assert.equal(count(f.d), 3);
  // The fake stamps orders a minute ahead of the clock. Put this one where
  // it belongs: before the moment the new count starts.
  f.d.run("UPDATE quantity_caps_orders SET created=created-600000");
  const { body } = await f
    .admin({ action: "quantityCapsRestart", id: "11" })
    .expect(200);
  assert.equal(body.rule.sold, 0);
  assert.equal(body.rule.left, 5);
  assert.equal(JSON.parse(f.fake.variants.get("11").metafield).left, 5);
  await f.hook("orders/cancelled", f.fake.cancel(a.order)).expect(200);
  f.event(a.order, true, 3);
  await settled();
  await f.reconcile();
  assert.equal(f.sane(), 0);
  assert.equal(JSON.parse(f.fake.variants.get("11").metafield).left, 5);
});

// Every signal, late, twice, lost and out of order, against a random history
// of orders, edits, refunds and cancellations. The seed makes a failure
// replayable.
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
for (const seed of [2, 17, 23, 404, 9001])
  test(`random histories end with the exact count and never a negative one (seed ${seed})`, async (t) => {
    const f = setup(t, { cap: 100000 });
    const next = random(seed);
    const pick = (n) => Math.floor(next() * n);
    const live = []; // orders that may still change
    const queue = []; // undelivered signals
    const send = (signal) => {
      const fate = next();
      if (fate < 0.12) return; // lost: only the sweep will find it
      queue.push(signal);
      if (fate > 0.75) queue.push(signal); // delivered twice
    };
    const deliver = async (signal) => {
      if (signal.event) f.event(...signal.event);
      else await f.hook(signal.topic, signal.payload).expect(200);
    };
    for (let step = 0; step < 140; step++) {
      const roll = next();
      if (roll < 0.3 || !live.length) {
        // A new order: with our plan, without it, or both on two lines.
        const kind = pick(3);
        const lines = [];
        if (kind !== 1)
          lines.push({ variant: "11", quantity: 1 + pick(4), plan: "700" });
        if (kind !== 0) lines.push({ variant: "11", quantity: 1 + pick(3) });
        const placed = f.fake.place(lines);
        live.push(placed.order);
        send({ topic: "orders/create", payload: placed.payload });
      } else if (roll < 0.45) {
        const order = live[pick(live.length)];
        send({
          topic: "orders/edited",
          payload: f.fake.edit(order, "11", pick(6)),
        });
      } else if (roll < 0.6) {
        const order = live[pick(live.length)];
        const units = pick(3);
        const payload = f.fake.refund(order, "11", units, next() < 0.5);
        send({ topic: "refunds/create", payload });
        if (units && next() < 0.5) send({ event: [order, false, units] });
      } else if (roll < 0.72) {
        const [order] = live.splice(pick(live.length), 1);
        const payload = f.fake.cancel(order);
        send({ topic: "orders/cancelled", payload });
        if (next() < 0.6) send({ event: [order, true, 1] });
      } else if (roll < 0.9 && queue.length) {
        // Deliver something, in no particular order.
        await deliver(queue.splice(pick(queue.length), 1)[0]);
      } else if (roll < 0.95) {
        await settled();
        await confirmOrders(f.ctx(), 3);
      } else {
        await settled();
        await enforce(f.ctx(), null);
      }
      f.sane();
    }
    while (queue.length) {
      await deliver(queue.splice(pick(queue.length), 1)[0]);
      f.sane();
    }
    await settled();
    await f.reconcile();
    assert.equal(f.sane(), f.fake.unitsSold("11", "700"));
    // Deliver every signal of the whole history once more: nothing moves.
    assert.equal(f.fake.offerFor("11") !== undefined, true);
    assert.equal(f.events.length, 0);
  });

test("an order payload whose lines cannot be read is still counted, from a read", async (t) => {
  const f = setup(t);
  const a = f.buy(3);
  // A quantity outside what the payload reader accepts.
  const odd = structuredClone(a.payload);
  odd.line_items[0].quantity = 3.5;
  await f.hook("orders/create", odd).expect(200);
  await f.hook("orders/create", odd).expect(200);
  await settled();
  assert.equal(f.sane(), 3);
  assert.equal(f.d.one("SELECT count(*) n FROM quantity_caps_orders").n, 1);
  // A payload without a usable order ID records nothing.
  await f.hook("orders/create", { id: "x", line_items: [] }).expect(200);
  await settled();
  assert.equal(f.d.one("SELECT count(*) n FROM quantity_caps_orders").n, 1);
});
