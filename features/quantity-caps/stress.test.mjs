// Concurrency stress for the cap. Buyers check out against the fake Shopify
// (which runs the real validation Function against the real metafield value
// this feature writes), and their webhooks reach the real server late, twice,
// out of order or not at all. DESIGN.md states what is and is not promised;
// each promise is asserted here.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { fakeShopify, fixture, seedItem, shop } from "./fake-shopify.mjs";
import feature, { settled } from "./index.js";
import { overOrders, sold } from "./engine.js";

const rule = (d) =>
  d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id='11'", shop);
// A small deterministic generator, so a failure can be replayed.
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
async function limit(f, fields) {
  const { body } = await f
    .admin({
      action: "quantityCapsSave",
      id: "11",
      cap: null,
      perOrder: null,
      holdBack: 0,
      source: "backorder",
      ...fields,
    })
    .expect(200);
  assert.equal(body.ok, true);
}
// Worker passes until nothing is left to read, with the sweep forced due.
async function reconcile(f) {
  for (let pass = 0; pass < 5; pass++) {
    f.d.run("UPDATE quantity_caps_sweeps SET ran=0");
    await feature.tick(f.ctx());
  }
}

// Deterministic interleaving. Time is the sequence of events: each step is
// either one buyer finishing checkout or one webhook being delivered and
// fully handled. A webhook arrives up to `lag` checkouts late, may arrive
// twice, and one in ten never arrives (the worker's sweep finds those).
for (const [seed, lag] of [
  [1, 0],
  [7, 3],
  [42, 8],
  [99, 20],
])
  test(`the cap is exceeded by no more than what Shopify has sold but not yet reported (seed ${seed}, lag ${lag})`, async (t) => {
    const f = fixture(t);
    const { d, fake, hook } = f;
    seedItem(d, "11", fake, { plan: "700" });
    const cap = 60,
      perOrder = 3;
    await limit(f, { cap, perOrder });
    const next = random(seed);
    const queue = []; // { due, payload }
    let unreported = 0; // most units sold but not yet counted, at any checkout
    let lost = 0;
    const deliver = async (payload) => {
      await hook("orders/create", payload).expect(200);
      await settled();
    };
    for (let step = 1; step <= 200; step++) {
      for (const entry of queue.filter(({ due }) => due <= step)) {
        queue.splice(queue.indexOf(entry), 1);
        await deliver(entry.payload);
      }
      if (step % 40 === 0) await reconcile(f); // a worker pass with a sweep
      const counted = sold(d, shop, rule(d));
      const quantity = 1 + Math.floor(next() * perOrder);
      const result = fake.checkout("11", quantity);
      if (!result.ok) continue;
      // The guard the buyer was checked against was exactly our count.
      assert.ok(quantity <= cap - counted, `step ${step}`);
      unreported = Math.max(unreported, fake.unitsSold("11") - counted);
      const fate = next();
      if (lag && fate < 0.1) {
        lost++;
        continue;
      }
      const due = step + 1 + Math.floor(next() * (lag + 1)) - (lag ? 0 : 1);
      queue.push({ due, payload: result.payload });
      if (fate > 0.8) queue.push({ due: due + 1, payload: result.payload });
      if (!lag) {
        queue.length = 0;
        await deliver(result.payload);
      }
    }
    for (const { payload } of queue) await deliver(payload);
    await reconcile(f);

    const units = fake.unitsSold("11");
    // The count is exact: every unit Shopify sold, once, lost webhooks included.
    assert.equal(sold(d, shop, rule(d)), units);
    // The offer was paused by exactly one delete and stays closed.
    assert.ok(units >= cap);
    assert.equal(fake.offerFor("11"), undefined);
    assert.equal(fake.log.filter((name) => name === "Remove").length, 1);
    assert.equal(fake.checkout("11", 1).ok, false);
    // The promise: the overshoot never exceeds the units in flight.
    assert.ok(units - cap <= unreported, `${units - cap} > ${unreported}`);
    if (!lag) assert.equal(units, cap);
    // Every unit past the cap is reported to the merchant, order by order.
    assert.equal(
      feature.load({ ...f.ctx(), staff: {} }).rules[0].over,
      units - cap,
    );
    assert.equal(
      overOrders(f.ctx(), rule(d), 1000).reduce(
        (sum, row) => sum + row.over,
        0,
      ),
      units - cap,
    );
    t.diagnostic(
      `cap ${cap}, sold ${units}, lost webhooks ${lost}, most units in flight ${unreported}`,
    );
  });

// Real concurrency against the server: parallel requests, interleaved
// handlers, the shop lock. Timing varies from run to run, so only what must
// hold for every interleaving is asserted.
test("parallel webhooks: exact count, one pause, nothing sold after sales were stopped", async (t) => {
  const f = fixture(t);
  const { d, fake, hook } = f;
  seedItem(d, "11", fake, { plan: "700" });
  const cap = 40,
    perOrder = 2;
  await limit(f, { cap, perOrder });
  const next = random(1234);
  let closed = null; // checkouts seen when our side stopped sales in Shopify
  let sequence = 0;
  const answer = fake.answer;
  fake.answer = (query, variables, name) => {
    const result = answer(query, variables, name);
    const left =
      name === "QuantityCapsSet"
        ? JSON.parse(variables.metafields[0].value).left
        : null;
    if (name === "Remove" || left === 0) closed ??= sequence;
    return result;
  };
  const accepted = [];
  const deliveries = [];
  await Promise.all(
    Array.from({ length: 150 }, async () => {
      await wait(Math.floor(next() * 2500));
      const quantity = 1 + Math.floor(next() * perOrder);
      const result = fake.checkout("11", quantity);
      const at = ++sequence;
      if (!result.ok) return;
      accepted.push({ at, quantity });
      const fate = next();
      if (fate < 0.1) return; // lost
      const send = async () => {
        await wait(Math.floor(next() * 8));
        await hook("orders/create", result.payload).expect(200);
      };
      deliveries.push(send());
      if (fate > 0.8) deliveries.push(send()); // delivered twice
    }),
  );
  await Promise.all(deliveries);
  await settled();
  await reconcile(f);
  const units = fake.unitsSold("11");
  assert.equal(sold(d, shop, rule(d)), units);
  assert.equal(
    d.one("SELECT count(*) n FROM quantity_caps_orders WHERE dirty=1").n,
    0,
  );
  assert.ok(units >= cap);
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(fake.log.filter((name) => name === "Remove").length, 1);
  assert.ok(accepted.every(({ quantity }) => quantity <= perOrder));
  assert.notEqual(closed, null);
  assert.ok(accepted.every(({ at }) => at <= closed));
  assert.equal(
    feature.load({ ...f.ctx(), staff: {} }).rules[0].over,
    units - cap,
  );
  t.diagnostic(`cap ${cap}, sold ${units} under real concurrency`);
});

test("when each order is counted before the next checkout the cap is exact", async (t) => {
  const f = fixture(t);
  const { d, fake, hook } = f;
  seedItem(d, "11", fake, { plan: "700" });
  await limit(f, { cap: 25, perOrder: 3 });
  const next = random(3);
  for (let buyer = 0; buyer < 60; buyer++) {
    const result = fake.checkout("11", 1 + Math.floor(next() * 3));
    if (!result.ok) continue;
    await hook("orders/create", result.payload).expect(200);
    await settled();
  }
  assert.equal(fake.unitsSold("11"), 25);
  assert.equal(sold(d, shop, rule(d)), 25);
  assert.equal(fake.offerFor("11"), undefined);
});

test("a hold-back margin at least as large as the window keeps sales under the cap", async (t) => {
  const f = fixture(t);
  const { d, fake, hook } = f;
  seedItem(d, "11", fake, { plan: "700" });
  // Up to five buyers finish checkout before any of their orders is counted,
  // each taking at most two units: a window of ten units.
  await limit(f, { cap: 40, perOrder: 2, holdBack: 10 });
  for (let wave = 0; wave < 20; wave++) {
    const orders = Array.from({ length: 5 }, () => fake.checkout("11", 2));
    await Promise.all(
      orders
        .filter((result) => result.ok)
        .map((result) => hook("orders/create", result.payload).expect(200)),
    );
    await settled();
  }
  assert.ok(fake.unitsSold("11") >= 30);
  assert.ok(fake.unitsSold("11") <= 40);
  assert.equal(fake.offerFor("11"), undefined);
});

test("presale from stock is a hard limit even with no webhooks and no Function", async (t) => {
  // This asserts the model of Shopify the design relies on: a DENY variant
  // whose plan reserves inventory at sale is decremented atomically.
  const f = fixture(t, { fake: fakeShopify({ guard: false }) });
  const { d, fake } = f;
  seedItem(d, "11", fake, { plan: "700", stock: 40, source: "stock" });
  d.run(
    "INSERT INTO quantity_caps_rules(shop,id,source,started,updated) VALUES(?,?,'stock',0,0)",
    shop,
    "11",
  );
  const next = random(11);
  await Promise.all(
    Array.from({ length: 200 }, async () => {
      await wait(Math.floor(next() * 20));
      fake.checkout("11", 1 + Math.floor(next() * 3));
    }),
  );
  assert.ok(fake.unitsSold("11") <= 40);
  assert.ok(fake.unitsSold("11") >= 38);
  assert.ok(fake.variants.get("11").stock >= 0);
  // The sweep still brings the count in line with Shopify.
  await reconcile(f);
  assert.equal(sold(d, shop, rule(d)), fake.unitsSold("11"));
});

test("a lower cap on a presale from stock stops early and can never pass the stock", async (t) => {
  const f = fixture(t);
  const { d, fake, hook } = f;
  seedItem(d, "11", fake, { stock: 30, source: "stock" });
  await limit(f, { source: "stock", cap: 20, perOrder: 2 });
  const groupid = fake.addOffer("11", "700", "ON_SALE");
  d.run(
    "UPDATE items SET plan='700',groupid=?,eta='2099-05-01',has_group=1 WHERE id='11'",
    groupid,
  );
  d.run("INSERT OR IGNORE INTO plans(shop,plan) VALUES(?,'700')", shop);
  await feature.tick(f.ctx());
  const next = random(5);
  const deliveries = [];
  await Promise.all(
    Array.from({ length: 120 }, async () => {
      await wait(Math.floor(next() * 30));
      const result = fake.checkout("11", 1 + Math.floor(next() * 2));
      if (result.ok)
        deliveries.push(
          wait(Math.floor(next() * 20)).then(() =>
            hook("orders/create", result.payload).expect(200),
          ),
        );
    }),
  );
  await Promise.all(deliveries);
  await settled();
  await reconcile(f);
  const units = fake.unitsSold("11");
  assert.ok(units >= 20 && units <= 30, String(units));
  assert.equal(sold(d, shop, rule(d)), units);
  assert.equal(fake.offerFor("11"), undefined);
});
