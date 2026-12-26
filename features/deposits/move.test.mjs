// A changed balance date on orders that were already placed: the due date
// on the Shopify order, the buyer email, the seven-day rule, a pending
// cancellation, and what the panel reports.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import feature from "./index.js";
import { applyTerms, changeBalance, reconcilePlans } from "./apply.js";
import { collectDue } from "./collect.js";
import { moveDue, moveOrders, noticeDays, progress, step } from "./move.js";
import { dateNotice } from "./strings.js";
import { changeTerms, planTerms } from "./plan.js";
import { cancellation } from "../order-mail/manage.js";
import {
  context,
  day,
  iso,
  memory,
  noon,
  remoteOrders,
  remotePlan,
  seed,
  shop,
} from "./fixture.mjs";

const first = iso(30);
// One published preorder with a 20% deposit and a balance on `first`, and
// fake Shopify orders that each owe 80 of 100.
async function setup(t, { env = {} } = {}) {
  t.mock.method(console, "error", () => {});
  const d = memory();
  const item = seed(d);
  const plans = remotePlan({ eta: item().eta });
  const orders = remoteOrders();
  const g = (query, variables) =>
    [planTerms, changeTerms].includes(query)
      ? plans.g(query, variables)
      : orders.g(query, variables);
  const ctx = context(d, g, { env: { DEPOSITS_STOREFRONT: "1", ...env } });
  assert.deepEqual(
    await applyTerms(ctx, g, {
      id: "10",
      plan: "42",
      terms: {
        deposit: { type: "percentage", value: 20 },
        balance: { mode: "date", date: first },
        discount: null,
      },
    }),
    { ok: true },
  );
  const at = (offset) => ({ ...ctx, now: ctx.now + offset });
  const order = (id = "1") =>
    d.one(
      "select * from deposits_orders where shop=? and order_id=?",
      shop,
      String(id),
    );
  return {
    d,
    g,
    ctx,
    at,
    plans,
    orders,
    order,
    async place(...ids) {
      for (const id of ids) {
        orders.place(id, { dueAt: new Date(noon(first)).toISOString() });
        feature.webhooks["orders/create"](
          ctx,
          { id, financial_status: "partially_paid" },
          {},
        );
      }
      await collectDue(ctx, g);
      for (const id of ids) assert.equal(order(id).state, "scheduled");
    },
    change: (date, when = ctx, moveOpen = true) =>
      changeBalance(when, g, {
        id: "10",
        plan: "42",
        balance: { mode: "date", date },
        orders: moveOpen,
      }),
    kinds: (id = "1") =>
      d
        .all(
          "select kind from deposits_events where order_id=? order by n",
          String(id),
        )
        .map(({ kind }) => kind)
        .filter((kind) => kind.startsWith("due_") || kind === "moved"),
    shopifyDue: (id = "1") => Date.parse(orders.orders.get(String(id)).dueAt),
  };
}
// A buyer cancellation that has not been settled (features/cancellation).
function pendingCancellation(d, id) {
  d.run(
    "create table if not exists cancellation_requests(shop text,order_id text,state text)",
  );
  d.run("insert into cancellation_requests values(?,?,'pending')", shop, id);
}

test("a later date reaches the Shopify order, then the buyer, once", async (t) => {
  const h = await setup(t);
  await h.place(1);
  const later = iso(45);
  assert.deepEqual(await h.change(later), { ok: true });
  // The app's own charge is postponed at once. Shopify and the buyer follow.
  assert.equal(h.order().due, noon(later));
  assert.equal(h.order().next, noon(later));
  assert.equal(h.order().agreed, noon(first));
  assert.equal(h.order().move_state, "queued");
  assert.equal(h.orders.state.dueWrites.length, 0);
  assert.equal(h.ctx.mail.sent.length, 0);

  // First pass: intent, one write, confirmed by reading the order back.
  await moveOrders(h.ctx, h.g);
  assert.deepEqual(h.orders.state.dueWrites, [
    {
      input: {
        paymentTermsId: "gid://shopify/PaymentTerms/1",
        paymentTermsAttributes: {
          paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/7",
          paymentSchedules: [{ dueAt: later + "T12:00:00.000Z" }],
        },
      },
    },
  ]);
  assert.equal(h.shopifyDue(), noon(later));
  assert.equal(h.order().move_state, "confirmed");
  // Shopify shows the later date now: nothing is charged before it, and
  // the replaced payment schedule is the one on record.
  assert.equal(h.order().agreed, noon(later));
  assert.equal(h.order().schedule, "gid://shopify/PaymentSchedule/10");
  assert.equal(h.ctx.mail.sent.length, 0);

  // Second pass: the buyer is told, in their language (the order is fr-FR).
  await moveOrders(h.ctx, h.g);
  assert.equal(h.ctx.mail.sent.length, 1);
  const [{ target, message }] = h.ctx.mail.sent;
  assert.equal(target, shop);
  assert.equal(message.to, "buyer@example.test");
  assert.match(message.key, /^due\./);
  assert.equal(
    message.subject,
    "La date du solde de votre précommande a changé",
  );
  const long = (date) =>
    new Intl.DateTimeFormat("fr", {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(noon(date));
  assert.ok(message.text.includes(long(later)));
  assert.ok(message.text.includes(long(first)));
  assert.ok(message.text.includes("#1001"));
  assert.ok(message.text.includes("https://example.test/orders/status"));
  // No cancellation feature, no word about cancelling.
  assert.ok(!message.text.includes("annuler"));
  assert.deepEqual(h.ctx.audits.at(-1), [
    shop,
    "deposit_balance_date_notice",
    "worker",
  ]);
  assert.equal(h.order().move_state, "done");
  assert.equal(h.order().move_told, "sent");
  assert.deepEqual(h.kinds(), ["moved", "due_write", "due_moved", "due_told"]);

  // Nothing is repeated on later passes.
  await moveOrders(h.at(day), h.g);
  await moveOrders(h.at(2 * day), h.g);
  assert.equal(h.orders.state.dueWrites.length, 1);
  assert.equal(h.ctx.mail.sent.length, 1);
  assert.deepEqual(progress(h.ctx)["42"], {
    total: 1,
    waiting: 0,
    moved: 1,
    told: 1,
    failed: 0,
    skipped: 0,
    reasons: {},
  });
  // Nothing about the buyer was stored.
  const stored = JSON.stringify([
    h.d.all("select * from deposits_orders"),
    h.d.all("select * from deposits_events"),
  ]);
  assert.ok(!stored.includes("buyer@example.test"));
  assert.ok(!stored.includes("#1001"));

  // The balance is then collected on the new date, not the old one.
  await collectDue(h.at(31 * day), h.g);
  assert.equal(h.orders.state.charges.length, 0);
  h.orders.state.clock = () => h.ctx.now + 46 * day;
  await collectDue(h.at(46 * day), h.g);
  assert.equal(h.orders.state.charges.length, 1);
  assert.equal(
    h.orders.state.charges[0].paymentScheduleId,
    "gid://shopify/PaymentSchedule/10",
  );
});

test("the email carries the buyer's cancellation link when cancellation is on", async (t) => {
  const load = cancellation.load;
  t.after(() => (cancellation.load = load));
  cancellation.load = async () => ({
    flag: "FEATURE_CANCELLATION",
    manageLink: async (_ctx, _shop, id) => "https://test.invalid/m/" + id,
  });
  const on = await setup(t, { env: { FEATURE_CANCELLATION: "1" } });
  await on.place(1);
  await on.change(iso(45));
  await moveOrders(on.ctx, on.g);
  await moveOrders(on.ctx, on.g);
  assert.ok(
    on.ctx.mail.sent[0].message.text.includes("https://test.invalid/m/1"),
  );
  assert.ok(on.ctx.mail.sent[0].message.text.includes("annuler"));

  const off = await setup(t);
  await off.place(1);
  await off.change(iso(45));
  await moveOrders(off.ctx, off.g);
  await moveOrders(off.ctx, off.g);
  assert.ok(!off.ctx.mail.sent[0].message.text.includes("test.invalid/m/"));
});

test("an earlier date is charged only after Shopify shows it and the buyer was told", async (t) => {
  const h = await setup(t);
  await h.place(1, 2);
  const earlier = iso(12);
  assert.deepEqual(await h.change(earlier), { ok: true });
  // Nothing moves in the app yet.
  for (const id of [1, 2]) {
    assert.equal(h.order(id).due, noon(first));
    assert.equal(h.order(id).agreed, noon(first));
  }
  await moveOrders(h.ctx, h.g);
  assert.equal(h.orders.state.dueWrites.length, 2);
  assert.equal(h.shopifyDue(1), noon(earlier));
  // Shopify shows the earlier date, the buyers do not know yet.
  assert.equal(h.order(1).agreed, noon(first));
  assert.equal(h.order(1).next, noon(first));

  // Buyer 2 cannot be reached: that order keeps its date.
  h.orders.orders.get("2").email = null;
  await moveOrders(h.ctx, h.g);
  assert.equal(h.ctx.mail.sent.length, 1);
  assert.equal(h.order(1).move_state, "done");
  assert.equal(h.order(1).agreed, noon(earlier));
  assert.equal(h.order(1).due, noon(earlier));
  assert.equal(h.order(1).next, noon(earlier));
  assert.equal(h.order(2).move_state, "failed");
  assert.equal(h.order(2).move_reason, "buyer_not_told");
  assert.equal(h.order(2).agreed, noon(first));
  assert.equal(h.order(2).due, noon(first));
  assert.deepEqual(h.kinds(1), ["due_write", "due_moved", "due_told", "moved"]);
  assert.deepEqual(h.kinds(2), ["due_write", "due_moved", "due_failed"]);
  assert.deepEqual(progress(h.ctx)["42"], {
    total: 2,
    waiting: 0,
    moved: 1,
    told: 1,
    failed: 1,
    skipped: 0,
    reasons: { buyer_not_told: 1 },
  });

  // On the earlier date only the buyer who was told is charged.
  h.orders.state.clock = () => h.ctx.now + 13 * day;
  await collectDue(h.at(13 * day), h.g);
  assert.deepEqual(
    h.orders.state.charges.map((charge) => charge.id),
    ["gid://shopify/Order/1"],
  );
});

test("an earlier date with a mail provider that refuses leaves the order on its date", async (t) => {
  const h = await setup(t);
  await h.place(1);
  await h.change(iso(12));
  await moveOrders(h.ctx, h.g);
  // Undecided: asked again later with the same key, and nothing moves.
  h.ctx.mail.status = "uncertain";
  await moveOrders(h.ctx, h.g);
  assert.equal(h.order().move_state, "confirmed");
  assert.equal(h.order().agreed, noon(first));
  await moveOrders(h.at(60000), h.g);
  assert.equal(h.ctx.mail.sent.length, 1);
  h.ctx.mail.status = "failed";
  await moveOrders(h.at(11 * 60000), h.g);
  assert.equal(h.ctx.mail.sent.length, 2);
  assert.equal(h.ctx.mail.sent[0].message.key, h.ctx.mail.sent[1].message.key);
  assert.equal(h.order().move_state, "failed");
  assert.equal(h.order().move_reason, "buyer_not_told");
  assert.equal(h.order().due, noon(first));
  assert.equal(h.order().agreed, noon(first));
});

test("an earlier date with less than seven days' notice is refused", async (t) => {
  assert.equal(noticeDays, 7);
  const h = await setup(t);
  await h.place(1);
  const before = h.plans.state.mutations.length;
  assert.deepEqual(await h.change(iso(5)), {
    ok: false,
    reason: "short_notice",
  });
  assert.equal(h.plans.state.mutations.length, before);
  assert.equal(h.order().move_state, null);
  assert.equal(h.order().due, noon(first));
  // Exactly seven days from noon today is still too early in the day for
  // an order agreed later; eight days is enough.
  assert.deepEqual(await h.change(iso(8)), { ok: true });
  assert.equal(h.order().move_state, "queued");

  // For new orders only, any future date is the merchant's to choose.
  const other = await setup(t);
  await other.place(1);
  assert.deepEqual(await other.change(iso(5), other.ctx, false), { ok: true });
  assert.equal(other.order().move_state, null);
  assert.equal(other.order().due, noon(first));
  await moveOrders(other.ctx, other.g);
  assert.equal(other.orders.state.dueWrites.length, 0);
  assert.equal(other.ctx.mail.sent.length, 0);
});

test("notice that runs out before the buyer is told keeps the order on its date", async (t) => {
  const h = await setup(t);
  await h.place(1, 2);
  await h.change(iso(9));
  // The worker gets to order 1 only when less than seven days are left.
  await moveOrders(h.at(3 * day), h.g);
  assert.equal(h.orders.state.dueWrites.length, 0);
  assert.equal(h.ctx.mail.sent.length, 0);
  for (const id of [1, 2]) {
    assert.equal(h.order(id).move_state, "skipped");
    assert.equal(h.order(id).move_reason, "short_notice");
    assert.equal(h.order(id).due, noon(first));
  }
  assert.deepEqual(h.kinds(1), ["due_skipped"]);
  assert.equal(progress(h.ctx)["42"].skipped, 2);
});

test("an order with a pending cancellation is never moved or brought forward", async (t) => {
  const h = await setup(t);
  await h.place(1);
  await h.change(iso(12));
  pendingCancellation(h.d, "1");
  await moveOrders(h.ctx, h.g);
  await moveOrders(h.at(11 * 60000), h.g);
  assert.equal(h.orders.state.dueWrites.length, 0);
  assert.equal(h.ctx.mail.sent.length, 0);
  assert.equal(h.order().move_state, "queued");
  assert.equal(h.order().due, noon(first));

  // The cancellation arrives between the write and the email.
  h.d.run("delete from cancellation_requests");
  await moveOrders(h.at(22 * 60000), h.g);
  assert.equal(h.order().move_state, "confirmed");
  pendingCancellation(h.d, "1");
  await moveOrders(h.at(23 * 60000), h.g);
  assert.equal(h.ctx.mail.sent.length, 0);
  assert.equal(h.order().due, noon(first));
  assert.equal(h.order().agreed, noon(first));

  // And at the very last moment, while the email is being sent.
  h.d.run("delete from cancellation_requests");
  const send = h.ctx.mail.send;
  h.ctx.mail.send = async (...args) => {
    pendingCancellation(h.d, "1");
    return send(...args);
  };
  await moveOrders(h.at(40 * 60000), h.g);
  assert.equal(h.ctx.mail.sent.length, 1);
  assert.equal(h.order().move_state, "skipped");
  assert.equal(h.order().due, noon(first));
  assert.equal(h.order().agreed, noon(first));
  assert.equal(h.order().next, noon(first));

  // Once the order is cancelled, a queued move ends without a write.
  const other = await setup(t);
  await other.place(1);
  await other.change(iso(45));
  feature.events["preorder.cancelled"](other.ctx, {
    orderId: "1",
    whole: true,
  });
  await moveOrders(other.ctx, other.g);
  assert.equal(other.order().move_state, "skipped");
  assert.equal(other.order().move_reason, "not_open");
  assert.equal(other.orders.state.dueWrites.length, 0);
  assert.equal(other.ctx.mail.sent.length, 0);
});

test("a write without an answer is never repeated by the worker", async (t) => {
  // The request was applied and its answer lost: the read confirms it.
  const lost = await setup(t);
  await lost.place(1);
  await lost.change(iso(45));
  lost.orders.state.due = "lose";
  await moveOrders(lost.ctx, lost.g);
  assert.equal(lost.order().move_state, "writing");
  await moveOrders(lost.at(61000), lost.g);
  assert.equal(lost.order().move_state, "confirmed");
  assert.equal(lost.orders.state.dueWrites.length, 1);

  // The request never arrived: read, read, then a failure a person retries.
  const h = await setup(t);
  await h.place(1);
  await h.change(iso(45));
  h.orders.state.due = "drop";
  await moveOrders(h.ctx, h.g);
  assert.equal(h.order().move_state, "writing");
  assert.ok(h.order().move_sent);
  for (const minutes of [1, 2, 3, 4])
    await moveOrders(h.at(minutes * 61000), h.g);
  assert.equal(h.orders.state.dueWrites.length, 1);
  assert.equal(h.order().move_state, "writing");
  await moveOrders(h.at(7 * 60000), h.g);
  assert.equal(h.order().move_state, "failed");
  assert.equal(h.order().move_reason, "unconfirmed");
  await moveOrders(h.at(day), h.g);
  assert.equal(h.orders.state.dueWrites.length, 1);
  assert.equal(h.ctx.mail.sent.length, 0);
  assert.deepEqual(progress(h.ctx)["42"].reasons, { unconfirmed: 1 });

  // The retry is a person's decision and starts with a fresh read.
  h.orders.state.due = "success";
  const retry = (when) =>
    feature.actions.depositsMoveRetry.handler({
      ...when,
      body: { action: "depositsMoveRetry", plan: "42" },
    });
  assert.deepEqual(retry(h.at(day)), { ok: true, queued: 1 });
  assert.deepEqual(retry(h.at(day)), { ok: false, queued: 0 });
  await moveOrders(h.at(day), h.g);
  assert.equal(h.orders.state.dueWrites.length, 2);
  assert.equal(h.order().move_state, "confirmed");
  assert.throws(() =>
    feature.actions.depositsMoveRetry.handler({
      ...h.ctx,
      body: { action: "depositsMoveRetry", plan: "42", order: "1" },
    }),
  );

  // Had the dropped write landed after all, the retry writes nothing.
  const late = await setup(t);
  await late.place(1);
  await late.change(iso(45));
  late.orders.state.due = "drop";
  await moveOrders(late.ctx, late.g);
  await moveOrders(late.at(7 * 60000), late.g);
  assert.equal(late.order().move_state, "failed");
  late.orders.orders.get("1").dueAt = iso(45) + "T12:00:00Z";
  feature.actions.depositsMoveRetry.handler({
    ...late.ctx,
    body: { action: "depositsMoveRetry", plan: "42" },
  });
  await moveOrders(late.at(8 * 60000), late.g);
  assert.equal(late.orders.state.dueWrites.length, 1);
  assert.equal(late.order().move_state, "confirmed");
});

test("refusals and missing access end as failures the panel can name", async (t) => {
  for (const [prepare, reason, writes] of [
    [(h) => (h.orders.state.due = "reject"), "rejected", 1],
    [(h) => (h.orders.state.due = "denied"), "missing_scope", 1],
    [(h) => (h.orders.state.termsDenied = true), "missing_scope", 0],
    [(h) => (h.orders.state.templates = []), "no_template", 0],
    [
      (h) => (h.orders.orders.get("1").termsType = "FULFILLMENT"),
      "no_schedule",
      0,
    ],
    [(h) => (h.orders.orders.get("1").schedule = false), "no_schedule", 0],
    [(h) => h.orders.orders.delete("1"), "unreadable", 0],
  ]) {
    const h = await setup(t);
    await h.place(1);
    await h.change(iso(45));
    prepare(h);
    await moveOrders(h.ctx, h.g);
    assert.equal(h.order().move_state, "failed", reason);
    assert.equal(h.order().move_reason, reason);
    assert.equal(h.orders.state.dueWrites.length, writes, reason);
    await moveOrders(h.at(day), h.g);
    assert.equal(h.orders.state.dueWrites.length, writes, reason);
    assert.equal(h.ctx.mail.sent.length, 0);
    // The app's own date stays postponed: never earlier than Shopify shows.
    assert.equal(h.order().due, noon(iso(45)));
  }
  // An order paid meanwhile is left alone.
  const h = await setup(t);
  await h.place(1);
  await h.change(iso(45));
  h.orders.orders.get("1").received = "100.00";
  await moveOrders(h.ctx, h.g);
  assert.equal(h.order().move_state, "skipped");
  assert.equal(h.order().dirty, 1);
  assert.equal(h.orders.state.dueWrites.length, 0);
});

test("the work is bounded per pass and resumes on the next one", async (t) => {
  const h = await setup(t);
  const ids = [1, 2, 3, 4, 5, 6, 7];
  await h.place(...ids);
  await h.change(iso(45));
  await moveOrders(h.ctx, h.g);
  assert.equal(h.orders.state.dueWrites.length, 5);
  // A new process: everything it needs is on the rows.
  for (let pass = 0; pass < 3; pass++) await feature.tick({ ...h.ctx, g: h.g });
  assert.equal(h.orders.state.dueWrites.length, 7);
  assert.equal(h.ctx.mail.sent.length, 7);
  assert.equal(
    new Set(h.ctx.mail.sent.map(({ message }) => message.key)).size,
    7,
  );
  assert.equal(progress(h.ctx)["42"].told, 7);
  // One order that cannot be read does not hold up the others.
  const other = await setup(t);
  await other.place(1, 2);
  await other.change(iso(45));
  const g = (query, variables) => {
    if (variables?.id === "gid://shopify/Order/1") throw Error("Timeout");
    return other.g(query, variables);
  };
  await moveOrders(other.ctx, g);
  assert.equal(other.order(1).move_state, "queued");
  assert.equal(other.order(2).move_state, "confirmed");
});

test("a second change supersedes the first, and a change back is silent", async (t) => {
  const h = await setup(t);
  await h.place(1);
  await h.change(iso(45));
  await moveOrders(h.ctx, h.g);
  await moveOrders(h.ctx, h.g);
  assert.equal(h.ctx.mail.sent.length, 1);
  await h.change(iso(50), h.at(1000));
  assert.equal(h.order().move_state, "queued");
  await moveOrders(h.at(2000), h.g);
  await moveOrders(h.at(3000), h.g);
  assert.equal(h.shopifyDue(), noon(iso(50)));
  assert.equal(h.ctx.mail.sent.length, 2);
  assert.notEqual(
    h.ctx.mail.sent[0].message.key,
    h.ctx.mail.sent[1].message.key,
  );

  // Changed and changed back before the worker ran: nothing to say.
  const other = await setup(t);
  await other.place(1);
  await other.change(iso(45));
  await other.change(first, other.at(1000));
  await moveOrders(other.at(2000), other.g);
  assert.equal(other.orders.state.dueWrites.length, 0);
  assert.equal(other.ctx.mail.sent.length, 0);
  assert.equal(other.order().move_state, "done");
  assert.equal(other.order().due, noon(first));

  // An order with lines of several deposit plans keeps Shopify's one date.
  const mixed = await setup(t);
  await mixed.place(1);
  mixed.d.run(`update deposits_orders set plans='["42","43"]'`);
  await mixed.change(iso(45));
  assert.equal(mixed.order().move_state, null);
  assert.equal(await step(mixed.ctx, mixed.g, "1"), "none");
});

test("the plan change itself is confirmed before any order is touched", async (t) => {
  const h = await setup(t);
  await h.place(1);
  h.plans.state.lose = true;
  // Shopify applied the plan change and the answer was lost. No order is
  // touched until reconciliation has confirmed the plan by reading, and
  // then each order is queued exactly once.
  await assert.rejects(h.change(iso(45)));
  assert.equal(h.order().move_state, null);
  assert.equal(h.order().due, noon(first));
  await reconcilePlans(h.at(1000), h.g);
  await reconcilePlans(h.at(2000), h.g);
  assert.equal(h.order().move_state, "queued");
  assert.equal(h.order().move_target, noon(iso(45)));
  assert.equal(h.order().due, noon(iso(45)));
  // A change Shopify never received is released, and the orders keep
  // heading for the confirmed date.
  h.plans.state.lose = false;
  h.plans.state.drop = true;
  await assert.rejects(h.change(iso(50), h.at(3000)));
  await reconcilePlans(h.at(10 * 60000), h.g);
  assert.equal(h.order().move_target, noon(iso(45)));
  assert.equal(h.order().due, noon(iso(45)));
});

test("the buyer email is written in English, French and Spanish", () => {
  const base = {
    name: "#1001",
    date: Date.UTC(2031, 2, 5, 12),
    previous: Date.UTC(2031, 1, 20, 12),
    amount: "80.00",
    currency: "EUR",
    url: "https://example.test/orders/status",
  };
  const seen = new Set();
  for (const [locale, date, previous, word] of [
    ["en-GB", "March 5, 2031", "February 20, 2031", "cancel"],
    ["fr", "5 mars 2031", "20 février 2031", "annuler"],
    ["es-MX", "5 de marzo de 2031", "20 de febrero de 2031", "cancelar"],
  ]) {
    const plain = dateNotice({ ...base, locale });
    assert.ok(plain.text.includes(date), locale);
    assert.ok(plain.text.includes(previous), locale);
    assert.ok(plain.text.includes(base.url));
    assert.ok(plain.text.includes("#1001"));
    assert.ok(!plain.text.includes(word), locale);
    const linked = dateNotice({
      ...base,
      locale,
      manage: "https://example.test/m/1",
    });
    assert.ok(linked.text.includes("https://example.test/m/1"));
    assert.ok(linked.text.includes(word), locale);
    seen.add(plain.subject);
  }
  assert.equal(seen.size, 3);
  // An unknown language reads in English, and the same day is not repeated.
  const fallback = dateNotice({ ...base, locale: "de", previous: base.date });
  assert.equal(fallback.subject, dateNotice({ ...base, locale: "en" }).subject);
  assert.ok(!fallback.text.includes("before this change"));
  assert.throws(() =>
    dateNotice({ ...base, locale: "en", manage: "http://example.test/m" }),
  );
});

test("the load view reports progress to staff who may read orders", async (t) => {
  const h = await setup(t);
  await h.place(1, 2);
  await h.change(iso(45));
  h.orders.orders.get("2").termsType = "NET";
  await moveOrders(h.ctx, h.g);
  await moveOrders(h.ctx, h.g);
  const load = (staff) => feature.load({ ...h.ctx, staff });
  const full = load({ canEdit: true, canReport: true });
  assert.equal(full.noticeDays, 7);
  assert.deepEqual(full.plans[0].moves, {
    total: 2,
    waiting: 0,
    moved: 1,
    told: 1,
    failed: 1,
    skipped: 0,
    reasons: { no_schedule: 1 },
  });
  const editor = load({ canEdit: true, canReport: false });
  assert.equal(editor.plans[0].moves, undefined);
  assert.equal(editor.noticeDays, 7);
});

test("the panel states the rule and shows orders moved, buyers told and failures", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const dom = new JSDOM(
    '<html lang="en"><body><div id="cards"></div>' + html + "</body></html>",
    { runScripts: "dangerously" },
  );
  const w = dom.window;
  const parent = w.document.getElementById("cards");
  const plan = {
    id: "10",
    plan: "42",
    title: "Blue lamp",
    live: true,
    state: "active",
    terms: {
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "date", date: "2099-01-05" },
      discount: null,
    },
    wanted: null,
    shipDay: "2099-02-01",
    balanceDay: "2099-01-05",
    currency: "EUR",
    estimate: null,
    moves: {
      total: 6,
      waiting: 1,
      moved: 3,
      told: 2,
      failed: 2,
      skipped: 1,
      reasons: { rejected: 1, buyer_not_told: 1, short_notice: 1 },
    },
  };
  const requests = [];
  const answers = [
    { ok: false, reason: "short_notice" },
    { ok: true, queued: 2 },
  ];
  const request = async (body) => {
    requests.push(body);
    return answers.shift();
  };
  let reloads = 0;
  const draw = (view) => {
    parent.replaceChildren();
    w.psFeatures.deposits(
      parent,
      view,
      { shop },
      request,
      async () => reloads++,
    );
  };
  const view = {
    canEdit: true,
    storefront: true,
    noticeDays: 7,
    plans: [plan],
    eligible: [],
    orders: [],
    counts: {},
  };
  draw(view);
  const row = parent.querySelector('[data-plan="42"]');
  const rule = row.querySelector("[data-move-rule]").textContent;
  assert.match(rule, /at least 7 days/);
  assert.match(rule, /pending cancellation/);
  const moves = row.querySelector("[data-moves]").textContent;
  assert.match(moves, /3 of 6 moved in Shopify/);
  assert.match(moves, /2 buyers told/);
  assert.match(moves, /2 failed/);
  assert.match(moves, /1 kept their date/);
  assert.deepEqual(
    [...row.querySelectorAll("[data-move-reasons] li")].map(
      (li) => li.textContent,
    ),
    [
      "1 × Shopify refused the new date",
      "1 × the buyer could not be emailed",
      "1 × less than the required notice was left",
    ],
  );
  const buttons = [...row.querySelectorAll("button")];
  const status = parent.querySelector('[role="status"]');
  // A refused earlier date is explained with the number of days.
  row.querySelector('input[type="date"]').value = "2098-12-30";
  row.querySelector("select").value = "date";
  buttons.find((b) => b.textContent === "Save").click();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(requests[0].action, "depositsBalanceDate");
  assert.equal(requests[0].orders, true);
  assert.match(status.textContent, /less than 7 days' notice/);
  buttons.find((b) => b.textContent === "Try the failed orders again").click();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(
    JSON.stringify(requests[1]),
    JSON.stringify({ action: "depositsMoveRetry", plan: "42" }),
  );
  assert.equal(reloads, 1);

  // Staff who cannot edit see the progress and no controls.
  draw({ ...view, canEdit: false });
  const readonly = parent.querySelector('[data-plan="42"]');
  assert.ok(readonly.querySelector("[data-moves]"));
  assert.equal(readonly.querySelectorAll("button").length, 0);
  // Without failures there is nothing to retry, and no progress line
  // before any change was made.
  draw({ ...view, plans: [{ ...plan, moves: { ...plan.moves, failed: 0 } }] });
  assert.ok(
    ![...parent.querySelectorAll("button")].some(
      (b) => b.textContent === "Try the failed orders again",
    ),
  );
  draw({ ...view, plans: [{ ...plan, moves: null }] });
  assert.equal(parent.querySelector("[data-moves]"), null);
  w.close();
});
