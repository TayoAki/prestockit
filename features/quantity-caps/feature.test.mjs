import test from "node:test";
import assert from "node:assert/strict";
import { fixture, seedItem, shop } from "./fake-shopify.mjs";
import feature, { settled } from "./index.js";
import { horizon, sold } from "./engine.js";

const rule = (d, id = "11") =>
  d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?", shop, id);
const saving = (extra = {}) => ({
  action: "quantityCapsSave",
  id: "11",
  cap: 3,
  perOrder: 2,
  holdBack: 0,
  source: "backorder",
  ...extra,
});
const guard = (fake, id = "11") => JSON.parse(fake.variants.get(id).metafield);

test("a merchant saves a limit and the checkout guard is written at once", async (t) => {
  const { d, admin, fake } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  const { body } = await admin(saving()).expect(200);
  assert.equal(body.ok, true);
  assert.equal(body.synced, true);
  assert.deepEqual(
    { ...body.rule, started: 0 },
    {
      id: "11",
      title: "Tee 11",
      cap: 3,
      perOrder: 2,
      holdBack: 0,
      source: "backorder",
      started: 0,
      sold: 0,
      left: 3,
      over: 0,
      live: true,
      stock: 0,
      next: null,
      siblings: [],
      moreSiblings: false,
      guard: "current",
      drift: null,
      pause: null,
    },
  );
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 3, max: 2 });
  // Saving again changes the limit, not the count's starting point.
  const started = rule(d).started;
  await admin(saving({ cap: 4 })).expect(200);
  assert.equal(rule(d).started, started);
  assert.equal(guard(fake).left, 4);
});

test("a saved limit survives Shopify being down and is applied by the worker", async (t) => {
  const { d, admin, fake, ctx } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  fake.fault = () => "refuse";
  const { body } = await admin(saving()).expect(200);
  assert.equal(body.ok, true);
  assert.equal(body.rule.guard, "pending");
  assert.equal(fake.variants.get("11").metafield, null);
  fake.fault = null;
  await feature.tick(ctx());
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 3, max: 2 });
});

test("only staff who may edit can change limits, and bodies are validated", async (t) => {
  const { d, admin, fake } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  await admin(saving(), null).expect(401);
  await admin(saving(), "forged").expect(401);
  await admin(saving(), "viewer").expect(403, { error: "staff_access" });
  for (const action of [
    "quantityCapsClear",
    "quantityCapsRestart",
    "quantityCapsOver",
  ])
    await admin({ action, id: "11" }, "viewer").expect(403);
  await admin({ action: "quantityCapsRecount" }, "viewer").expect(403);
  assert.equal(rule(d), undefined);
  for (const bad of [
    { cap: 0 },
    { cap: 1.5 },
    { cap: "3" },
    { perOrder: -1 },
    { holdBack: -1 },
    { source: "mixed" },
    { id: "11; drop" },
    { shop: "other.myshopify.com" },
  ])
    await admin(saving(bad)).expect(400);
  const { source: _, ...missing } = saving();
  await admin(missing).expect(400);
  await admin(saving({ id: "404" })).expect(404, { error: "unknown_variant" });
  // Business refusals are a 200 the panel can explain.
  assert.deepEqual(
    (await admin(saving({ cap: null, perOrder: null })).expect(200)).body,
    { ok: false, reason: "nothing_to_limit" },
  );
  assert.deepEqual(
    (await admin(saving({ cap: 3, holdBack: 3 })).expect(200)).body,
    { ok: false, reason: "hold_back" },
  );
  assert.deepEqual(
    (await admin(saving({ source: "stock" })).expect(200)).body,
    { ok: false, reason: "offer_live" },
  );
  assert.equal(rule(d), undefined);
  assert.equal(fake.variants.get("11").metafield, null);
});

test("the stock source cannot change under a live offer, and a limit can be removed", async (t) => {
  const { d, admin, fake, ctx } = fixture(t);
  seedItem(d, "11", fake, { stock: 4, source: "stock" });
  await admin(saving({ source: "stock", cap: null, perOrder: null })).expect(
    200,
  );
  assert.equal(rule(d).source, "stock");
  // Publish: the offer is now live.
  const groupid = fake.addOffer("11", "700", "ON_SALE");
  d.run(
    "UPDATE items SET plan='700',groupid=?,eta='2099-05-01',has_group=1",
    groupid,
  );
  assert.equal((await admin(saving()).expect(200)).body.reason, "offer_live");
  assert.equal(
    (await admin({ action: "quantityCapsClear", id: "11" }).expect(200)).body
      .reason,
    "offer_live",
  );
  assert.equal(rule(d).source, "stock");
  // A cap may still be added to the live presale.
  assert.equal(
    (
      await admin(saving({ source: "stock", cap: 2, perOrder: null })).expect(
        200,
      )
    ).body.ok,
    true,
  );
  assert.deepEqual(guard(fake), { v: 1, plan: "700", left: 2, max: null });

  // After a pause the limit can go. The guard is switched off first.
  fake.groups.clear();
  d.run("UPDATE items SET plan=NULL,groupid=NULL,eta=NULL,has_group=0");
  assert.deepEqual(
    (await admin({ action: "quantityCapsClear", id: "11" }).expect(200)).body,
    { ok: true, synced: true },
  );
  assert.deepEqual(guard(fake), { v: 1 });
  assert.deepEqual(feature.load({ ...ctx(), staff: {} }).rules, []);
  await feature.tick(ctx());
  assert.equal(rule(d), undefined);
  assert.deepEqual(
    (await admin({ action: "quantityCapsClear", id: "11" }).expect(200)).body,
    { ok: true, synced: true },
  );
});

test("signed order webhooks move the count and the guard; unsigned ones do nothing", async (t) => {
  const { d, admin, hook, fake } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  await admin(saving()).expect(200);
  const first = fake.checkout("11", 2);
  await hook("orders/create", first.payload, false).expect(401);
  assert.equal(sold(d, shop, rule(d)), 0);
  await hook("orders/create", first.payload).expect(200);
  await hook("orders/create", first.payload).expect(200);
  await settled();
  assert.equal(sold(d, shop, rule(d)), 2);
  assert.equal(guard(fake).left, 1);
  assert.equal(d.one("SELECT dirty FROM quantity_caps_orders").dirty, 0);

  // The last unit: the offer pauses without waiting for the worker.
  const last = fake.checkout("11", 1);
  await hook("orders/create", last.payload).expect(200);
  await settled();
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(d.one("SELECT plan FROM items WHERE id='11'").plan, null);

  // A cancellation releases units. A refund or an edit asks for a read.
  await hook("orders/cancelled", fake.cancel(first.order)).expect(200);
  await settled();
  assert.equal(sold(d, shop, rule(d)), 1);
  await hook("refunds/create", fake.refund(last.order, "11", 1)).expect(200);
  await settled();
  assert.equal(sold(d, shop, rule(d)), 0);
  await hook("orders/edited", fake.edit(last.order, "11", 1)).expect(200);
  await settled();
  assert.equal(sold(d, shop, rule(d)), 1);
});

test("the dashboard view reports progress, and staff who may see orders can list the overage", async (t) => {
  const { d, admin, hook, fake, ctx } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  await admin(saving({ cap: 2, perOrder: null })).expect(200);
  // Two checkouts finish before either is counted: the disclosed window.
  const a = fake.checkout("11", 2);
  const b = fake.checkout("11", 2);
  await hook("orders/create", a.payload).expect(200);
  await hook("orders/create", b.payload).expect(200);
  await settled();
  const view = feature.load({
    ...ctx(),
    staff: { canEdit: true, canReport: true },
  });
  assert.equal(view.canEdit, true);
  assert.equal(view.rules.length, 1);
  assert.deepEqual(
    {
      sold: view.rules[0].sold,
      left: view.rules[0].left,
      over: view.rules[0].over,
      live: view.rules[0].live,
      pause: view.rules[0].pause.state,
    },
    { sold: 4, left: 0, over: 2, live: false, pause: "done" },
  );
  assert.equal(JSON.stringify(view).includes(a.order), false);
  const { body } = await admin({ action: "quantityCapsOver", id: "11" }).expect(
    200,
  );
  assert.deepEqual(body, {
    ok: true,
    orders: [{ order: b.order, units: 2, over: 2 }],
  });
  await admin({ action: "quantityCapsOver", id: "12" }).expect(404);

  // A new count starts from now and forgets nothing about the orders.
  d.run("UPDATE quantity_caps_orders SET created=created-120000");
  const restarted = await admin({
    action: "quantityCapsRestart",
    id: "11",
  }).expect(200);
  assert.equal(restarted.body.rule.sold, 0);
  await admin({ action: "quantityCapsRecount" }).expect(200, { ok: true });
});

test("with the flag off the feature is inert", async (t) => {
  const { d, admin, hook, fake } = fixture(t, { flag: "0" });
  seedItem(d, "11", fake, { plan: "700" });
  await admin(saving()).expect(400);
  await hook("orders/create", fake.checkout("11", 1).payload).expect(400);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_rules").n, 0);
  assert.deepEqual(fake.log, []);
  // An unset flag is off as well.
  const unset = fixture(t, { flag: null });
  await unset.admin(saving()).expect(400);
});

test("erasure and retention run with the flag off", async (t) => {
  const on = fixture(t);
  seedItem(on.d, "11", on.fake, { plan: "700" });
  await on.admin(saving({ cap: 9 })).expect(200);
  const kept = on.fake.checkout("11", 1);
  const erased = on.fake.checkout("11", 2);
  for (const { payload } of [kept, erased])
    await on.hook("orders/create", payload).expect(200);
  await settled();
  await on
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "buyer@example.test" },
      orders_to_redact: [Number(erased.order)],
    })
    .expect(200);
  assert.equal(
    on.d.one(
      "SELECT count(*) n FROM quantity_caps_orders WHERE erased=1 AND ref IS NULL",
    ).n,
    1,
  );
  assert.equal(sold(on.d, shop, rule(on.d)), 3);

  // The hooks themselves ignore the flag: drive them as the registry does.
  const off = fixture(t, { flag: "0" });
  seedItem(off.d, "11", off.fake, { plan: "700" });
  off.d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,started,updated) VALUES(?,?,5,0,0)",
    shop,
    "11",
  );
  const old = Date.now() - horizon - 1000;
  off.d.run(
    "INSERT INTO quantity_caps_orders(shop,order_tag,ref,created,updated) VALUES(?,?,?,?,?)",
    shop,
    "tag",
    off.v.seal(shop, { order: "1" }),
    old,
    old,
  );
  off.d.run(
    "INSERT INTO quantity_caps_lines(shop,order_tag,id,units) VALUES(?,?,?,2)",
    shop,
    "tag",
    "11",
  );
  await off.work();
  assert.equal(off.d.one("SELECT count(*) n FROM quantity_caps_orders").n, 0);
  assert.equal(rule(off.d).folded, 2);
  // Uninstall: every row goes with the store.
  off.d.run("DELETE FROM stores WHERE shop=?", shop);
  for (const table of ["rules", "orders", "lines", "pauses", "sweeps"])
    assert.equal(
      off.d.one("SELECT count(*) n FROM quantity_caps_" + table).n,
      0,
      table,
    );
});

test("the dashboard is told the checkout rule is inactive until the owner declares it active", (t) => {
  const { ctx } = fixture(t);
  const load = (env) => feature.load({ ...ctx(), env, staff: {} }).checkout;
  assert.equal(load({}), "inactive");
  assert.equal(load({ QUANTITY_CAPS_CHECKOUT_RULE: "0" }), "inactive");
  assert.equal(load({ QUANTITY_CAPS_CHECKOUT_RULE: "1" }), "active");
});

test("a failing sweep fails one worker pass, not every pass", async (t) => {
  const { d, ctx, fake } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,started,updated) VALUES(?,'11',5,0,0)",
    shop,
  );
  fake.fault = (name) => (name === "QuantityCapsSweep" ? "refuse" : null);
  const start = Date.now();
  await assert.rejects(feature.tick(ctx(start)));
  // Three failing passes in a row would turn /health to 503.
  for (const later of [30000, 60000, 90000])
    await feature.tick(ctx(start + later));
  assert.equal(
    fake.log.filter((name) => name === "QuantityCapsSweep").length,
    1,
  );
});

test("with the flag off nothing listens, counts, asks Shopify or sends mail", async (t) => {
  const f = fixture(t, { flag: "0", mail: true });
  const { d, fake, hook } = f;
  seedItem(d, "11", fake, { plan: "700" });
  // Rows left behind by an earlier run with the flag on.
  d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,started,updated) VALUES(?,'11',1,0,0)",
    shop,
  );
  d.run(
    "INSERT INTO quantity_caps_pauses(shop,id,plan,groupid,reason,state,created,updated) VALUES(?,'11','700','g','cap','done',1,1)",
    shop,
  );
  const placed = fake.place([{ variant: "11", quantity: 5, plan: "700" }]);
  // Topics no enabled feature handles are refused, as before the feature.
  for (const [topic, payload] of [
    ["orders/create", placed.payload],
    ["orders/edited", fake.edit(placed.order, "11", 6)],
    ["refunds/create", fake.refund(placed.order, "11", 1)],
  ])
    await hook(topic, payload).expect(400);
  await hook("orders/cancelled", fake.cancel(placed.order));
  await settled();
  // The cancellation event reaches no one.
  assert.equal(
    f.emit("preorder.cancelled", {
      orderId: placed.order,
      whole: true,
      units: 5,
      source: "buyer",
      request: 1,
    }),
    0,
  );
  fake.log.length = 0;
  await f.work();
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_orders").n, 0);
  assert.equal(
    fake.log.filter((name) => name.startsWith("QuantityCaps")).length,
    0,
  );
  assert.notEqual(fake.offerFor("11"), undefined);
  assert.equal(fake.variants.get("11").metafield, null);
  assert.equal(f.mails.length, 0);
  assert.equal(f.events.length, 0);
  assert.equal(d.one("SELECT count(*) n FROM quantity_caps_sweeps").n, 0);
  for (const action of [
    "quantityCapsRestart",
    "quantityCapsClear",
    "quantityCapsOver",
  ])
    await f.admin({ action, id: "11" }).expect(400);
  await f.admin({ action: "quantityCapsRecount" }).expect(400);
});

test("lowering a limit below what is already sold pauses the offer on that save", async (t) => {
  const { d, admin, hook, fake } = fixture(t);
  seedItem(d, "11", fake, { plan: "700" });
  await admin(saving({ cap: 10, perOrder: null })).expect(200);
  await hook("orders/create", fake.checkout("11", 4).payload).expect(200);
  await settled();
  assert.notEqual(fake.offerFor("11"), undefined);
  const { body } = await admin(saving({ cap: 3, perOrder: null })).expect(200);
  assert.equal(body.ok, true);
  assert.equal(fake.offerFor("11"), undefined);
  assert.equal(body.rule.over, 1);
  assert.equal(body.rule.left, 0);
  assert.equal(body.rule.live, false);
  assert.equal(fake.log.filter((name) => name === "Remove").length, 1);
});
