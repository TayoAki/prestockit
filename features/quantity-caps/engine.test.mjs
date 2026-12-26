import test from "node:test";
import assert from "node:assert/strict";
import {
  fixture,
  maxCost,
  requestedCost,
  seedItem,
  shop,
} from "./fake-shopify.mjs";
import {
  applyOrder,
  confirmOrders,
  enforce,
  eraseOrder,
  expire,
  horizon,
  orderTag,
  overOrders,
  queries,
  recordCancelled,
  recordCreated,
  recordTouched,
  retryPause,
  sold,
  sweep,
} from "./engine.js";

const rule = (d, id = "11") =>
  d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?", shop, id);
function addRule(d, id, fields = {}) {
  const row = {
    cap: 5,
    per_order: null,
    hold_back: 0,
    source: "backorder",
    started: 0,
    ...fields,
  };
  d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,per_order,hold_back,source,started,updated) VALUES(?,?,?,?,?,?,?,0)",
    shop,
    id,
    row.cap,
    row.per_order,
    row.hold_back,
    row.source,
    row.started,
  );
}
function setup(t, options = {}) {
  const f = fixture(t);
  seedItem(f.d, "11", f.fake, { plan: "700", ...options.item });
  addRule(f.d, "11", options.rule);
  return f;
}
const guard = (fake, id = "11") => JSON.parse(fake.variants.get(id).metafield);

test("an order is counted once however often and in whatever order its events arrive", (t) => {
  const { d, ctx, fake } = setup(t);
  const first = fake.checkout("11", 2);
  assert.equal(recordCreated(ctx(), first.payload), true);
  assert.equal(recordCreated(ctx(), first.payload), false);
  assert.equal(recordCreated(ctx(), first.payload), false);
  assert.equal(sold(d, shop, rule(d)), 2);

  // A cancellation delivered before its own create must not be undone by it.
  const second = fake.checkout("11", 1);
  const created = second.payload;
  const cancelled = fake.cancel(second.order);
  assert.equal(recordCancelled(ctx(), cancelled), true);
  assert.equal(recordCreated(ctx(), created), false);
  assert.equal(sold(d, shop, rule(d)), 2);

  // Lines for variants without a rule, and malformed payloads, are ignored.
  assert.equal(
    recordCreated(ctx(), {
      id: 1,
      line_items: [{ variant_id: 99, quantity: 4 }],
    }),
    false,
  );
  assert.equal(recordCreated(ctx(), { id: "x" }), false);
  assert.equal(recordCreated(ctx(), null), false);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_orders").n, 2);
});

test("stored order records hold a keyed digest and a sealed ID, never the readable ID", (t) => {
  const { d, ctx, fake, env, v } = setup(t);
  const { order, payload } = fake.checkout("11", 1);
  recordCreated(ctx(), payload);
  const row = d.one("SELECT * FROM quantity_caps_orders");
  assert.equal(row.order_tag, orderTag(env, shop, order));
  assert.ok(!JSON.stringify(row).includes(order));
  assert.deepEqual(v.open(shop, row.ref), { order });
});

test("a read of Shopify replaces the provisional count", async (t) => {
  const { d, ctx, fake } = setup(t);
  const { order, payload } = fake.checkout("11", 3);
  recordCreated(ctx(), payload);
  // The buyer's order was edited down to one unit before we read it.
  fake.edit(order, "11", 1);
  assert.deepEqual(await confirmOrders(ctx()), { read: 1, failed: false });
  assert.equal(sold(d, shop, rule(d)), 1);
  assert.equal(d.one("SELECT dirty FROM quantity_caps_orders").dirty, 0);
  // Nothing is left to read, so nothing is asked.
  fake.log.length = 0;
  assert.deepEqual(await confirmOrders(ctx()), { read: 0, failed: false });
  assert.deepEqual(fake.log, []);

  // Units bought without one of this app's plans do not count.
  fake.orders.get(order).lines[0].plan = "999";
  recordTouched(ctx(), order);
  await confirmOrders(ctx());
  assert.equal(sold(d, shop, rule(d)), 0);
});

test("a failed read keeps the provisional count and is retried", async (t) => {
  const { d, ctx, fake } = setup(t);
  recordCreated(ctx(), fake.checkout("11", 2).payload);
  fake.fault = () => "refuse";
  assert.deepEqual(await confirmOrders(ctx()), { read: 1, failed: true });
  assert.equal(sold(d, shop, rule(d)), 2);
  assert.equal(d.one("SELECT attempts FROM quantity_caps_orders").attempts, 1);
  fake.fault = null;
  assert.deepEqual(await confirmOrders(ctx()), { read: 1, failed: false });
  assert.equal(d.one("SELECT dirty FROM quantity_caps_orders").dirty, 0);
});

test("the sweep counts orders whose webhooks never arrived, and their later cancellation", async (t) => {
  const { d, ctx, fake } = setup(t);
  const missed = fake.checkout("11", 2);
  fake.checkout("11", 1);
  assert.equal(await sweep(ctx()), true);
  assert.equal(sold(d, shop, rule(d)), 3);
  // Not due again for ten minutes.
  assert.equal(await sweep(ctx()), false);
  fake.cancel(missed.order);
  assert.equal(await sweep(ctx(Date.now() + 700000)), true);
  assert.equal(sold(d, shop, rule(d)), 1);
});

test("an edit can add a capped line to an order never seen before", async (t) => {
  const { d, ctx, fake } = setup(t);
  const { order } = fake.checkout("11", 2);
  assert.equal(recordTouched(ctx(), order), false);
  assert.equal(recordTouched(ctx(), order, true), true);
  assert.equal(sold(d, shop, rule(d)), 0);
  await confirmOrders(ctx());
  assert.equal(sold(d, shop, rule(d)), 2);
});

test("reaching the cap writes the checkout guard and pauses the offer", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 5, per_order: 3 } });
  await enforce(ctx(), null);
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 5, max: 3 });
  recordCreated(ctx(), fake.checkout("11", 3).payload);
  await enforce(ctx(), null);
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 2, max: 3 });
  assert.equal(fake.checkout("11", 3).reason, "guard");
  recordCreated(ctx(), fake.checkout("11", 2).payload);
  await enforce(ctx(), null);
  // The plan group is gone in Shopify and locally, so nothing can be bought.
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(fake.checkout("11", 1).reason, "unavailable");
  const item = d.one("SELECT plan,groupid FROM items WHERE id='11'");
  assert.deepEqual({ ...item }, { plan: null, groupid: null });
  assert.equal(
    d.one("SELECT state,reason FROM quantity_caps_pauses").state,
    "done",
  );
  // The plan is gone, but a cart filled before the pause may still carry
  // it: the Function keeps refusing that plan, and only that plan.
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 0, max: null });
  assert.equal(fake.unitsSold("11"), 5);
});

test("the hold-back margin stops sales before the cap", async (t) => {
  const { ctx, fake } = setup(t, { rule: { cap: 5, hold_back: 2 } });
  await enforce(ctx(), null);
  assert.equal(guard(fake).left, 3);
  recordCreated(ctx(), fake.checkout("11", 3).payload);
  await enforce(ctx(), null);
  assert.equal(fake.offerFor("11"), undefined);
});

test("an unanswered guard write is not repeated: it is settled by reading", async (t) => {
  const { d, ctx, fake } = setup(t);
  // Applied in Shopify, answer lost.
  fake.fault = (name) => (name === "QuantityCapsSet" ? "lost" : null);
  await enforce(ctx(), null);
  assert.equal(rule(d).sync, "uncertain");
  fake.fault = null;
  fake.log.length = 0;
  await enforce(ctx(), null);
  assert.deepEqual(fake.log, ["QuantityCapsGuard"]);
  assert.equal(rule(d).sync, "idle");
  assert.equal(rule(d).confirmed, rule(d).wanted);

  // Refused before it was applied: the read shows the old value, and only
  // that proof allows one new write.
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  fake.fault = (name) => (name === "QuantityCapsSet" ? "refuse" : null);
  await enforce(ctx(), null);
  assert.equal(rule(d).sync, "uncertain");
  assert.equal(guard(fake).left, 5);
  fake.fault = null;
  fake.log.length = 0;
  await enforce(ctx(), null);
  assert.deepEqual(fake.log, ["QuantityCapsGuard", "QuantityCapsSet"]);
  assert.equal(guard(fake).left, 4);
});

test("a pause whose answer is lost is confirmed by reading, never sent twice", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 1 } });
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  fake.fault = (name) => (name === "Remove" ? "lost" : null);
  await enforce(ctx(), null);
  assert.equal(
    d.one("SELECT state FROM quantity_caps_pauses").state,
    "uncertain",
  );
  // Local state still says live until Shopify is read.
  assert.equal(d.one("SELECT plan FROM items WHERE id='11'").plan, "700");
  fake.fault = null;
  fake.log.length = 0;
  await enforce(ctx(), null);
  assert.equal(fake.log.filter((name) => name === "Remove").length, 0);
  assert.equal(d.one("SELECT state FROM quantity_caps_pauses").state, "done");
  assert.equal(d.one("SELECT plan FROM items WHERE id='11'").plan, null);
});

test("a pause that never reached Shopify is sent again only after a read proves it", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 1 } });
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  fake.fault = (name) => (name === "Remove" ? "refuse" : null);
  await enforce(ctx(), null);
  assert.equal(
    d.one("SELECT state FROM quantity_caps_pauses").state,
    "uncertain",
  );
  assert.ok(fake.offerFor("11"));
  fake.fault = null;
  await enforce(ctx(), null);
  assert.equal(d.one("SELECT state FROM quantity_caps_pauses").state, "done");
  assert.equal(fake.offerFor("11"), undefined);
});

test("a plan group that is no longer exactly ours is not deleted", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 1 } });
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  fake.offerFor("11").variant = "12";
  await enforce(ctx(), null);
  assert.equal(
    d.one("SELECT state FROM quantity_caps_pauses").state,
    "blocked",
  );
  assert.equal(fake.groups.size, 1);
  assert.equal(fake.log.includes("Remove"), false);
});

test("cancelled units return to the count but a paused offer stays paused", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 2 } });
  const { order, payload } = fake.checkout("11", 2);
  recordCreated(ctx(), payload);
  await enforce(ctx(), null);
  assert.equal(fake.offerFor("11"), undefined);
  recordCancelled(ctx(), fake.cancel(order));
  await confirmOrders(ctx());
  await enforce(ctx(), null);
  assert.equal(sold(d, shop, rule(d)), 0);
  assert.equal(fake.offerFor("11"), undefined);
});

test("a stock-source offer pauses when Shopify's settings stop protecting it", async (t) => {
  const { d, ctx, fake } = setup(t, {
    item: { plan: "700", stock: 4, source: "stock" },
    rule: { cap: null, source: "stock" },
  });
  await enforce(ctx(), 0);
  assert.equal(rule(d).drift, null);
  assert.ok(fake.offerFor("11"));
  fake.variants.get("11").policy = "CONTINUE";
  await enforce(ctx(), 0);
  assert.equal(rule(d).drift, "policy");
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(
    d.one("SELECT reason FROM quantity_caps_pauses").reason,
    "drift",
  );
});

test("a plan that no longer reserves at sale is drift too", async (t) => {
  const { d, ctx, fake } = setup(t, {
    item: { plan: "700", stock: 4, source: "stock" },
    rule: { cap: null, source: "stock" },
  });
  fake.offerFor("11").reserve = "ON_FULFILLMENT";
  await enforce(ctx(), 0);
  assert.equal(rule(d).drift, "reserve");
  assert.equal(fake.offerFor("11"), undefined);
});

test("the periodic check repairs a guard value changed behind our back", async (t) => {
  const { ctx, fake } = setup(t);
  await enforce(ctx(), null);
  fake.variants.get("11").metafield = JSON.stringify({
    v: 1,
    plan: "700",
    left: 999,
    max: null,
  });
  await enforce(ctx(), 0);
  assert.equal(guard(fake).left, 5);
});

test("orders past the cap are listed oldest first for staff who may see orders", (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 3 } });
  const a = fake.checkout("11", 2);
  const b = fake.checkout("11", 2);
  const c = fake.checkout("11", 1);
  for (const { payload } of [c, a, b]) recordCreated(ctx(), payload);
  assert.deepEqual(overOrders(ctx(), rule(d)), [
    { order: b.order, units: 2, over: 1 },
    { order: c.order, units: 1, over: 1 },
  ]);
});

test("erasing an order removes its record and keeps the cap honest", async (t) => {
  const { d, ctx, fake } = setup(t);
  const { order, payload } = fake.checkout("11", 2);
  recordCreated(ctx(), payload);
  eraseOrder(ctx(), order);
  eraseOrder(ctx(), order);
  const row = d.one("SELECT * FROM quantity_caps_orders");
  assert.equal(row.ref, null);
  assert.equal(row.erased, 1);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_lines").n, 0);
  assert.equal(rule(d).folded, 2);
  assert.equal(sold(d, shop, rule(d)), 2);
  // Replays, reads and sweeps cannot count the erased order a second time.
  assert.equal(recordCreated(ctx(), payload), false);
  applyOrder(ctx(), order, {
    ...fake.node(order),
    lines: fake.node(order).lineItems.nodes,
  });
  recordTouched(ctx(), order, true);
  await confirmOrders(ctx());
  await sweep(ctx());
  assert.equal(sold(d, shop, rule(d)), 2);
  assert.deepEqual(overOrders(ctx(), { ...rule(d), cap: 1 }), []);
  eraseOrder(ctx(), "not-a-number");
});

test("retention folds old orders into an anonymous total and drops unused records", (t) => {
  const { d, ctx, fake } = setup(t);
  seedItem(d, "12", fake, { plan: "701" });
  const now = Date.now();
  const counted = fake.checkout("11", 2);
  recordCreated(ctx(now), counted.payload);
  // No rule covers variant 12 any more.
  addRule(d, "12");
  recordCreated(ctx(now), fake.checkout("12", 1).payload);
  d.run("DELETE FROM quantity_caps_rules WHERE id='12'");
  assert.equal(expire(ctx(now)), false);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_orders").n, 2);
  // Thirty days untouched: the unused record goes, the counted one stays.
  assert.equal(expire(ctx(now + 31 * 86400000)), false);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_orders").n, 1);
  assert.equal(sold(d, shop, rule(d)), 2);
  // Past the horizon the record goes and its units stay in the total.
  d.run("UPDATE quantity_caps_orders SET created=?", now - horizon - 1);
  assert.equal(expire(ctx(now)), false);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_orders").n, 0);
  assert.equal(rule(d).folded, 2);
  assert.equal(sold(d, shop, rule(d)), 2);
  // An event for an order that old is never counted again.
  assert.equal(
    recordCreated(ctx(now), {
      ...counted.payload,
      created_at: new Date(now - horizon - 1).toISOString(),
    }),
    false,
  );
  assert.equal(expire(ctx(now)), false);
});

test("every query fits Shopify's single-query cost limit, and the fake enforces it", async (t) => {
  const { fake } = setup(t);
  for (const [name, query] of Object.entries(queries))
    assert.ok(requestedCost(query) <= maxCost, name);
  // The sweep is the expensive one: 25 orders of 10 lines.
  assert.equal(requestedCost(queries.sweep), 827);
  const wide = queries.sweep
    .replace("first:25", "first:50")
    .replace("first:10", "first:50");
  assert.equal(requestedCost(wide), 7652);
  await assert.rejects(
    fake.g(wide, { query: "updated_at:>='2000-01-01T00:00:00Z'" }),
    /max cost limit/,
  );
  assert.deepEqual(fake.refused, ["QuantityCapsSweep"]);
});

test("the sweep walks every page, a few per pass, and keeps its place", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 500 } });
  for (let order = 0; order < 60; order++) fake.checkout("11", 1);
  const state = () => d.one("SELECT cursor,ran FROM quantity_caps_sweeps");
  // One page of 25 per pass here. A walk under way continues at once.
  assert.equal(await sweep(ctx(), 1), true);
  assert.equal(sold(d, shop, rule(d)), 25);
  assert.equal(state().cursor, "25");
  assert.equal(await sweep(ctx(), 1), true);
  assert.equal(await sweep(ctx(), 1), true);
  assert.equal(sold(d, shop, rule(d)), 60);
  assert.equal(state().cursor, null);
  assert.ok(state().ran > 0);
  assert.equal(await sweep(ctx(), 1), false);
  assert.deepEqual(fake.refused, []);
  assert.equal(
    fake.log.filter((name) => name === "QuantityCapsSweep").length,
    3,
  );
});

test("an order too long for the sweep page is counted from its own read", async (t) => {
  const { d, ctx, fake } = setup(t);
  // Eleven ordinary lines first, so the capped line is not on the page.
  fake.place([
    ...Array.from({ length: 11 }, (_, n) => ({
      variant: String(900 + n),
      quantity: 1,
    })),
    { variant: "11", plan: "700", quantity: 2 },
  ]);
  assert.equal(await sweep(ctx()), true);
  assert.equal(sold(d, shop, rule(d)), 0);
  assert.equal(d.one("SELECT dirty FROM quantity_caps_orders").dirty, 1);
  assert.deepEqual(await confirmOrders(ctx()), { read: 1, failed: false });
  assert.equal(sold(d, shop, rule(d)), 2);
});

test("a failing sweep is retried on its schedule, not on every pass", async (t) => {
  const { d, ctx, fake } = setup(t);
  fake.checkout("11", 2);
  fake.fault = (name) => (name === "QuantityCapsSweep" ? "refuse" : null);
  const start = Date.now();
  const asked = () =>
    fake.log.filter((name) => name === "QuantityCapsSweep").length;
  await assert.rejects(sweep(ctx(start)), /unavailable/);
  assert.equal(d.one("SELECT failed FROM quantity_caps_sweeps").failed, start);
  // The next worker passes do not ask again, and do not fail.
  for (const later of [30000, 60000, 590000])
    assert.equal(await sweep(ctx(start + later)), false);
  assert.equal(asked(), 1);
  await assert.rejects(sweep(ctx(start + 600000)), /unavailable/);
  assert.equal(asked(), 2);
  fake.fault = null;
  assert.equal(await sweep(ctx(start + 1200000)), true);
  assert.equal(sold(d, shop, rule(d)), 2);
  assert.equal(d.one("SELECT failed FROM quantity_caps_sweeps").failed, 0);
});

test("an order for the variant without our plan never pauses the offer", async (t) => {
  const { d, ctx, fake } = setup(t, { rule: { cap: 2 } });
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  await confirmOrders(ctx());
  await enforce(ctx(), null);
  assert.equal(guard(fake).left, 1);
  // A draft order for the same variant, sold without the preorder plan. Its
  // webhook payload cannot be told apart from a preorder.
  assert.equal(
    recordCreated(ctx(), fake.place([{ variant: "11", quantity: 1 }]).payload),
    true,
  );
  assert.equal(sold(d, shop, rule(d)), 2);
  // Shopify cannot be read: the reversible guard moves, the offer stays.
  fake.fault = (name) => (name === "QuantityCapsOrder" ? "refuse" : null);
  await enforce(ctx(), null);
  assert.equal(guard(fake).left, 0);
  assert.ok(fake.offerFor("11"));
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_pauses").n, 0);
  // Once read, the order does not count and the guard reopens.
  fake.fault = null;
  await enforce(ctx(), null);
  assert.equal(sold(d, shop, rule(d)), 1);
  assert.equal(guard(fake).left, 1);
  assert.ok(fake.offerFor("11"));
  assert.equal(d.one("SELECT plan FROM items WHERE id='11'").plan, "700");
  assert.equal(fake.log.includes("Remove"), false);
  // A real preorder for the last unit still pauses it.
  recordCreated(ctx(), fake.checkout("11", 1).payload);
  await enforce(ctx(), null);
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(d.one("SELECT state FROM quantity_caps_pauses").state, "done");
});

for (const [what, broken] of [
  ["the group read fails", "PlanContents"],
  ["the delete fails", "Remove"],
])
  test(`an outage of any length ends with one pause once Shopify recovers (${what})`, async (t) => {
    const { d, ctx, fake } = setup(t, { rule: { cap: 1 } });
    recordCreated(ctx(), fake.checkout("11", 1).payload);
    await confirmOrders(ctx());
    fake.fault = (name) => (name === broken ? "refuse" : null);
    const start = Date.now();
    const pause = () =>
      d.one("SELECT state,attempts FROM quantity_caps_pauses");
    // A burst of order webhooks in the same moment tries twice, not eight
    // times: one immediate repeat, then the wait.
    for (let burst = 0; burst < 8; burst++) await enforce(ctx(start), null);
    assert.equal(fake.log.filter((name) => name === "PlanContents").length, 2);
    // Forty worker passes, twenty minutes, with Shopify still failing.
    let now = start;
    for (let pass = 0; pass < 40; pass++)
      await enforce(ctx((now += 30000)), null);
    assert.notEqual(pause().state, "blocked");
    assert.notEqual(pause().state, "done");
    assert.ok(pause().attempts > 5);
    assert.ok(fake.offerFor("11"));
    fake.fault = null;
    fake.log.length = 0;
    for (let pass = 0; pass < 3; pass++)
      await enforce(ctx((now += 30000)), null);
    assert.equal(pause().state, "done");
    assert.equal(fake.offerFor("11"), undefined);
    assert.equal(fake.log.filter((name) => name === "Remove").length, 1);
    assert.equal(d.one("SELECT plan FROM items WHERE id='11'").plan, null);
    assert.ok(retryPause < 30000);
  });

test("a stock-source variant that stops tracking inventory is drift, and a local hint brings the check forward", async (t) => {
  const { d, ctx, fake } = setup(t, {
    item: { stock: 9, source: "stock" },
    rule: { cap: null, source: "stock" },
  });
  let now = Date.now();
  await enforce(ctx(now));
  assert.equal(rule(d).drift, null);
  assert.notEqual(fake.offerFor("11"), undefined);
  // Untracked: DENY no longer limits anything in Shopify.
  fake.variants.get("11").tracked = false;
  assert.equal(fake.checkout("11", 50).ok, true);
  await enforce(ctx((now += 600001)));
  assert.equal(rule(d).drift, "policy");
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(
    d.one("SELECT reason FROM quantity_caps_pauses").reason,
    "drift",
  );

  // The policy flips to CONTINUE one second after a check. The app's own
  // catalog sync notices: the next worker pass asks Shopify at once.
  const hinted = setup(t, {
    item: { stock: 9, source: "stock" },
    rule: { cap: null, source: "stock" },
  });
  await enforce(hinted.ctx(now));
  hinted.fake.variants.get("11").policy = "CONTINUE";
  await enforce(hinted.ctx(now + 1000));
  assert.notEqual(hinted.fake.offerFor("11"), undefined, "not yet known");
  hinted.d.run("UPDATE items SET policy='CONTINUE' WHERE id='11'");
  await enforce(hinted.ctx(now + 31000));
  assert.equal(hinted.fake.offerFor("11"), undefined);
  // A wrong hint costs one read and pauses nothing.
  const wrong = setup(t, {
    item: { stock: 9, source: "stock" },
    rule: { cap: null, source: "stock" },
  });
  await enforce(wrong.ctx(now));
  wrong.d.run("UPDATE items SET policy='CONTINUE' WHERE id='11'");
  await enforce(wrong.ctx(now + 31000));
  assert.notEqual(wrong.fake.offerFor("11"), undefined);
  assert.equal(rule(wrong.d).drift, null);
});
