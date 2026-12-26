import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "../_reporting/fixture.mjs";
import { signLink } from "../../feature-kit.js";
import { milli, paidLines } from "./index.js";

const day = 86400000;
function seeded(t, options) {
  const f = fixture(t, ["attribution"], options);
  f.item("101", "Blue mug");
  f.item("102", "Amber lamp");
  f.report = async (days = 30, token = "owner") =>
    (await f.admin("attributionReport", token, { days }).expect(200)).body;
  return f;
}
const order = (id, email, lines, rest = {}) => ({
  id,
  email,
  currency: "EUR",
  created_at: new Date().toISOString(),
  test: false,
  line_items: lines.map(([variant_id, quantity, price, total_discount]) => ({
    variant_id,
    quantity,
    price,
    total_discount: total_discount ?? "0.00",
  })),
  ...rest,
});

test("a paid order is credited to the restock alert sent to the same buyer for that variant", async (t) => {
  const f = seeded(t);
  const now = Date.now();
  f.alert("101", "ann@example.test", { sent: now - 2 * day });
  f.alert("102", "ann@example.test", { sent: now - 2 * day });
  f.alert("101", "bob@example.test", { sent: now - day });
  await f
    .hook(
      "orders/paid",
      order(5001, "Ann@Example.test", [
        [101, 2, "20.00", "5.00"],
        [102, 1, "49.99"],
        [999, 3, "10.00"],
      ]),
    )
    .expect(200);
  await f
    .hook("orders/paid", order(5002, "bob@example.test", [[101, 1, "20.00"]]))
    .expect(200);
  // Someone who never received an alert is not a recovered order.
  await f
    .hook("orders/paid", order(5003, "eve@example.test", [[101, 1, "20.00"]]))
    .expect(200);
  const report = await f.report();
  assert.deepEqual(report.totals, [
    { currency: "EUR", orders: 2, units: 4, amount: 104.99 },
  ]);
  assert.deepEqual(report.variants, [
    {
      id: "101",
      title: "Blue mug",
      currency: "EUR",
      orders: 2,
      units: 3,
      amount: 55,
    },
    {
      id: "102",
      title: "Amber lamp",
      currency: "EUR",
      orders: 1,
      units: 1,
      amount: 49.99,
    },
  ]);
  // Only keyed tags are stored: no address, no order number, no alert code.
  const rows = f.d.all("select * from attribution_matches");
  assert.equal(rows.length, 3);
  const dump = JSON.stringify(rows);
  for (const secret of ["example.test", "5001", "5002", "v2-"])
    assert.ok(!dump.includes(secret), secret);
  assert.equal(rows[0].recipient, f.digest("ann@example.test"));
  assert.ok(!f.lines.some((l) => /example\.test|5001/.test(l)));
});

test("a redelivered webhook and a second order do not count twice", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  const first = order(5001, "ann@example.test", [[101, 1, "20.00"]]);
  await f.hook("orders/paid", first, { event: "same" }).expect(200);
  await f.hook("orders/paid", first, { event: "same" }).expect(200);
  await f.hook("orders/paid", first).expect(200);
  // One alert is credited with one order: the first one paid.
  await f
    .hook("orders/paid", order(5002, "ann@example.test", [[101, 4, "20.00"]]))
    .expect(200);
  assert.deepEqual((await f.report()).totals, [
    { currency: "EUR", orders: 1, units: 1, amount: 20 },
  ]);
});

test("the window, the order of events, test orders and failed deliveries are respected", async (t) => {
  const f = seeded(t);
  const now = Date.now();
  // Default window: 7 days.
  f.alert("101", "late@example.test", { sent: now - 8 * day });
  // The order was placed before the alert went out.
  f.alert("101", "early@example.test", { sent: now - 1000 });
  // Still waiting: nothing was sent.
  f.alert("101", "waiting@example.test");
  // The alert bounced, so the buyer never saw it.
  const bounced = f.alert("101", "bounce@example.test", { sent: now - day });
  f.d.run(
    `insert into mail_jobs(shop,job,kind,alert_code,state,started,updated)
     values(?,?,'restock',?,'bounced',?,?)`,
    shop,
    "job-1",
    bounced,
    now,
    now,
  );
  f.alert("101", "tester@example.test", { sent: now - day });
  const line = [[101, 1, "20.00"]];
  await f.hook("orders/paid", order(1, "late@example.test", line)).expect(200);
  await f
    .hook(
      "orders/paid",
      order(2, "early@example.test", line, {
        created_at: new Date(now - 3600000).toISOString(),
      }),
    )
    .expect(200);
  await f
    .hook("orders/paid", order(3, "waiting@example.test", line))
    .expect(200);
  await f
    .hook("orders/paid", order(4, "bounce@example.test", line))
    .expect(200);
  await f
    .hook("orders/paid", order(5, "tester@example.test", line, { test: true }))
    .expect(200);
  // Payloads without an email, lines or an ID are ignored, not failed.
  await f.hook("orders/paid", { id: 6, line_items: [] }).expect(200);
  await f.hook("orders/paid", { line_items: line }).expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
  // The owner widens the window to 10 days: the late order now counts.
  await f
    .admin("attributionSave", "owner", { windowDays: 10 })
    .expect(200, { saved: true, windowDays: 10 });
  await f.hook("orders/paid", order(7, "late@example.test", line)).expect(200);
  const report = await f.report(7);
  assert.equal(report.windowDays, 10);
  assert.equal(report.totals[0].orders, 1);
});

test("a cancelled order is no longer recovered revenue", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  await f
    .hook("orders/paid", order(5001, "ann@example.test", [[101, 1, "20.00"]]))
    .expect(200);
  await f.hook("orders/cancelled", { id: 4999 }).expect(200);
  assert.equal((await f.report()).totals.length, 1);
  await f.hook("orders/cancelled", { id: 5001 }).expect(200);
  await f.hook("orders/cancelled", { id: 5001 }).expect(200);
  assert.deepEqual((await f.report()).totals, []);
});

test("webhooks must be signed, reports need order access, settings need the owner", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  await f
    .hook("orders/paid", order(5001, "ann@example.test", [[101, 1, "20.00"]]), {
      signed: false,
    })
    .expect(401);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
  await f.admin("attributionReport", null, {}).expect(401);
  await f.admin("attributionReport", "forged", {}).expect(401);
  const refused = await f.admin("attributionReport", "viewer", {}).expect(403);
  assert.deepEqual(refused.body, { error: "staff_access" });
  await f.admin("attributionReport", "staff", {}).expect(200);
  await f.admin("attributionReport", "owner", { days: 12 }).expect(400);
  await f.admin("attributionSave", "staff", { windowDays: 3 }).expect(403);
  await f.admin("attributionSave", "owner", { windowDays: 31 }).expect(400);
  await f
    .admin("attributionSave", "owner", { windowDays: 3, shop: "x" })
    .expect(400);
  // Staff without order access see the window but no revenue.
  const viewer = (await f.admin("load", "viewer").expect(200)).body.features
    .attribution;
  assert.deepEqual(viewer, { owner: false, canReport: false, windowDays: 7 });
  const owner = (await f.admin("load", "owner").expect(200)).body.features
    .attribution;
  assert.equal(owner.report.days, 30);
});

test("attribution is inert with its flag off, but erasure and retention still run", async (t) => {
  const f = seeded(t, { flags: { FEATURE_ATTRIBUTION: "0" } });
  // With the flag off nobody handles the topic.
  await f
    .hook("orders/paid", order(1, "ann@example.test", [[101, 1, "20.00"]]))
    .expect(400);
  await f.admin("attributionReport", "owner", {}).expect(400);
  assert.equal((await f.admin("load").expect(200)).body.features, undefined);

  // Rows written while the flag was on.
  const on = seeded(t);
  const now = Date.now();
  for (const email of [
    "ann@example.test",
    "bob@example.test",
    "cy@example.test",
  ]) {
    on.alert("101", email, { sent: now - day });
    on.alert("102", email, { sent: now - day });
  }
  await on
    .hook("orders/paid", order(5001, "ann@example.test", [[101, 1, "20.00"]]))
    .expect(200);
  await on
    .hook("orders/paid", order(5002, "bob@example.test", [[101, 1, "20.00"]]))
    .expect(200);
  await on
    .hook(
      "orders/paid",
      order(5003, "cy@example.test", [
        [101, 2, "20.00"],
        [102, 1, "50.00"],
      ]),
    )
    .expect(200);
  const rows = on.d.all("select * from attribution_matches");
  assert.equal(rows.length, 4);
  for (const row of rows)
    f.d.run(
      `insert into attribution_matches values(?,?,?,?,?,?,?,?,?,?,?)`,
      ...Object.values(row),
    );
  // Erasure by buyer (Ann) and by order (5002) on the flag-off app. The
  // tags are keyed, so derive them with the same key.
  f.d.run(
    "update attribution_matches set recipient=? where recipient=?",
    f.digest("ann@example.test"),
    on.digest("ann@example.test"),
  );
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "ANN@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 3);
  // Order erasure, exercised on the app that created the tag.
  await on
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 8 },
      orders_to_redact: [5002],
    })
    .expect(200);
  assert.deepEqual(
    (await on.report()).totals.map((r) => [r.orders, r.amount]),
    [[2, 110]],
  );

  // Retention on the flag-off app: after 90 days a match becomes an
  // anonymous total, and the row with the hash and the tags is deleted.
  f.d.run("update attribution_matches set ordered=?", now - 91 * day);
  await f.work();
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
  const totals = f.d.all(
    "select id,orders,units,amount from attribution_totals order by id",
  );
  assert.deepEqual(
    totals.map((r) => ({ ...r })),
    [
      { id: "*", orders: 2, units: 4, amount: 110000 },
      { id: "101", orders: 2, units: 3, amount: 60000 },
      { id: "102", orders: 1, units: 1, amount: 50000 },
    ],
  );
  assert.deepEqual(
    Object.keys(f.d.one("select * from attribution_totals")).sort(),
    ["amount", "currency", "day", "id", "orders", "shop", "units"],
  );
  // Totals older than two years are dropped.
  f.d.run("update attribution_totals set day=day-800");
  f.d.run("update stores set dirty=0");
  const second = seeded(t, { flags: { FEATURE_ATTRIBUTION: "0" } });
  second.d.run(
    "insert into attribution_totals values(?,?,?,?,?,?,?)",
    shop,
    Math.floor(now / day) - 800,
    "*",
    "EUR",
    1,
    1,
    1000,
  );
  await second.work();
  assert.equal(second.d.one("select count(*) n from attribution_totals").n, 0);
  // Uninstall cascades.
  await on.hook("app/uninstalled", {}).expect(200);
  assert.equal(on.d.one("select count(*) n from attribution_matches").n, 0);
});

test("folded totals stay in the report", async (t) => {
  const f = seeded(t);
  const now = Date.now();
  f.alert("101", "ann@example.test", { sent: now - day });
  await f
    .hook("orders/paid", order(5001, "ann@example.test", [[101, 2, "20.00"]]))
    .expect(200);
  f.d.run("update attribution_matches set ordered=?", now - 100 * day);
  await f.work();
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
  assert.deepEqual((await f.report(90)).totals, []);
  const year = await f.report(365);
  assert.deepEqual(year.totals, [
    { currency: "EUR", orders: 1, units: 2, amount: 40 },
  ]);
  assert.equal(year.variants[0].title, "Blue mug");
});

test("a discount code or automatic discount reduces the recovered revenue", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  f.alert("102", "ann@example.test", { sent: Date.now() - day });
  // What Shopify sends for an ordinary checkout with a code: total_discount
  // stays "0.00" and the reduction is in discount_allocations.
  await f
    .hook("orders/paid", {
      id: 5101,
      email: "ann@example.test",
      currency: "EUR",
      created_at: new Date().toISOString(),
      test: false,
      line_items: [
        {
          variant_id: 101,
          quantity: 2,
          price: "20.00",
          total_discount: "0.00",
          discount_allocations: [
            { amount: "4.00", discount_application_index: 0 },
            { amount: "1.50", discount_application_index: 1 },
          ],
        },
        {
          variant_id: 102,
          quantity: 1,
          price: "49.99",
          total_discount: "0.00",
          discount_allocations: [],
        },
      ],
    })
    .expect(200);
  const report = await f.report();
  assert.deepEqual(report.totals, [
    { currency: "EUR", orders: 1, units: 3, amount: 84.49 },
  ]);
});

test("line discounts: allocations first, total_discount as the fallback, never both", () => {
  const amount = (line) =>
    paidLines({
      line_items: [{ variant_id: 1, quantity: 2, price: "10.00", ...line }],
    }).get("1").amount;
  assert.equal(amount({}), 20000);
  assert.equal(
    amount({
      total_discount: "0.00",
      discount_allocations: [{ amount: "2.50" }, { amount: "0.25" }],
    }),
    17250,
  );
  // Absent or empty allocations: the explicitly set field still counts.
  assert.equal(amount({ total_discount: "3.00" }), 17000);
  assert.equal(
    amount({ total_discount: "3.00", discount_allocations: [] }),
    17000,
  );
  // Both describe the same reduction: it is subtracted once.
  assert.equal(
    amount({
      total_discount: "3.00",
      discount_allocations: [{ amount: "3.00" }],
    }),
    17000,
  );
  // Malformed input never raises the amount or goes below zero.
  assert.equal(amount({ discount_allocations: "x" }), 20000);
  assert.equal(
    amount({ discount_allocations: [null, { amount: "-1" }, { amount: "1" }] }),
    19000,
  );
  assert.equal(amount({ discount_allocations: [{ amount: "99.00" }] }), 0);
});

test("amounts are parsed exactly", () => {
  assert.equal(milli("19.99"), 19990);
  assert.equal(milli("1.005"), 1005);
  assert.equal(milli("7"), 7000);
  assert.equal(milli("-1"), null);
  assert.equal(milli("1e3"), null);
  const lines = paidLines({
    line_items: [
      { variant_id: 1, quantity: 3, price: "0.10", total_discount: "0.05" },
      { variant_id: "1", quantity: 1, price: "0.10" },
      { variant_id: null, quantity: 1, price: "5.00" },
      { variant_id: 2, quantity: 0, price: "5.00" },
    ],
  });
  assert.deepEqual([...lines], [["1", { units: 4, amount: 350 }]]);
});

test("attribution keeps no readable buyer or order identity, and an erased buyer leaves no trace", async (t) => {
  const f = seeded(t);
  // Put the order number in a legitimate timestamp on every run. A search
  // for "1042" in serialized timestamps or opaque tags used to fail at random.
  const before = Date.now();
  const sent = before - day;
  const placed = (Math.floor(before / 10000) - 1) * 10000 + 1042;
  const code = f.alert("101", "ann@example.test", { sent });
  await f
    .hook(
      "orders/paid",
      order(5001987, "ann@example.test", [[101, 1, "20.00"]], {
        created_at: new Date(placed).toISOString(),
        name: "#1042",
        order_number: 1042,
        contact_email: "ann@example.test",
        customer: {
          id: 777001,
          email: "ann@example.test",
          first_name: "Ann",
          last_name: "Buyer",
        },
        billing_address: { name: "Ann Buyer", address1: "1 Main St" },
      }),
    )
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 1);
  const tables = f.d
    .all(
      "select name from sqlite_master where type='table' and name like 'attribution_%'",
    )
    .map((row) => row.name);
  assert.deepEqual(tables.sort(), [
    "attribution_matches",
    "attribution_refunds",
    "attribution_settings",
    "attribution_totals",
  ]);
  const row = f.d.one("select * from attribution_matches");
  assert.ok(row.created >= before && row.created <= Date.now());
  // Check the entire stored row. A new plaintext column fails this test
  // even when no particular example of private data was anticipated.
  assert.deepEqual(
    { ...row },
    {
      shop,
      order_tag: signLink(f.env, "attribution", ["order", shop, "5001987"]),
      alert_tag: signLink(f.env, "attribution", ["alert", shop, code]),
      recipient: f.digest("ann@example.test"),
      id: "101",
      units: 1,
      amount: 20000,
      currency: "EUR",
      alert_sent: sent,
      ordered: placed,
      created: row.created,
    },
  );
  for (const name of tables.filter((n) => n !== "attribution_matches"))
    assert.deepEqual(f.d.all(`select * from ${name}`), []);
  // The report and the dashboard carry totals and item titles only.
  const shown = JSON.stringify([
    await f.report(),
    (await f.admin("load", "owner").expect(200)).body.features.attribution,
  ]);
  assert.doesNotMatch(
    shown,
    /ann@|example\.test|Ann|Buyer|Main St|(?<!\d)(5001987|1042|777001)(?!\d)|recipient|tag/,
  );
  assert.ok(!shown.includes(code));
  // The same buyer under another shop key would hash differently: the tag
  // is keyed, not a plain digest of the address.
  const { createHash } = await import("node:crypto");
  assert.notEqual(
    row.recipient,
    createHash("sha256").update("ann@example.test").digest("hex"),
  );
  assert.notEqual(
    row.order_tag,
    createHash("sha256").update("5001987").digest("hex"),
  );
  await f
    .hook("customers/redact", {
      customer: { id: 777001, email: "ann@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
  // An order erasure removes the match as well.
  f.alert("102", "bob@example.test", { sent: Date.now() - day });
  await f
    .hook("orders/paid", order(6001, "bob@example.test", [[102, 1, "9.00"]]))
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 1);
  await f
    .hook("customers/redact", {
      customer: { id: 5, email: "someone-else@example.test" },
      orders_to_redact: [6001],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_matches").n, 0);
});

test("a refund takes the returned units out of the recovered revenue, once", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  f.alert("102", "ann@example.test", { sent: Date.now() - day });
  await f
    .hook(
      "orders/paid",
      order(5001, "ann@example.test", [
        [101, 3, "20.00"],
        [102, 1, "50.00"],
      ]),
    )
    .expect(200);
  const refund = {
    id: 9001,
    order_id: 5001,
    refund_line_items: [
      // As Shopify sends it: a number, and an unrelated line without a variant.
      { quantity: 1, subtotal: 20, line_item: { variant_id: 101 } },
      { quantity: 1, subtotal: 5.5, line_item: { variant_id: null } },
    ],
  };
  await f.hook("refunds/create", refund, { signed: false }).expect(401);
  await f.hook("refunds/create", refund).expect(200);
  // A redelivery, and a refund for an order that was never matched.
  await f.hook("refunds/create", refund).expect(200);
  await f
    .hook("refunds/create", { ...refund, id: 9002, order_id: 4000 })
    .expect(200);
  let totals = (await f.report()).totals;
  assert.deepEqual(totals, [
    { currency: "EUR", orders: 1, units: 3, amount: 90 },
  ]);
  // The rest of the line, without a subtotal: taken by units.
  await f
    .hook("refunds/create", {
      id: 9003,
      order_id: 5001,
      refund_line_items: [{ quantity: 1, line_item: { variant_id: 101 } }],
    })
    .expect(200);
  totals = (await f.report()).totals;
  assert.deepEqual(totals, [
    { currency: "EUR", orders: 1, units: 2, amount: 70 },
  ]);
  // A full refund of a line removes its match.
  await f
    .hook("refunds/create", {
      id: 9004,
      order_id: 5001,
      refund_line_items: [
        { quantity: 5, subtotal: "20.00", line_item: { variant_id: 101 } },
        { quantity: 1, subtotal: "50.00", line_item: { variant_id: 102 } },
      ],
    })
    .expect(200);
  assert.deepEqual((await f.report()).totals, []);
  // The refund memory holds keyed tags only and expires with the flag off.
  assert.doesNotMatch(
    JSON.stringify(f.d.all("select * from attribution_refunds")),
    /9001|5001|example/,
  );
  f.d.run("update attribution_refunds set created=?", Date.now() - 91 * day);
  f.env.FEATURE_ATTRIBUTION = "0";
  await f.work();
  assert.equal(f.d.one("select count(*) n from attribution_refunds").n, 0);
});

test("cancelled orders cannot be revived by a paid webhook, in either order", async (t) => {
  const f = seeded(t);
  f.alert("101", "a@example.test", { sent: Date.now() - day });
  for (const id of [9901, 9902]) {
    const payload = order(id, "a@example.test", [[101, 1, "7.00"]]);
    if (id === 9902) {
      await f.hook("orders/paid", payload).expect(200);
      assert.equal((await f.report()).totals.length, 1);
    }
    await f.hook("orders/cancelled", { id }).expect(200);
    await f.hook("orders/paid", payload).expect(200);
    assert.deepEqual((await f.report()).totals, []);
  }
});

test("a partial refund before payment and full refund after payment both survive redelivery", async (t) => {
  const f = seeded(t);
  f.alert("101", "a@example.test", { sent: Date.now() - day });
  f.alert("102", "a@example.test", { sent: Date.now() - day });
  const payload = order(9901, "a@example.test", [
    [101, 2, "9.00"],
    [102, 1, "30.00"],
  ]);
  const refund = {
    id: 777701,
    order_id: 9901,
    refund_line_items: [
      { line_item: { variant_id: 101 }, quantity: 1, subtotal: "9.00" },
      { line_item: { variant_id: 102 }, quantity: 1, subtotal: "30.00" },
    ],
  };
  for (let i = 0; i < 2; i++)
    await f.hook("refunds/create", refund).expect(200);
  for (let i = 0; i < 2; i++) await f.hook("orders/paid", payload).expect(200);
  assert.deepEqual((await f.report()).totals, [
    { currency: "EUR", orders: 1, units: 1, amount: 9 },
  ]);
  await f.hook("refunds/create", { ...refund, id: 777702 }).expect(200);
  await f.hook("orders/paid", payload).expect(200);
  assert.deepEqual((await f.report()).totals, []);
  assert.equal(
    f.d.one(
      "select count(*) n from attribution_refunds where pending is not null",
    ).n,
    0,
  );
  await f
    .hook("customers/redact", {
      customer: { id: 5, email: "a@example.test" },
      orders_to_redact: [9901],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from attribution_refunds").n, 0);
});

test("unmatched refund details are sealed and removed after 30 days even with attribution off", async (t) => {
  const f = seeded(t);
  f.alert("101", "buyer@example.test", { sent: Date.now() - day });
  await f
    .hook("refunds/create", {
      id: 12345,
      order_id: 99812345,
      refund_line_items: [
        { line_item: { variant_id: 101 }, quantity: 1, subtotal: "9.00" },
      ],
    })
    .expect(200);
  const pending = () =>
    f.d.one("select pending from attribution_refunds").pending;
  assert.doesNotMatch(pending(), /amount|units|buyer@/);
  assert.deepEqual(f.v.open(shop, pending()), [
    { id: "101", units: 1, amount: 9000 },
  ]);
  f.d.run("update attribution_refunds set created=created-?", 31 * day);
  f.env.FEATURE_ATTRIBUTION = "0";
  await f.work();
  assert.equal(pending(), null);
});
