// What the merchant is told: one email per automatic pause, `cap.reached`
// once per offer, and whether the checkout rule is switched on in the store.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { contact, fixture, seedItem, shop } from "./fake-shopify.mjs";
import feature, { settled } from "./index.js";
import {
  detectCheckout,
  enforce,
  migrate,
  noticeMail,
  notify,
  recordCreated,
  retryPause,
} from "./engine.js";

function setup(t, { cap = 5, mail = true, env } = {}) {
  const f = fixture(t, { mail, env });
  seedItem(f.d, "11", f.fake, { plan: "700" });
  f.d.run(
    "INSERT INTO quantity_caps_rules(shop,id,cap,started,updated) VALUES(?,'11',?,0,0)",
    shop,
    cap,
  );
  f.fill = (units = cap) =>
    recordCreated(
      f.ctx(),
      f.fake.place([{ variant: "11", quantity: units, plan: "700" }]).payload,
    );
  // A new offer for the same variant, as the merchant's Publish creates it.
  f.republish = (plan) => {
    const groupid = f.fake.addOffer("11", plan);
    f.d.run(
      "UPDATE items SET plan=?,groupid=?,eta='2099-05-01',has_group=1 WHERE id='11'",
      plan,
      groupid,
    );
    f.d.run("INSERT OR IGNORE INTO plans(shop,plan) VALUES(?,?)", shop, plan);
  };
  f.pause = () =>
    f.d.one(
      "SELECT * FROM quantity_caps_pauses ORDER BY created DESC,plan DESC",
    );
  f.removes = () => f.fake.log.filter((name) => name === "Remove").length;
  return f;
}

test("the merchant gets one email when an offer pauses itself, however many passes follow", async (t) => {
  const f = setup(t);
  f.fill(5);
  let now = Date.now();
  await feature.tick(f.ctx(now));
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.mails.length, 1);
  const [mail] = f.mails;
  assert.deepEqual(mail.to, [contact]);
  assert.equal(mail.subject, "Preorder offer paused: Tee 11");
  assert.match(mail.text, /limit of 5 units \(5 counted\)/);
  assert.match(mail.text, /never published again automatically/);
  for (let pass = 0; pass < 5; pass++)
    await feature.tick(f.ctx((now += 30000)));
  // More orders for the paused offer, and a duplicate of each signal.
  f.fill(2);
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.mails.length, 1);
  assert.equal(f.pause().notified, 1);
});

test("the mail key and the mail log hold the variant and plan, nothing about a buyer or an order", async (t) => {
  const f = setup(t);
  f.fill(5);
  const order = [...f.fake.orders.keys()][0];
  await feature.tick(f.ctx());
  const rows = f.d.all("SELECT * FROM feature_mail");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].feature, "quantity-caps");
  assert.equal(rows[0].key, "pause-11-700");
  assert.equal(rows[0].state, "accepted");
  const stored = JSON.stringify(rows) + f.pause().notice;
  assert.ok(!stored.includes(order));
  assert.ok(!stored.includes(contact));
  assert.ok(!JSON.stringify(f.mails[0]).includes(order));
});

test("nothing is mailed while the pause has not taken effect, and once when it has", async (t) => {
  const f = setup(t);
  f.fill(5);
  f.fake.fault = (name) => (name === "Remove" ? "refuse" : null);
  let now = Date.now();
  for (let pass = 0; pass < 4; pass++)
    await feature.tick(f.ctx((now += retryPause + 1)));
  assert.notEqual(f.pause().state, "done");
  assert.notEqual(f.fake.offerFor("11"), undefined);
  assert.equal(f.mails.length, 0);
  f.fake.fault = null;
  for (let pass = 0; pass < 3; pass++)
    await feature.tick(f.ctx((now += 60001)));
  assert.equal(f.pause().state, "done");
  assert.equal(f.mails.length, 1);
  await feature.tick(f.ctx((now += retryPause + 1)));
  assert.equal(f.mails.length, 1);
});

test("an unanswered mail request is repeated with the identical message and key, then never again", async (t) => {
  const f = setup(t);
  f.fill(5);
  f.mailFault = () => "lost";
  let now = Date.now();
  await feature.tick(f.ctx(now));
  assert.equal(f.mails.length, 1);
  assert.equal(f.pause().notified, 0);
  // The product is renamed and the count moves before the retry. The
  // message does not change: its fields were frozen with the pause.
  f.d.run("UPDATE items SET title='Renamed' WHERE id='11'");
  f.fill(3);
  f.mailFault = () => 429;
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.pause().notified, 0);
  f.mailFault = null;
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.mails.length, 3);
  assert.equal(f.pause().notified, 1);
  const [first, second, third] = f.mails;
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.match(first.key, /^feature-[0-9a-f]{64}$/);
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.mails.length, 3);
  assert.equal(
    f.d.one("SELECT state FROM feature_mail WHERE key='pause-11-700'").state,
    "accepted",
  );
  // The address was kept, sealed, only while a retry was possible.
  assert.equal(JSON.parse(f.pause().notice).to, null);
});

test("the contact address is sealed while a retry is pending, and a retry survives the address changing", async (t) => {
  const f = setup(t);
  f.fill(5);
  f.mailFault = () => "lost";
  let now = Date.now();
  await feature.tick(f.ctx(now));
  const pending = JSON.parse(f.pause().notice);
  assert.equal(typeof pending.to, "string");
  assert.ok(!f.pause().notice.includes(contact));
  assert.deepEqual(f.v.open(shop, pending.to), { to: contact });
  // The store's address changes. The retry is the same message to the same
  // address, so the provider can recognise it as the same request.
  f.fake.email = "other@example.test";
  f.mailFault = null;
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.mails.length, 2);
  assert.deepEqual(f.mails[1], f.mails[0]);
  assert.equal(f.pause().notified, 1);
});

test("a notice whose outcome stays unknown is given up after a day, not asked about forever", async (t) => {
  const f = setup(t);
  f.fill(5);
  f.mailFault = () => "lost";
  const start = Date.now();
  await feature.tick(f.ctx(start));
  await feature.tick(f.ctx(start + 60000));
  assert.equal(f.pause().notified, 0);
  await feature.tick(f.ctx(start + 86400000 + 60000));
  assert.equal(f.pause().notified, 1);
  const sent = f.mails.length;
  await feature.tick(f.ctx(start + 86400000 + 120000));
  assert.equal(f.mails.length, sent);
});

test("a refused mail, a missing address and unconfigured mail are settled, not retried forever", async (t) => {
  const refused = setup(t);
  refused.fill(5);
  refused.mailFault = () => 422;
  await feature.tick(refused.ctx());
  await feature.tick(refused.ctx(Date.now() + 30000));
  assert.equal(refused.mails.length, 1);
  assert.equal(refused.pause().notified, 1);

  const silent = setup(t);
  silent.fill(5);
  silent.fake.email = null;
  await feature.tick(silent.ctx());
  assert.equal(silent.mails.length, 0);
  assert.equal(silent.pause().notified, 1);

  const off = setup(t, { mail: false });
  off.fill(5);
  await feature.tick(off.ctx());
  assert.equal(off.mails.length, 0);
  assert.equal(off.pause().notified, 1);
  assert.equal(off.fake.offerFor("11"), undefined);

  // Shopify cannot be asked for the address: asked again on a later pass.
  const down = setup(t);
  down.fill(5);
  await enforce(down.ctx(), null);
  down.fake.fault = (name) =>
    name === "QuantityCapsContact" ? "refuse" : null;
  await notify(down.ctx());
  assert.equal(down.pause().notified, 0);
  down.fake.fault = null;
  await notify(down.ctx());
  assert.equal(down.mails.length, 1);
});

test("an offer that could not be paused is announced as needing action, once", async (t) => {
  const f = setup(t);
  f.fill(5);
  // Another variant was added to the plan group behind our back.
  const answer = f.fake.answer;
  let foreign = true;
  f.fake.answer = (query, variables, name) => {
    const result = answer(query, variables, name);
    if (foreign && result?.sellingPlanGroup?.productVariants)
      result.sellingPlanGroup.productVariants.nodes.push({
        id: "gid://shopify/ProductVariant/99",
      });
    return result;
  };
  let now = Date.now();
  await feature.tick(f.ctx(now));
  assert.equal(f.pause().state, "blocked");
  assert.notEqual(f.fake.offerFor("11"), undefined);
  assert.equal(f.mails.length, 1);
  assert.match(f.mails[0].subject, /^Action needed: preorder limit reached/);
  assert.match(f.mails[0].text, /still selling/);
  // The merchant repairs the group and saves the limit again: the pause
  // goes through, and the same pause is not announced a second time.
  foreign = false;
  await f
    .admin({
      action: "quantityCapsSave",
      id: "11",
      cap: 5,
      perOrder: null,
      holdBack: 0,
      source: "backorder",
    })
    .expect(200);
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.pause().state, "done");
  assert.equal(f.mails.length, 1);
});

test("the notice is written in the language the merchant saved the limit in", async (t) => {
  for (const [language, subject] of [
    ["fr", /^Offre de précommande mise en pause : Tee 11$/],
    ["es", /^Oferta de reserva en pausa: Tee 11$/],
    [undefined, /^Preorder offer paused: Tee 11$/],
  ]) {
    const f = fixture(t, { mail: true });
    seedItem(f.d, "11", f.fake, { plan: "700" });
    const { body } = await f
      .admin({
        action: "quantityCapsSave",
        id: "11",
        cap: 2,
        perOrder: null,
        holdBack: 0,
        source: "backorder",
        ...(language ? { language } : {}),
      })
      .expect(200);
    assert.equal(body.ok, true);
    const { payload } = f.fake.checkout("11", 2);
    await f.hook("orders/create", payload).expect(200);
    await settled();
    assert.equal(f.fake.offerFor("11"), undefined);
    // Mail is worker work: the webhook's own pass sends nothing.
    assert.equal(f.mails.length, 0);
    await feature.tick(f.ctx());
    assert.equal(f.mails.length, 1);
    assert.match(f.mails[0].subject, subject);
  }
  await fixture(t)
    .admin({
      action: "quantityCapsSave",
      id: "11",
      cap: 2,
      perOrder: null,
      holdBack: 0,
      source: "backorder",
      language: "de",
    })
    .expect(400);
});

test("every notice ships in English, French and Spanish, and a drift pause has its own text", async (t) => {
  const subjects = new Set();
  for (const language of ["en", "fr", "es"])
    for (const kind of ["cap", "drift", "blocked"]) {
      const mail = noticeMail({
        kind,
        language,
        title: "Tee",
        cap: 5,
        units: 6,
      });
      assert.ok(mail.subject.includes("Tee") && mail.text.includes("Tee"));
      assert.ok(mail.text.length > 80);
      subjects.add(language + mail.text);
    }
  assert.equal(subjects.size, 9);
  assert.match(
    noticeMail({ kind: "cap", language: "xx", title: "Tee", cap: 1, units: 1 })
      .subject,
    /^Preorder offer paused/,
  );

  const f = fixture(t, { mail: true });
  seedItem(f.d, "11", f.fake, { plan: "700", stock: 9, source: "stock" });
  f.d.run(
    "INSERT INTO quantity_caps_rules(shop,id,source,started,updated) VALUES(?,'11','stock',0,0)",
    shop,
  );
  f.fake.variants.get("11").policy = "CONTINUE";
  await feature.tick(f.ctx());
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.mails.length, 1);
  assert.match(f.mails[0].text, /inventory settings no longer stop sales/);
  // A drift pause is not a reached cap: the other features are not told.
  assert.equal(f.events.length, 0);
});

test("the pause and `cap.reached` happen once per offer, through any number of passes and signals", async (t) => {
  const f = setup(t, { mail: false });
  const { payload } = f.fake.place([
    { variant: "11", quantity: 5, plan: "700" },
  ]);
  // The same create five times, in parallel, through the real server.
  await Promise.all(
    Array.from({ length: 5 }, () =>
      f.hook("orders/create", payload).expect(200),
    ),
  );
  await settled();
  let now = Date.now();
  for (let pass = 0; pass < 4; pass++)
    await feature.tick(f.ctx((now += 30000)));
  await enforce(f.ctx((now += 30000)));
  assert.equal(f.removes(), 1);
  assert.equal(f.d.one("SELECT count(*) n FROM quantity_caps_pauses").n, 1);
  assert.deepEqual(f.events, [
    {
      shop,
      topic: "cap.reached",
      payload: { variantId: "11", cap: 5, units: 5 },
    },
  ]);
});

test("a paused offer is never republished; publishing again without room pauses the new offer and says so again", async (t) => {
  const f = setup(t);
  f.fill(5);
  let now = Date.now();
  await feature.tick(f.ctx(now));
  assert.equal(f.fake.offerFor("11"), undefined);
  // Units come back: the count drops, the offer stays paused.
  const [order] = [...f.fake.orders.keys()];
  f.fake.edit(order, "11", 1);
  await f.hook("orders/edited", { order_edit: { order_id: Number(order) } });
  await settled();
  for (let pass = 0; pass < 3; pass++)
    await feature.tick(f.ctx((now += 30000)));
  const view = () => feature.load({ ...f.ctx(), staff: {} }).rules[0];
  assert.equal(view().sold, 1);
  assert.equal(view().live, false);
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.removes(), 1);

  // The merchant publishes again. Four units are free, so it stays live.
  f.republish("701");
  await feature.tick(f.ctx((now += 30000)));
  assert.notEqual(f.fake.offerFor("11"), undefined);
  assert.deepEqual(JSON.parse(f.fake.variants.get("11").metafield), {
    v: 1,
    plan: "701",
    left: 4,
    max: null,
  });
  assert.equal(f.mails.length, 1);
  // The new offer sells out: a second pause, event and mail, for that offer.
  recordCreated(
    f.ctx(),
    f.fake.place([{ variant: "11", quantity: 4, plan: "701" }]).payload,
  );
  await feature.tick(f.ctx((now += 30000)));
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.removes(), 2);
  assert.equal(f.events.length, 2);
  assert.equal(f.mails.length, 2);
  assert.deepEqual(
    f.d.all("SELECT key FROM feature_mail ORDER BY key").map((row) => row.key),
    ["pause-11-700", "pause-11-701"],
  );

  // Published a third time with no room left: paused at once, on the first
  // pass, before any order.
  f.republish("702");
  await feature.tick(f.ctx((now += 30000)));
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.removes(), 3);
});

test("pauses recorded before the notice existed are not announced after an upgrade", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    INSERT INTO stores VALUES('${shop}');
    CREATE TABLE quantity_caps_pauses(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,plan TEXT NOT NULL,groupid TEXT NOT NULL,
      reason TEXT NOT NULL,state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id,plan));
    INSERT INTO quantity_caps_pauses VALUES('${shop}','11','700','g','cap','done',1,1,1);
  `);
  migrate(db);
  migrate(db); // safe to repeat
  assert.equal(
    db.prepare("SELECT notified FROM quantity_caps_pauses").get().notified,
    1,
  );
  db.prepare(
    "INSERT INTO quantity_caps_pauses(shop,id,plan,groupid,reason,state,created,updated) VALUES(?,'11','701','g','cap','done',2,2)",
  ).run(shop);
  migrate(db);
  assert.deepEqual(
    db
      .prepare("SELECT notified FROM quantity_caps_pauses ORDER BY plan")
      .all()
      .map((row) => row.notified),
    [1, 0],
  );
});

test("the server finds out whether the checkout rule is switched on in the store", async (t) => {
  const f = setup(t, { mail: false });
  const load = (declared) =>
    feature.load({
      ...f.ctx(),
      env: declared ? { QUANTITY_CAPS_CHECKOUT_RULE: "1" } : {},
      staff: {},
    });
  const seen = ({ checkout, checkoutReason, checkoutDetected }) => ({
    checkout,
    checkoutReason,
    checkoutDetected,
  });
  // Detection cannot establish coverage for the preorder surface.
  assert.equal(load(true).checkoutDeclared, true);
  assert.equal(load(true).preorderValidationSupported, false);
  assert.deepEqual(seen(load(true)), {
    checkout: "inactive",
    checkoutReason: "unsupported",
    checkoutDetected: "unknown",
  });
  // The app does not hold read_validations: Shopify refuses the query.
  // That is not a failure of the pass, and the state stays unknown.
  let now = Date.now();
  await feature.tick(f.ctx(now));
  assert.equal(load(true).checkoutDetected, "unknown");
  assert.equal(load(true).checkout, "inactive");
  assert.equal(load(false).checkout, "inactive");
  assert.equal(load(false).checkoutReason, "undeclared");

  // With the scope, and no validation for our Function on this store.
  f.fake.validations = [
    { handle: "someone-elses-rule", enabled: true, blockOnFailure: false },
  ];
  await detectCheckout(f.ctx((now += 600001)));
  assert.deepEqual(seen(load(true)), {
    checkout: "inactive",
    checkoutReason: "missing",
    checkoutDetected: "inactive",
  });
  // Added but not activated.
  f.fake.activate(false);
  await detectCheckout(f.ctx((now += 600001)));
  assert.equal(load(true).checkoutReason, "missing");
  // Activated.
  f.fake.activate(true, true);
  await detectCheckout(f.ctx((now += 600001)));
  assert.deepEqual(seen(load(true)), {
    checkout: "inactive",
    checkoutReason: "unsupported",
    checkoutDetected: "active",
  });
  assert.equal(
    f.d.one("SELECT checkout_block FROM quantity_caps_sweeps").checkout_block,
    1,
  );
  // Seen in the store, but the owner has not declared it verified.
  assert.equal(load(false).checkout, "inactive");
  assert.equal(load(false).checkoutReason, "undeclared");

  // Asked at most once per interval, and a failed read is unknown again.
  f.fake.log.length = 0;
  await detectCheckout(f.ctx((now += 1000)));
  assert.deepEqual(f.fake.log, []);
  f.fake.fault = (name) =>
    name === "QuantityCapsValidations" ? "refuse" : null;
  await detectCheckout(f.ctx((now += 600001)));
  assert.equal(load(true).checkoutDetected, "unknown");
  assert.equal(load(true).checkout, "inactive");
});

test("the worker itself sends the notice, with the registry's own mail sender", async (t) => {
  const f = setup(t);
  f.fill(5);
  await f.work();
  assert.equal(f.fake.offerFor("11"), undefined);
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.mails[0].to, [contact]);
  await f.work();
  assert.equal(f.mails.length, 1);
});
