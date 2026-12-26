import test from "node:test";
import assert from "node:assert/strict";
import feature, { paidSoFar } from "./index.js";
import { charge, collectDue, maxAttempts, retryDelays } from "./collect.js";
import { languages, notice } from "./strings.js";
import { summary, timeline } from "./timeline.js";
import {
  context,
  day,
  iso,
  memory,
  noon,
  remoteOrders,
  seed,
  shop,
} from "./fixture.mjs";

const terms = (balance = { mode: "date", date: iso(10) }) =>
  JSON.stringify({
    deposit: { type: "percentage", value: 20 },
    balance,
    discount: null,
  });
function setup(balance) {
  const d = memory();
  const item = seed(d);
  d.run(
    `insert into deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
     values(?,'42','10','gid://shopify/SellingPlanGroup/54','active',?,?,1,1)`,
    shop,
    terms(balance),
    item().eta,
  );
  const remote = remoteOrders();
  const ctx = context(d, remote.g);
  // One moving clock for the worker and the fake gateway.
  const at = (offset) => {
    const now = ctx.now + offset;
    remote.state.clock = () => now;
    return { ...ctx, now };
  };
  const hook = (topic, payload, when = ctx) =>
    feature.webhooks[topic](when, payload, {});
  const order = (id = "1") =>
    d.one(
      "select * from deposits_orders where shop=? and order_id=?",
      shop,
      id,
    );
  const kinds = (id = "1") =>
    d
      .all("select kind from deposits_events where order_id=? order by n", id)
      .map(({ kind }) => kind);
  return { d, item, remote, ctx, at, hook, order, kinds };
}
const created = (id, financial_status = "partially_paid") => ({
  id,
  financial_status,
});

test("an order with a deposit is collected on its balance date, once", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  const due = noon(iso(10));
  remote.place(1, { dueAt: new Date(due).toISOString() });
  hook("orders/create", created(1));
  hook("orders/create", created(1)); // a redelivered webhook changes nothing
  assert.equal(order().state, "new");

  await collectDue(ctx, remote.g);
  assert.deepEqual(
    [order().state, order().owed, order().paid, order().due, order().agreed],
    ["scheduled", "80.00", "20.00", due, due],
  );
  assert.equal(summary(order()).next.code, "charge_on_date");
  assert.deepEqual(kinds(), ["deposit", "scheduled"]);

  // Nothing is charged before the date.
  await collectDue(at(9 * day), remote.g);
  assert.equal(remote.state.charges.length, 0);

  await collectDue(at(11 * day), remote.g);
  assert.equal(remote.state.charges.length, 1);
  const [sent] = remote.state.charges;
  assert.equal(sent.id, "gid://shopify/Order/1");
  assert.equal(sent.mandateId, "gid://shopify/PaymentMandate/7");
  assert.equal(sent.paymentScheduleId, "gid://shopify/PaymentSchedule/9");
  assert.match(sent.idempotencyKey, /^prestockit-[\w-]{43}$/);
  // The outcome is not trusted from the mutation. It is read back.
  assert.equal(order().state, "charging");
  assert.equal(summary(order()).next.code, "confirming");

  await collectDue(at(11 * day + 30000), remote.g); // too early to look
  assert.equal(order().state, "charging");
  await collectDue(at(11 * day + 2 * 60000), remote.g);
  assert.deepEqual(
    [order().state, order().owed, order().paid],
    ["paid", "0.00", "100.00"],
  );
  assert.ok(order().closed);
  assert.deepEqual(kinds(), ["deposit", "scheduled", "attempt", "paid"]);

  // Later passes never charge a settled order again.
  for (const offset of [12, 20, 400])
    await collectDue(at(offset * day), remote.g);
  assert.equal(remote.state.charges.length, 1);
  assert.equal(ctx.mail.sent.length, 0);
  const view = timeline(
    order(),
    ctx.d.all("select at,kind,detail from deposits_events order by n"),
  );
  assert.equal(view.next.code, "none");
  assert.deepEqual(view.entries.at(-1).by, "collected");
});

test("orders without a deposit plan or with nothing owed are not kept", async () => {
  const { d, remote, ctx, hook, order } = setup();
  remote.place(1, { plan: "99" });
  remote.place(2, { received: "100.00" });
  remote.place(3, { cancelledAt: "2026-01-01T00:00:00Z" });
  for (const id of [1, 2, 3]) hook("orders/create", created(id));
  hook("orders/create", created(4, "paid"));
  hook("orders/create", created("not-a-number"));
  assert.equal(d.all("select * from deposits_orders").length, 3);
  await collectDue(ctx, remote.g);
  assert.equal(d.all("select * from deposits_orders").length, 0);
  assert.equal(order(), undefined);
  // A shop with no deposit plan records no order at all.
  d.run("delete from deposits_plans");
  hook("orders/create", created(1));
  assert.equal(d.all("select * from deposits_orders").length, 0);
});

test("a failed payment is retried on a schedule and the buyer is told each time", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  remote.state.outcome = "decline";

  let clock = 11 * day;
  const pass = async (offset) => {
    clock = offset;
    await collectDue(at(clock), remote.g);
    await collectDue(at(clock + 2 * 60000), remote.g);
  };
  await pass(clock);
  assert.equal(order().state, "failed");
  assert.equal(order().reason, "card_declined");
  assert.equal(order().attempts, 1);
  assert.equal(order().next - order().updated, retryDelays[0]);
  assert.equal(summary(order()).next.code, "retry_on_date");
  assert.equal(ctx.mail.sent.length, 1);
  const first = ctx.mail.sent[0].message;
  assert.equal(first.to, "buyer@example.test");
  assert.match(first.subject, /solde de votre précommande/);
  assert.match(first.text, /#1001/);
  assert.match(first.text, /80,00/);
  assert.match(first.text, /https:\/\/example\.test\/orders\/status/);
  assert.match(first.key, /^notice\.[\w-]{43}$/);
  assert.deepEqual(ctx.audits, [[shop, "deposit_balance_notice", "worker"]]);

  // No new attempt before the retry date.
  await pass(clock + retryDelays[0] - 3600000);
  assert.equal(remote.state.charges.length, 1);

  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    await pass(order().next + 1000 - ctx.now);
    assert.equal(order().attempts, attempt);
  }
  assert.equal(remote.state.charges.length, maxAttempts);
  // Each attempt has its own idempotency key.
  assert.equal(
    new Set(remote.state.charges.map((c) => c.idempotencyKey)).size,
    maxAttempts,
  );
  assert.deepEqual(
    [order().state, order().reason],
    ["action", "retries_exhausted"],
  );
  assert.equal(summary(order()).next.code, "contact_buyer");
  assert.equal(summary(order()).next.by, "merchant");
  assert.equal(ctx.mail.sent.length, maxAttempts);
  assert.match(ctx.mail.sent.at(-1).message.subject, /^Action requise/);
  assert.equal(
    new Set(ctx.mail.sent.map((m) => m.message.key)).size,
    maxAttempts,
  );

  // The worker stops for good. Only a person can try again.
  await pass(clock + 100 * day);
  assert.equal(remote.state.charges.length, maxAttempts);
  assert.equal(kinds().filter((kind) => kind === "failed").length, maxAttempts);
  assert.equal(
    kinds().filter((kind) => kind === "notified").length,
    maxAttempts,
  );

  // The buyer then pays from the order page: the timeline closes.
  remote.orders.get("1").received = "100.00";
  hook("orders/paid", { id: 1 });
  await collectDue(at(clock + 101 * day), remote.g);
  assert.equal(order().state, "paid");
  assert.equal(
    JSON.parse(
      ctx.d.one("select detail from deposits_events where kind='paid'").detail,
    ).by,
    "other",
  );
});

test("an attempt with an unknown outcome is never sent again by the worker", async () => {
  // The charge went through and the response was lost.
  {
    const { remote, ctx, at, hook, order } = setup();
    remote.place(1);
    hook("orders/create", created(1));
    await collectDue(ctx, remote.g);
    remote.state.outcome = "lose";
    await collectDue(at(11 * day), remote.g);
    assert.equal(order().state, "charging");
    await collectDue(at(11 * day + 2 * 60000), remote.g);
    assert.equal(order().state, "paid");
    assert.equal(remote.state.charges.length, 1);
  }
  // The request vanished and Shopify stays unreachable for charges: nothing
  // shows in Shopify, so nobody knows. The same request is repeated once,
  // under the same key, and then never again by the worker.
  {
    const { remote, ctx, at, hook, order, kinds } = setup();
    remote.place(1);
    hook("orders/create", created(1));
    await collectDue(ctx, remote.g);
    remote.state.outcome = "drop";
    await collectDue(at(11 * day), remote.g);
    for (const minutes of [2, 30, 120, 300])
      await collectDue(at(11 * day + minutes * 60000), remote.g);
    assert.equal(order().state, "charging");
    assert.equal(remote.state.charges.length, 2);
    assert.equal(
      remote.state.charges[0].idempotencyKey,
      remote.state.charges[1].idempotencyKey,
    );
    await collectDue(at(11 * day + 7 * 3600000), remote.g);
    assert.deepEqual(
      [order().state, order().reason],
      ["action", "unconfirmed"],
    );
    assert.equal(summary(order()).next.code, "check_shopify");
    for (const days of [12, 30]) await collectDue(at(days * day), remote.g);
    assert.equal(remote.state.charges.length, 2);
    assert.equal(remote.state.payments, 0);
    assert.equal(ctx.mail.sent.length, 0);
    assert.deepEqual(kinds().slice(-3), ["attempt", "resent", "unconfirmed"]);
    // The mandate ID was kept only while the attempt was open.
    assert.equal(order().mandate, null);

    // A person may decide to collect. That is the same attempt again, under
    // the same key: if Shopify did get the first request, nothing new is
    // charged.
    remote.state.outcome = "success";
    assert.equal(await charge(at(31 * day), remote.g, "1", true), "sent");
    assert.equal(remote.state.charges.length, 3);
    assert.equal(
      new Set(remote.state.charges.map((c) => c.idempotencyKey)).size,
      1,
    );
    assert.equal(order().attempts, 1);
    assert.equal(remote.state.payments, 1);
    // While that attempt is open, a second click does nothing.
    assert.equal(
      await charge(at(31 * day), remote.g, "1", true),
      "not_collectable",
    );
    assert.equal(remote.state.charges.length, 3);
    await collectDue(at(31 * day + 2 * 60000), remote.g);
    assert.equal(order().state, "paid");
  }
  // Shopify refused the request outright: a definite failure, retried later.
  {
    const { remote, ctx, at, hook, order } = setup();
    remote.place(1);
    hook("orders/create", created(1));
    await collectDue(ctx, remote.g);
    remote.state.outcome = "reject";
    await collectDue(at(11 * day), remote.g);
    assert.deepEqual([order().state, order().reason], ["failed", "rejected"]);
    assert.equal(ctx.mail.sent.length, 1);
  }
});

test("a cancelled or externally settled order is never charged", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1);
  remote.place(2);
  remote.place(3);
  for (const id of [1, 2, 3]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);

  // Cancelled, and the webhook arrived.
  remote.orders.get("1").cancelledAt = "2026-01-01T00:00:00Z";
  hook("orders/cancelled", { id: 1 });
  await collectDue(at(day), remote.g);
  assert.equal(order("1").state, "cancelled");
  assert.deepEqual(kinds("1").at(-1), "cancelled");

  // Cancelled, and the webhook was lost: the read before the charge sees it.
  remote.orders.get("2").cancelledAt = "2026-01-01T00:00:00Z";
  // Paid elsewhere, no webhook either.
  remote.orders.get("3").received = "100.00";
  await collectDue(at(11 * day), remote.g);
  assert.equal(order("2").state, "cancelled");
  assert.equal(order("3").state, "paid");
  assert.equal(remote.state.charges.length, 0);
  assert.equal(
    await charge(at(12 * day), remote.g, "2", true),
    "not_collectable",
  );
  assert.equal(remote.state.charges.length, 0);
});

test("a balance due at fulfillment follows the shipment", async () => {
  const { d, remote, ctx, at, hook, order, item } = setup({
    mode: "fulfillment",
  });
  const ships = noon(item().eta);
  remote.place(1);
  remote.place(2);
  for (const id of [1, 2]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);
  assert.deepEqual([order().mode, order().due], ["fulfillment", ships]);
  assert.equal(summary(order()).next.code, "charge_at_shipping");

  // The webhook says shipped, Shopify does not show it yet: nothing is
  // charged before the agreed date on the word of a webhook alone.
  hook("orders/fulfilled", { id: 1 });
  await collectDue(at(day - 2 * 3600000), remote.g);
  assert.equal(order("1").state, "scheduled");
  assert.equal(remote.state.charges.length, 0);
  // Shipped early: the balance is due now.
  remote.orders.get("1").fulfillment = "FULFILLED";
  await collectDue(at(day), remote.g);
  assert.equal(order("1").state, "charging");
  assert.equal(order("2").state, "scheduled");
  assert.equal(remote.state.charges.length, 1);

  // The ship date was postponed: an unshipped order waits for the new date.
  const later = iso(90);
  d.run("update items set eta=? where shop=?", later, shop);
  await collectDue(at(ships - ctx.now + day), remote.g);
  assert.deepEqual(
    [order("2").state, order("2").due],
    ["scheduled", noon(later)],
  );
  assert.equal(remote.state.charges.length, 1);
  await collectDue(at(noon(later) - ctx.now + day), remote.g);
  assert.equal(order("2").state, "charging");
});

test("no saved payment method and a missing scope are explained, not retried blindly", async () => {
  const { remote, ctx, at, hook, order } = setup();
  remote.place(1, { mandate: null, locale: "es" });
  remote.place(2, { email: null });
  for (const id of [1, 2]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);

  remote.state.scopeDenied = true;
  await collectDue(at(11 * day), remote.g);
  for (const id of ["1", "2"]) {
    assert.deepEqual(
      [order(id).state, order(id).blocked],
      ["scheduled", "missing_scope"],
    );
    assert.equal(summary(order(id)).next.code, "grant_scope");
  }
  assert.equal(remote.state.charges.length, 0);
  // It looks again an hour later, not every pass.
  await collectDue(at(11 * day + 60000), remote.g);
  assert.equal(order("1").next, ctx.now + 11 * day + 3600000);

  remote.state.scopeDenied = false;
  remote.state.outcome = "decline";
  await collectDue(at(11 * day + 2 * 3600000), remote.g);
  assert.deepEqual(
    [order("1").state, order("1").reason],
    ["action", "no_payment_method"],
  );
  assert.equal(summary(order("1")).next.code, "send_invoice");
  assert.equal(ctx.mail.sent.length, 1);
  assert.match(ctx.mail.sent[0].message.subject, /^Acción necesaria: paga/);
  assert.equal(order("2").state, "charging");

  // A buyer without an email address is skipped and that is recorded.
  await collectDue(at(11 * day + 2 * 3600000 + 2 * 60000), remote.g);
  assert.equal(order("2").state, "failed");
  assert.equal(ctx.mail.sent.length, 1);
  assert.ok(
    ctx.d.one(
      "select 1 from deposits_events where order_id='2' and kind='notice_skipped'",
    ),
  );
});

test("a buyer notice is resent with the same key until the mail service decides", async () => {
  const { remote, ctx, at, hook, order } = setup();
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  remote.state.outcome = "decline";
  ctx.mail.status = "uncertain";
  await collectDue(at(11 * day), remote.g);
  await collectDue(at(11 * day + 2 * 60000), remote.g);
  assert.equal(ctx.mail.sent.length, 1);
  assert.equal(order().notice, "failed");
  await collectDue(at(11 * day + 5 * 60000), remote.g); // backing off
  assert.equal(ctx.mail.sent.length, 1);
  ctx.mail.status = "accepted";
  await collectDue(at(11 * day + 15 * 60000), remote.g);
  assert.equal(ctx.mail.sent.length, 2);
  assert.deepEqual(ctx.mail.sent[0].message, ctx.mail.sent[1].message);
  assert.equal(order().notice, null);
  await collectDue(at(11 * day + 30 * 60000), remote.g);
  assert.equal(ctx.mail.sent.length, 2);
});

test("one failing order does not stop the others and the pass is bounded", async (t) => {
  const { d, remote, ctx, hook, order } = setup();
  const lines = [];
  t.mock.method(console, "error", (...args) => lines.push(args.join(" ")));
  for (let id = 1; id <= 14; id++) {
    remote.place(id);
    hook("orders/create", created(id));
  }
  const g = async (query, variables) => {
    if (variables.id.endsWith("/3")) throw Error("buyer@example.test #1001");
    return remote.g(query, variables);
  };
  assert.equal(await collectDue(ctx, g), 10);
  assert.equal(await collectDue({ ...ctx, now: ctx.now + 1 }, g), 5);
  assert.equal(order("3").state, "new");
  assert.equal(
    d.one("select count(*) n from deposits_orders where state='scheduled'").n,
    13,
  );
  // Fixed text and a count: nothing from the error reaches the log.
  assert.deepEqual(
    [...new Set(lines)],
    ["Deposit balance pass skipped orders 1"],
  );
});

test("paidSoFar reports what a cancellation can refund", async () => {
  const { remote, ctx, hook, order } = setup();
  remote.place(1, { refunded: "5.00" });
  remote.place(2, { received: "100.00", plan: null });
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  assert.deepEqual(await paidSoFar(ctx, shop, "1"), {
    orderId: "1",
    currency: "EUR",
    total: "100.00",
    paid: "20.00",
    refunded: "5.00",
    net: "15.00",
    owed: "80.00",
    presentment: {
      currency: "EUR",
      total: "100.00",
      paid: "20.00",
      refunded: "5.00",
      net: "15.00",
      owed: "80.00",
    },
    cancelled: false,
    deposit: true,
    state: "scheduled",
    pending: false,
  });
  // The worker looks at the order again after the cancellation team did.
  assert.equal(order().dirty, 1);
  // Any order can be asked about, from a context without a reader.
  const { g, ...other } = ctx;
  const full = await paidSoFar({ ...other, shop: undefined }, shop, 2);
  assert.deepEqual(
    [full.net, full.owed, full.deposit, full.state],
    ["100.00", "0.00", false, null],
  );
  assert.equal(await paidSoFar(ctx, shop, "404"), null);
  await assert.rejects(paidSoFar(ctx, shop, "1; drop"), /Invalid order/);
  // A failed read is an error, never "nothing paid".
  await assert.rejects(
    paidSoFar(
      { ...ctx, g: async () => Promise.reject(Error("offline")) },
      shop,
      "1",
    ),
    /offline/,
  );
  assert.equal(typeof g, "function");
});

test("erasure and retention remove order records, flag on or off", async () => {
  const { d, remote, ctx, hook, order, kinds } = setup();
  for (const id of [1, 2, 3, 4, 5]) {
    remote.place(id);
    hook("orders/create", created(id));
  }
  remote.place(6);
  hook("orders/create", created(6));
  await collectDue({ ...ctx, now: ctx.now - 1 }, async (query, variables) => {
    if (variables.id.endsWith("/6")) throw Error("unreadable");
    return remote.g(query, variables);
  });
  assert.equal(kinds("1").length, 2);

  // orders_to_redact: the order and its timeline go, nothing else.
  feature.erase.order(ctx, 1);
  feature.erase.order(ctx, 1);
  assert.equal(order("1"), undefined);
  assert.equal(kinds("1").length, 0);
  assert.equal(kinds("2").length, 2);

  const age = (id, fields) =>
    d.run(
      `update deposits_orders set ${Object.keys(fields)
        .map((name) => name + "=?")
        .join(",")} where order_id=?`,
      ...Object.values(fields),
      id,
    );
  age("2", { state: "paid", closed: ctx.now - 91 * day });
  age("3", { state: "cancelled", closed: ctx.now - 89 * day });
  // Open and untouched for long, but its balance date has not passed.
  age("4", { updated: ctx.now - 500 * day, due: ctx.now + 30 * day });
  age("5", { updated: ctx.now - 500 * day, due: ctx.now - 450 * day });
  age("6", { created: ctx.now - 8 * day });
  assert.equal(feature.expire(ctx), false);
  assert.deepEqual(
    d
      .all("select order_id from deposits_orders order by order_id")
      .map((o) => o.order_id),
    ["3", "4"],
  );
  assert.equal(kinds("2").length, 0);
  // Removing the shop removes everything through the foreign keys.
  d.run("delete from stores where shop=?", shop);
  for (const table of ["deposits_plans", "deposits_orders", "deposits_events"])
    assert.equal(d.all("select * from " + table).length, 0);
});

test("buyer notices exist in every language and carry no surprises", () => {
  assert.deepEqual(languages, ["en", "fr", "es"]);
  const base = {
    name: "#1001",
    amount: "80.00",
    currency: "EUR",
    retryAt: Date.UTC(2099, 0, 5),
    url: "https://example.test/o",
  };
  const seen = new Set();
  for (const locale of ["en-GB", "fr", "es-MX", "de"])
    for (const kind of ["failed", "final", "method"]) {
      const { subject, text } = notice(kind, { ...base, locale });
      assert.ok(subject.length > 10 && !/undefined|null/.test(subject + text));
      assert.match(text, /#1001/);
      assert.match(text, /https:\/\/example\.test\/o/);
      if (kind === "failed") assert.match(text, /2099/);
      // Cancelling is never routed through a reply or the store.
      assert.doesNotMatch(
        text,
        /want to cancel|pour annuler|quieres cancelar|cancel/i,
      );
      const linked = notice(kind, {
        ...base,
        locale,
        manage: "https://example.test/m/1",
      }).text;
      assert.match(
        linked,
        /(use this link|utilisez ce lien|usa este enlace)\s?:\nhttps:\/\/example\.test\/m\/1\n/,
      );
      assert.throws(() =>
        notice(kind, { ...base, locale, manage: "http://example.test/m" }),
      );
      seen.add(locale.slice(0, 2) + subject);
    }
  // German falls back to English: three languages, three kinds.
  assert.equal(seen.size, 12);
  assert.equal(
    notice("failed", { ...base, locale: "de" }).subject,
    notice("failed", { ...base, locale: "en" }).subject,
  );
});

test("a person cannot collect before the date the buyer agreed to", async () => {
  const { remote, ctx, at, hook, order } = setup();
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  const due = noon(iso(10));
  assert.equal(order().agreed, due);

  // Ten days early: refused, nothing sent, nothing recorded as an attempt.
  assert.equal(await charge(at(day), remote.g, "1", true), "not_due");
  assert.equal(remote.state.charges.length, 0);
  assert.deepEqual([order().state, order().attempts], ["scheduled", 0]);
  assert.equal(summary(order(), ctx.now + day).collectable, false);
  // The worker has the same guard, even if a row's clock were wrong.
  ctx.d.run("update deposits_orders set next=0");
  await collectDue(at(2 * day), remote.g);
  assert.equal(remote.state.charges.length, 0);
  assert.equal(order().next, due);

  // From the agreed date on, a person may collect.
  assert.equal(summary(order(), due + 1).collectable, true);
  assert.equal(
    await charge(at(due - ctx.now + 1), remote.g, "1", true),
    "sent",
  );
  assert.equal(remote.state.charges.length, 1);

  // A later balance date chosen by the merchant does not move the right to
  // collect: the buyer agreed to the earlier one.
  remote.place(2);
  hook("orders/create", created(2));
  await collectDue(ctx, remote.g);
  ctx.d.run(
    "update deposits_orders set due=?,next=? where order_id='2'",
    due + 30 * day,
    due + 30 * day,
  );
  assert.equal(summary(order("2"), due + day).collectable, true);
});

test("a balance sold at fulfillment can be collected early only once shipped", async () => {
  const { remote, ctx, at, hook, order } = setup({ mode: "fulfillment" });
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  assert.equal(await charge(at(day), remote.g, "1", true), "not_due");
  assert.equal(summary(order(), ctx.now + day).collectable, false);
  hook("orders/fulfilled", { id: 1 });
  assert.equal(summary(order(), ctx.now + day).collectable, true);
  // Shopify has to show the shipment too.
  assert.equal(await charge(at(day), remote.g, "1", true), "not_due");
  remote.orders.get("1").fulfillment = "FULFILLED";
  assert.equal(await charge(at(day), remote.g, "1", true), "sent");
  assert.equal(remote.state.charges.length, 1);
});

test("an earlier failure is never counted against a newer attempt", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  // The gateway takes ninety seconds to decline the first attempt.
  remote.state.outcome = "silent";
  const start = 11 * day;
  await collectDue(at(start), remote.g);
  at(start + 90000);
  remote.pay(remote.orders.get("1"), {
    status: "FAILURE",
    errorCode: "CARD_DECLINED",
  });
  await collectDue(at(start + 2 * 60000), remote.g);
  assert.deepEqual([order().state, order().attempts], ["failed", 1]);
  assert.equal(ctx.mail.sent.length, 1);

  // "Collect now" thirty seconds after the failure. The gateway accepts
  // the request and shows nothing yet.
  const second = start + 2 * 60000 + 30000;
  assert.equal(await charge(at(second), remote.g, "1", true), "sent");
  assert.equal(remote.state.charges.length, 2);
  // Later passes see only the first attempt's failed payment. It is not
  // the result of the second attempt.
  for (const minutes of [2, 5, 30])
    await collectDue(at(second + minutes * 60000), remote.g);
  assert.deepEqual([order().state, order().attempts], ["charging", 2]);
  assert.equal(ctx.mail.sent.length, 1);
  assert.equal(kinds().filter((kind) => kind === "failed").length, 1);
  // So nobody can send a third charge while the second is unresolved.
  assert.equal(summary(order(), ctx.now + second).collectable, false);
  assert.equal(
    await charge(at(second + 31 * 60000), remote.g, "1", true),
    "not_collectable",
  );
  assert.equal(remote.state.charges.length, 2);

  // The second attempt's own payment decides it.
  remote.pay(remote.orders.get("1"), {
    status: "FAILURE",
    errorCode: "INSUFFICIENT_FUNDS",
  });
  await collectDue(at(second + 40 * 60000), remote.g);
  assert.deepEqual(
    [order().state, order().reason, order().attempts],
    ["failed", "insufficient_funds", 2],
  );
  assert.equal(ctx.mail.sent.length, 2);
});

test("nothing is charged while a payment on the order is still pending", async () => {
  const { remote, ctx, at, hook, order } = setup();
  remote.place(1);
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  const pending = remote.pay(remote.orders.get("1"), { status: "PENDING" });
  assert.equal(
    await charge(at(11 * day), remote.g, "1", true),
    "payment_pending",
  );
  await collectDue(at(11 * day), remote.g);
  assert.equal(remote.state.charges.length, 0);
  assert.equal(order().state, "scheduled");
  // Once it is decided, collection goes on.
  pending.status = "FAILURE";
  await collectDue(at(11 * day + 11 * 60000), remote.g);
  assert.equal(remote.state.charges.length, 1);
});

test("an order placed while the plan's first terms are being confirmed is kept", async () => {
  const { d, remote, ctx, at, hook, order } = setup();
  // The Shopify write landed and its answer was lost: only "wanted" is set.
  d.run(
    "update deposits_plans set state='intended',wanted=terms,terms=NULL where shop=?",
    shop,
  );
  remote.place(1);
  remote.place(2);
  for (const id of [1, 2]) hook("orders/create", created(id));
  assert.equal(order("1").state, "new");
  await collectDue(ctx, remote.g);
  await collectDue(at(30000), remote.g);
  assert.equal(order("1").state, "new");
  assert.equal(order("1").next, ctx.now + 60000);
  // A mismatch without confirmed terms is not settled either.
  d.run("update deposits_plans set state='mismatch' where shop=?", shop);
  await collectDue(at(2 * 60000), remote.g);
  assert.equal(order("1").state, "new");

  // The plan settles: the order is scheduled like any other.
  d.run(
    "update deposits_plans set state='active',terms=wanted,wanted=NULL where shop=?",
    shop,
  );
  await collectDue(at(4 * 60000), remote.g);
  assert.deepEqual(
    [order("1").state, order("1").owed, order("2").state],
    ["scheduled", "80.00", "scheduled"],
  );
  await collectDue(at(11 * day), remote.g);
  assert.equal(remote.state.charges.length, 2);

  // Had the write never landed, the plan row goes and so does the order.
  remote.place(3);
  d.run(
    "update deposits_plans set state='intended',wanted=terms,terms=NULL where shop=?",
    shop,
  );
  hook("orders/create", created(3));
  d.run("delete from deposits_plans where shop=?", shop);
  await collectDue(at(12 * day), remote.g);
  assert.equal(order("3"), undefined);
});

test("a discount-only plan has no balance: its unpaid orders are left alone", async () => {
  const { d, remote, ctx, at, hook, order } = setup();
  d.run(
    "update deposits_plans set terms=? where shop=?",
    JSON.stringify({
      deposit: { type: "full" },
      balance: null,
      discount: { type: "percentage", value: 10 },
    }),
    shop,
  );
  // Bank transfer or cash on delivery, and a manual-capture store.
  remote.place(1, { total: "90.00", received: "0.00", schedule: false });
  remote.place(2, { total: "90.00", received: "0.00", schedule: false });
  remote.place(3, { total: "90.00", received: "0.00", mandate: null });
  hook("orders/create", created(1, "pending"));
  hook("orders/create", created(2, "authorized"));
  hook("orders/create", created(3, "pending"));
  assert.equal(d.all("select * from deposits_orders").length, 3);
  await collectDue(ctx, remote.g);
  await collectDue(at(400 * day), remote.g);
  assert.equal(d.all("select * from deposits_orders").length, 0);
  assert.equal(order(), undefined);
  assert.equal(remote.state.charges.length, 0);
  assert.equal(ctx.mail.sent.length, 0);
  assert.equal(remote.state.buyerReads, 0);
});

test("a deposit order without a payment schedule is shown and never charged", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1, { schedule: false });
  remote.place(2);
  for (const id of [1, 2]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);
  assert.deepEqual(
    [order("1").state, order("1").reason, order("1").owed],
    ["action", "no_schedule", "80.00"],
  );
  assert.deepEqual(kinds("1"), ["deposit", "no_schedule"]);
  const view = summary(order("1"), ctx.now + 20 * day);
  assert.deepEqual(
    [view.next.code, view.next.by, view.collectable],
    ["collect_in_shopify", "merchant", false],
  );
  // The schedule disappears from an order that had one: same answer.
  remote.orders.get("2").schedule = false;
  await collectDue(at(11 * day), remote.g);
  assert.deepEqual(
    [order("2").state, order("2").reason],
    ["action", "no_schedule"],
  );
  for (const id of ["1", "2"])
    assert.equal(await charge(at(12 * day), remote.g, id, true), "no_schedule");
  assert.equal(remote.state.charges.length, 0);
  // The buyer is not written to about it.
  assert.equal(ctx.mail.sent.length, 0);
  // Every charge the app sends names the open payment schedule.
  remote.orders.get("2").schedule = true;
  assert.equal(await charge(at(12 * day), remote.g, "2", true), "sent");
  assert.equal(
    remote.state.charges[0].paymentScheduleId,
    "gid://shopify/PaymentSchedule/9",
  );
});

test("an order Shopify will not let the app read is kept and reported", async () => {
  const { d, remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1);
  remote.place(2);
  for (const id of [1, 2]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);
  assert.equal(kinds("1").length, 2);
  // Past the 60-day window without read_all_orders: order(id:) is null.
  let hidden = true;
  let reads = 0;
  const g = async (query, variables) => {
    if (hidden && variables.id.endsWith("/1")) {
      reads++;
      return { order: null };
    }
    return remote.g(query, variables);
  };
  await collectDue(at(11 * day), g);
  assert.deepEqual(
    [order("1").state, order("1").blocked, order("1").owed],
    ["scheduled", "order_unreadable", "80.00"],
  );
  assert.deepEqual(kinds("1"), ["deposit", "scheduled", "unreadable"]);
  const view = summary(order("1"), ctx.now + 11 * day);
  assert.deepEqual(
    [view.next.code, view.next.by, view.collectable],
    ["check_access", "owner", false],
  );
  assert.equal(order("2").state, "charging");
  assert.equal(remote.state.charges.length, 1);
  // It is read again once an hour, not on every pass.
  for (const minutes of [1, 2, 30])
    await collectDue(at(11 * day + minutes * 60000), g);
  assert.equal(reads, 1);
  await collectDue(at(11 * day + 61 * 60000), g);
  assert.equal(reads, 2);
  assert.deepEqual(kinds("1"), ["deposit", "scheduled", "unreadable"]);
  // A manual collection and the cancellation team get a clear answer.
  assert.equal(
    await charge(at(11 * day + 62 * 60000), g, "1", true),
    "unreadable",
  );
  await assert.rejects(paidSoFar({ ...ctx, g }, shop, "1"), /Order unreadable/);
  // An order this feature never tracked is still simply unknown.
  assert.equal(await paidSoFar({ ...ctx, g }, shop, "404"), null);
  assert.equal(d.all("select * from deposits_orders").length, 2);

  // Access is granted: the order is collected as planned.
  hidden = false;
  await collectDue(at(11 * day + 3 * 3600000), g);
  assert.deepEqual([order("1").state, order("1").blocked], ["charging", null]);
  assert.equal(remote.state.charges.length, 2);

  // The same during a charge: the attempt stays open, nothing is deleted.
  hidden = true;
  await collectDue(at(11 * day + 3 * 3600000 + 2 * 60000), g);
  assert.deepEqual(
    [order("1").state, order("1").blocked],
    ["charging", "order_unreadable"],
  );
  hidden = false;
  await collectDue(at(11 * day + 5 * 3600000), g);
  assert.equal(order("1").state, "paid");

  // A new order that cannot be read yet is looked at again, not dropped.
  hook("orders/create", created(7));
  await collectDue(at(12 * day), g);
  assert.equal(order("7").state, "new");
  remote.place(7, { dueAt: new Date(ctx.now + 30 * day).toISOString() });
  await collectDue(at(12 * day + 11 * 60000), g);
  assert.equal(order("7").state, "scheduled");
});

test("a charge that lands on a cancelled order is flagged for refund", async () => {
  const { remote, ctx, at, hook, order, kinds } = setup();
  remote.place(1);
  remote.place(2);
  for (const id of [1, 2]) hook("orders/create", created(id));
  await collectDue(ctx, remote.g);
  remote.state.outcome = "silent";
  const start = 11 * day;
  await collectDue(at(start), remote.g);
  assert.equal(order("1").state, "charging");
  assert.equal(remote.state.charges.length, 2);

  // Both orders are cancelled and their deposits refunded mid-attempt.
  for (const id of ["1", "2"]) {
    const remoteOrder = remote.orders.get(id);
    remoteOrder.cancelledAt = "2026-01-01T00:00:00Z";
    remoteOrder.refunded = "20.00";
    hook("orders/cancelled", { id });
  }
  // The cancellation team is told that the figure is not final.
  const during = await paidSoFar(at(start + 60000), shop, "1");
  assert.deepEqual(
    [during.net, during.cancelled, during.state, during.pending],
    ["0.00", true, "charging", true],
  );
  await collectDue(at(start + 2 * 60000), remote.g);
  // Not closed: the charge can still arrive.
  assert.deepEqual([order("1").state, order("1").closed], ["charging", null]);
  assert.deepEqual(kinds("1").at(-1), "cancelled");

  // The gateway job completes on order 1 only.
  const landed = remote.orders.get("1");
  landed.received = "100.00";
  remote.pay(landed, { status: "SUCCESS" });
  await collectDue(at(start + 10 * 60000), remote.g);
  assert.deepEqual(
    [order("1").state, order("1").reason, order("1").paid, order("1").closed],
    ["action", "refund_due", "100.00", null],
  );
  const view = summary(order("1"), ctx.now + start + 10 * 60000);
  assert.deepEqual(
    [view.next.code, view.next.by, view.collectable],
    ["refund_buyer", "merchant", false],
  );
  assert.deepEqual(kinds("1").slice(-2), ["cancelled", "refund_due"]);
  assert.equal(
    JSON.parse(
      ctx.d.one("select detail from deposits_events where kind='refund_due'")
        .detail,
    ).amount,
    "80.00",
  );
  const after = await paidSoFar(at(start + 11 * 60000), shop, "1");
  assert.deepEqual([after.net, after.pending], ["80.00", false]);
  // It cannot be charged again, and the buyer gets no payment email.
  assert.equal(
    await charge(at(start + 12 * 60000), remote.g, "1", true),
    "not_collectable",
  );
  assert.equal(ctx.mail.sent.length, 0);
  // It stays open until the money is refunded, then closes by itself.
  await collectDue(at(start + 7 * 3600000), remote.g);
  assert.equal(order("1").state, "action");
  landed.refunded = "100.00";
  await collectDue(at(start + 14 * 3600000), remote.g);
  assert.deepEqual([order("1").state, order("1").reason], ["cancelled", null]);
  assert.ok(order("1").closed);
  assert.deepEqual(kinds("1").at(-1), "refunded");

  // Order 2's charge never arrives: closed once the window has passed.
  assert.equal(order("2").state, "cancelled");
  assert.ok(order("2").closed);
  assert.equal(kinds("2").filter((kind) => kind === "cancelled").length, 1);
  assert.equal(remote.state.charges.length, 2);
});

test("paidSoFar reports the amounts to refund in the buyer's currency", async () => {
  const { remote, ctx, hook } = setup();
  // Shop currency EUR, paid in USD.
  remote.place(1, { refunded: "5.00", rate: 1.1, buyerCurrency: "USD" });
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  const answer = await paidSoFar(ctx, shop, "1");
  assert.deepEqual(
    [answer.currency, answer.paid, answer.net, answer.owed],
    ["EUR", "20.00", "15.00", "80.00"],
  );
  assert.deepEqual(answer.presentment, {
    currency: "USD",
    total: "110.00",
    paid: "22.00",
    refunded: "5.50",
    net: "16.50",
    owed: "88.00",
  });
});

test("with FEATURE_I18N a buyer notice is written in the order's language, in any of the app's languages", async () => {
  const { remote, ctx, at, hook } = setup();
  ctx.env.FEATURE_I18N = "1";
  remote.place(1, { locale: "de-DE" });
  hook("orders/create", created(1));
  await collectDue(ctx, remote.g);
  remote.state.outcome = "decline";
  ctx.mail.status = "uncertain";
  await collectDue(at(11 * day), remote.g);
  await collectDue(at(11 * day + 2 * 60000), remote.g);
  assert.equal(ctx.mail.sent.length, 1);
  const first = ctx.mail.sent[0].message;
  assert.equal(
    first.subject,
    "Wir konnten den Restbetrag deiner Vorbestellung nicht einziehen",
  );
  assert.match(
    first.text,
    /^Hallo,\n\nes geht um deine Vorbestellung, Bestellung #1001\./,
  );
  assert.match(first.text, /Restbetrag: 80,00/);
  assert.match(first.text, /https:\/\/example\.test\/orders\/status/);
  // The retry carries the identical message under the same key.
  ctx.mail.status = "accepted";
  await collectDue(at(11 * day + 15 * 60000), remote.g);
  assert.equal(ctx.mail.sent.length, 2);
  assert.deepEqual(ctx.mail.sent[0].message, ctx.mail.sent[1].message);
});
