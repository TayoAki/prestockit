// What must never happen to a buyer's money: a balance charged twice, a
// charge on a cancelled, refunded or voided order, a charge for a line that
// is no longer on the order, and a buyer told the same thing again and
// again. Everything here runs against the fakes in fixture.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import feature from "./index.js";
import {
  attemptKey,
  charge,
  collectBalance,
  collectDue,
  confirm,
  maxAttempts,
  retryDelays,
  stop,
} from "./collect.js";
import { applyTerms, changeBalance } from "./apply.js";
import { rememberTerms, forgetTerms } from "../_wiring/deposit-publish.js";
import { exact, minor } from "./plan.js";
import { summary } from "./timeline.js";
import {
  context,
  day,
  harness,
  iso,
  memory,
  noon,
  remotePlan,
  seed,
  shop,
} from "./fixture.mjs";

const minute = 60000;
const hour = 3600000;
const created = (id) => ({ id, financial_status: "partially_paid" });
const keys = (remote) =>
  new Set(remote.state.charges.map((entry) => entry.idempotencyKey));
// A scheduled order whose balance fell due on day 10.
async function due(options, fields) {
  const h = harness(options);
  h.remote.place(1, fields);
  h.hook("orders/create", created(1));
  await h.tick();
  assert.equal(h.order().state, "scheduled");
  return h;
}
const start = 11 * day;

test("a worker pass racing a merchant's Collect now sends one charge", async () => {
  // The registry serialises both behind the per-shop lock. This proves the
  // row itself refuses a second sender when that lock is not there.
  for (const racers of [
    (h) => [h.tick(h.at(start)), h.collectNow(1, h.at(start))],
    (h) => [h.collectNow(1, h.at(start)), h.tick(h.at(start))],
    (h) => [
      h.collectNow(1, h.at(start)),
      h.collectNow(1, h.at(start)),
      h.collectNow(1, h.at(start)),
    ],
    (h) => [h.tick(h.at(start)), h.tick(h.at(start)), h.tick(h.at(start))],
  ]) {
    const h = await due();
    const results = await Promise.all(racers(h));
    assert.equal(h.remote.state.charges.length, 1, String(results));
    assert.equal(h.remote.state.payments, 1);
    assert.equal(h.order().attempts, 1);
    assert.equal(h.kinds().filter((kind) => kind === "attempt").length, 1);
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "paid");
    assert.equal(h.remote.orders.get("1").received, "100.00");
  }
});

test("a second process that read the same row cannot send a second charge", async () => {
  // Both callers pass every check, then both reach the point of sending.
  const h = await due();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let waiting = 0;
  const slow = async (query, variables) => {
    const answer = await h.remote.g(query, variables);
    // Hold every caller at its last read before the charge.
    if (/DepositsMandate/.test(query)) {
      waiting++;
      await gate;
    }
    return answer;
  };
  const first = charge(h.at(start), slow, "1", true);
  const second = charge(h.at(start), slow, "1");
  while (waiting < 2) await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.deepEqual((await Promise.all([first, second])).sort(), [
    "not_collectable",
    "sent",
  ]);
  assert.equal(h.remote.state.charges.length, 1);
  assert.equal(h.remote.state.payments, 1);
});

test("running the worker again and again charges once", async () => {
  const h = await due();
  for (let pass = 0; pass < 5; pass++) await h.tick(h.at(start));
  for (const minutes of [1, 2, 3, 60, 600])
    await h.tick(h.at(start + minutes * minute));
  for (const days of [12, 20, 60, 200]) await h.tick(h.at(days * day));
  assert.equal(h.remote.state.charges.length, 1);
  assert.equal(h.order().state, "paid");
  assert.deepEqual(h.kinds(), ["deposit", "scheduled", "attempt", "paid"]);
});

test("webhooks delivered again change nothing and charge nothing twice", async () => {
  const h = harness({ balance: { mode: "fulfillment" } });
  h.remote.place(1);
  for (let n = 0; n < 3; n++) h.hook("orders/create", created(1));
  await h.tick();
  for (let n = 0; n < 3; n++) h.hook("orders/create", created(1));
  assert.equal(h.d.all("select * from deposits_orders").length, 1);
  assert.equal(h.order().state, "scheduled");
  h.remote.orders.get("1").fulfillment = "FULFILLED";
  for (let n = 0; n < 3; n++) h.hook("orders/fulfilled", { id: 1 });
  await h.tick(h.at(day));
  for (let n = 0; n < 3; n++) {
    h.hook("orders/fulfilled", { id: 1 });
    h.hook("orders/edited", { order_edit: { order_id: 1 } });
    h.hook("refunds/create", { order_id: 1 });
    h.hook("orders/paid", { id: 1 });
    await h.tick(h.at(day + (n + 1) * minute));
  }
  assert.equal(h.remote.state.charges.length, 1);
  assert.equal(h.remote.state.payments, 1);
  assert.equal(h.order().state, "paid");
  // After it is paid, the same webhooks arrive once more.
  for (const topic of ["orders/create", "orders/fulfilled", "orders/paid"])
    h.hook(topic, created(1));
  for (const days of [2, 30]) await h.tick(h.at(days * day));
  assert.equal(h.remote.state.charges.length, 1);
  // Malformed payloads are ignored.
  for (const payload of [null, {}, { id: "1 or 1=1" }, { id: -4 }])
    for (const topic of Object.keys(feature.webhooks))
      feature.webhooks[topic](h.ctx, payload, {});
  assert.equal(h.d.all("select * from deposits_orders").length, 1);
});

test("a lost answer is settled by the same request under the same key, never a new one", async () => {
  // 1. The request never reached Shopify. Ten minutes later, with nothing
  //    to see on the order, the same attempt is sent again and charges.
  {
    const h = await due();
    h.remote.state.outcome = "drop";
    await h.tick(h.at(start));
    assert.equal(h.order().state, "charging");
    h.remote.state.outcome = "success";
    // Not before the wait is over.
    for (const minutes of [1, 3, 9])
      await h.tick(h.at(start + minutes * minute));
    assert.equal(h.remote.state.charges.length, 1);
    await h.tick(h.at(start + 12 * minute));
    assert.equal(h.remote.state.charges.length, 2);
    assert.equal(keys(h.remote).size, 1);
    assert.equal(h.remote.state.payments, 1);
    assert.equal(h.order().attempts, 1);
    await h.tick(h.at(start + 14 * minute));
    assert.equal(h.order().state, "paid");
    assert.deepEqual(h.kinds().slice(-3), ["attempt", "resent", "paid"]);
    for (const days of [12, 40]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 2);
  }
  // 2. Shopify did get the request and is still processing it when the
  //    answer is lost. The repeat is answered with the first payment.
  {
    const h = await due();
    h.remote.state.outcome = "silent";
    const lossy = async (query, variables) => {
      const answer = await h.remote.g(query, variables);
      if (query === collectBalance) throw Error("Connection reset");
      return answer;
    };
    await h.tick(h.at(start), lossy);
    assert.deepEqual(
      [h.order().state, h.order().reference],
      ["charging", null],
    );
    await h.tick(h.at(start + 12 * minute));
    assert.equal(h.remote.state.charges.length, 2);
    assert.equal(keys(h.remote).size, 1);
    assert.equal(h.remote.state.payments, 1);
    assert.equal(h.order().reference, "ref-1");
    // It is repeated once only, however long Shopify takes.
    for (const minutes of [14, 30, 90, 300])
      await h.tick(h.at(start + minutes * minute));
    assert.equal(h.remote.state.charges.length, 2);
    // The payment lands.
    const landed = h.remote.orders.get("1");
    landed.received = "100.00";
    h.remote.pay(landed, { status: "SUCCESS" });
    await h.tick(h.at(start + 320 * minute));
    assert.equal(h.order().state, "paid");
    assert.equal(landed.received, "100.00");
  }
  // 3. The charge went through and the answer was lost: reading the order
  //    is enough, nothing is sent again.
  {
    const h = await due();
    h.remote.state.outcome = "lose";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "paid");
    assert.equal(h.remote.state.charges.length, 1);
  }
  // 4. A payment is visibly in progress: nothing is repeated while it is.
  {
    const h = await due();
    h.remote.state.outcome = "drop";
    await h.tick(h.at(start));
    h.remote.state.outcome = "success";
    const pending = h.remote.pay(h.remote.orders.get("1"), {
      status: "AWAITING_RESPONSE",
    });
    for (const minutes of [12, 30, 200])
      await h.tick(h.at(start + minutes * minute));
    assert.equal(h.remote.state.charges.length, 1);
    pending.status = "FAILURE";
    pending.errorCode = "INSUFFICIENT_FUNDS";
    await h.tick(h.at(start + 210 * minute));
    assert.deepEqual(
      [h.order().state, h.order().reason],
      ["failed", "insufficient_funds"],
    );
  }
});

test("a lost request is never resent against a changed schedule or removed deposit", async () => {
  for (const change of [
    "postponed",
    "removed",
    "gone",
    "closed",
    "replaced",
    "foreign",
    "unreadable",
  ]) {
    const h = await due();
    const order = h.remote.orders.get("1");
    h.remote.state.outcome = "drop";
    await h.tick(h.at(start));
    assert.equal(h.order().state, "charging");
    h.remote.state.outcome = "success";
    if (change === "postponed")
      order.dueAt = new Date(h.ctx.now + 20 * day).toISOString();
    if (change === "removed" || change === "gone") {
      order.lines = [{ plan: null, quantity: 1 }];
      if (change === "removed") order.lines.push({ plan: "42", quantity: 0 });
    }
    if (change === "closed") order.schedule = false;
    if (change === "foreign") order.termsType = "FULFILLMENT";
    if (change === "unreadable") h.remote.state.termsDenied = true;
    const read = async (query, args) => {
      const answer = await h.remote.g(query, args);
      const schedule = answer.order?.paymentTerms?.paymentSchedules.nodes[0];
      if (change === "replaced" && schedule)
        schedule.id = "gid://shopify/PaymentSchedule/10";
      return answer;
    };
    await h.tick(h.at(start + 12 * minute), read);
    assert.equal(h.remote.state.charges.length, 1, change);
    assert.equal(h.remote.state.payments, 0, change);
    assert.equal(h.order().resent, 0, change);
    // The first request could still land. Keep reading it, never start a
    // new attempt, and let the usual confirmation window expire.
    await h.tick(h.at(start + 7 * hour), read);
    assert.equal(h.order().reason, "unconfirmed", change);
    assert.equal(h.remote.state.charges.length, 1, change);
  }
});

test("a process that stops mid-charge resumes the same attempt after a restart", async () => {
  for (const reached of [false, true]) {
    const h = await due();
    h.remote.state.outcome = "silent";
    // The process dies while the request is on the wire.
    const dying = async (query, variables) => {
      if (query !== collectBalance) return h.remote.g(query, variables);
      if (reached) await h.remote.g(query, variables);
      throw Error("process stopped");
    };
    await h.tick(h.at(start), dying);
    const saved = h.order();
    assert.deepEqual([saved.state, saved.attempts], ["charging", 1]);
    assert.ok(saved.mandate && saved.schedule && saved.baseline);

    // A new process: nothing in memory, only the row.
    const fresh = (offset) => {
      const now = h.ctx.now + offset;
      h.remote.state.clock = () => now;
      return context(h.d, h.remote.g, { now });
    };
    h.remote.state.outcome = "success";
    await collectDue(fresh(start + minute), h.remote.g);
    assert.equal(h.remote.state.charges.length, reached ? 1 : 0);
    await collectDue(fresh(start + 11 * minute), h.remote.g);
    // The key is derived from shop, order and attempt, not from memory.
    assert.equal(
      h.remote.state.charges.at(-1).idempotencyKey,
      attemptKey(fresh(0), "1", 1),
    );
    assert.equal(keys(h.remote).size, 1);
    assert.equal(h.remote.state.payments, 1);
    if (reached) {
      // Shopify still holds the first, unfinished payment.
      const landed = h.remote.orders.get("1");
      landed.received = "100.00";
      h.remote.pay(landed, { status: "SUCCESS" });
    }
    await collectDue(fresh(start + 13 * minute), h.remote.g);
    assert.equal(h.order().state, "paid");
    assert.equal(h.order().mandate, null);
    for (const days of [12, 30])
      await collectDue(fresh(days * day), h.remote.g);
    assert.equal(h.remote.state.payments, 1);
  }
});

test("a payment that fails without a transaction is found through its reference", async () => {
  const h = await due();
  h.remote.state.outcome = "error";
  await h.tick(h.at(start));
  assert.deepEqual(
    [h.order().state, h.order().reference],
    ["charging", "ref-1"],
  );
  await h.tick(h.at(start + 2 * minute));
  assert.deepEqual(
    [h.order().state, h.order().reason, h.order().attempts],
    ["failed", "payment_error", 1],
  );
  assert.equal(h.remote.state.statusReads, 1);
  assert.equal(h.ctx.mail.sent.length, 1);
  // The next attempt is a new payment under a new key.
  h.remote.state.outcome = "success";
  await h.tick(h.at(start + retryDelays[0] + 3 * minute));
  assert.equal(keys(h.remote).size, 2);
  assert.equal(h.remote.state.payments, 2);
  await h.tick(h.at(start + retryDelays[0] + 6 * minute));
  assert.equal(h.order().state, "paid");
  // An unreadable status proves nothing: the attempt waits.
  const other = await due();
  other.remote.state.outcome = "silent";
  await other.tick(other.at(start));
  await other.tick(other.at(start + 2 * minute), async (query, variables) => {
    if (/DepositsPayment/.test(query)) throw Error("offline");
    return other.remote.g(query, variables);
  });
  assert.equal(other.order().state, "charging");
});

test("a refunded or voided order is never charged, by the worker or a person", async () => {
  for (const [fields, reason] of [
    [{ financial: "REFUNDED", refunded: "20.00" }, "refunded"],
    [{ financial: "VOIDED" }, "voided"],
    [{ financial: "EXPIRED" }, "voided"],
    // Shopify still says partially refunded, yet all the money went back.
    [{ financial: "PARTIALLY_REFUNDED", refunded: "20.00" }, "refunded"],
  ]) {
    const h = await due();
    Object.assign(h.remote.orders.get("1"), fields);
    h.hook("refunds/create", { order_id: 1 });
    await h.tick(h.at(start));
    assert.deepEqual([h.order().state, h.order().reason], ["action", reason]);
    const view = summary(h.order(), h.ctx.now + start);
    assert.deepEqual(
      [view.collectable, view.next.code, view.next.by],
      [false, "order_reversed", "merchant"],
    );
    assert.equal(await h.collectNow(1, h.at(start)), "action");
    for (const days of [12, 13, 40]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 0);
    assert.equal(h.ctx.mail.sent.length, 0);
    assert.equal(h.kinds().filter((kind) => kind === "reversed").length, 1);
  }
  // Refunded without a webhook, found by the read before the charge.
  {
    const h = await due();
    Object.assign(h.remote.orders.get("1"), { financial: "REFUNDED" });
    await h.tick(h.at(start));
    assert.equal(h.remote.state.charges.length, 0);
    assert.equal(h.order().reason, "refunded");
  }
  // Refunded between a failed attempt and its retry.
  {
    const h = await due();
    h.remote.state.outcome = "decline";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "failed");
    Object.assign(h.remote.orders.get("1"), {
      financial: "REFUNDED",
      refunded: "20.00",
    });
    h.remote.state.outcome = "success";
    await h.tick(h.at(start + retryDelays[0] + hour));
    assert.equal(h.remote.state.charges.length, 1);
    assert.deepEqual(
      [h.order().state, h.order().reason],
      ["action", "refunded"],
    );
  }
  // A partial refund on a mixed order leaves the balance collectable.
  {
    const h = await due({}, { total: "150.00", received: "70.00" });
    Object.assign(h.remote.orders.get("1"), {
      financial: "PARTIALLY_REFUNDED",
      refunded: "10.00",
    });
    await h.tick(h.at(start));
    assert.equal(h.remote.state.charges.length, 1);
  }
});

test("a cancelled order is never charged, whenever the cancellation arrives", async () => {
  // Cancelled with no webhook at all: the read before the charge sees it.
  {
    const h = await due();
    h.remote.orders.get("1").cancelledAt = "2026-01-01T00:00:00Z";
    await h.tick(h.at(start));
    assert.equal(h.order().state, "cancelled");
    assert.equal(await h.collectNow(1, h.at(start)), "not_collectable");
    for (const days of [12, 50]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 0);
  }
  // Cancelled between a failure and its retry, and before the notice goes.
  {
    const h = await due();
    h.remote.state.outcome = "decline";
    await h.tick(h.at(start));
    h.remote.orders.get("1").cancelledAt = "2026-01-01T00:00:00Z";
    await h.tick(h.at(start + 2 * minute));
    // The failure was recorded, the buyer was not asked to pay.
    assert.equal(h.ctx.mail.sent.length, 0);
    // Kept open for the confirmation window, in case money still lands.
    await h.tick(h.at(start + 4 * minute));
    assert.deepEqual(
      [h.order().state, h.order().reason],
      ["charging", "cancelled"],
    );
    await h.tick(h.at(start + 7 * hour));
    assert.equal(h.order().state, "cancelled");
    for (const days of [12, 13, 20, 30]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.ctx.mail.sent.length, 0);
  }
});

test("a deposit line removed by an order edit is not charged", async () => {
  // The only deposit line is removed: Shopify lowers the total, the order
  // lives on with its other line.
  {
    const h = await due({}, { total: "150.00", received: "70.00" });
    Object.assign(h.remote.orders.get("1"), {
      lines: [
        { plan: null, quantity: 1 },
        { plan: "42", quantity: 0 },
      ],
    });
    h.hook("orders/edited", { order_edit: { order_id: 1 } });
    await h.tick(h.at(day));
    assert.equal(h.order().state, "cancelled");
    assert.equal(h.details("1", "cancelled")[0].lines, true);
    for (const days of [11, 12, 40]) await h.tick(h.at(days * day));
    assert.equal(await h.collectNow(1, h.at(start)), "not_collectable");
    assert.equal(h.remote.state.charges.length, 0);
  }
  // No webhook: the read immediately before the charge sees the edit.
  {
    const h = await due();
    h.remote.orders.get("1").lines = [{ plan: "42", quantity: 0 }];
    await h.tick(h.at(start));
    assert.equal(h.remote.state.charges.length, 0);
    assert.equal(h.order().state, "cancelled");
  }
  // One of two units is removed: the balance Shopify shows is lower, and
  // that lower balance is what the attempt records and Shopify charges.
  {
    const h = await due({}, { total: "200.00", received: "40.00" });
    assert.equal(h.order().owed, "160.00");
    Object.assign(h.remote.orders.get("1"), {
      total: "100.00",
      refunded: "20.00",
      received: "40.00",
      lines: [{ plan: "42", quantity: 1 }],
    });
    await h.tick(h.at(start));
    assert.equal(h.details("1", "attempt")[0].owed, "60.00");
    // No amount is sent: Shopify decides what is outstanding.
    assert.deepEqual(Object.keys(h.remote.state.charges[0]).sort(), [
      "id",
      "idempotencyKey",
      "mandateId",
      "paymentScheduleId",
    ]);
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "paid");
    assert.equal(h.remote.orders.get("1").received, "100.00");
  }
  // The edit settles the balance entirely (refund covers it).
  {
    const h = await due();
    Object.assign(h.remote.orders.get("1"), { total: "20.00" });
    h.hook("orders/edited", { order_edit: { order_id: 1 } });
    await h.tick(h.at(day));
    assert.equal(h.order().state, "paid");
    await h.tick(h.at(start));
    assert.equal(h.remote.state.charges.length, 0);
  }
});

test("a known plan does not hide a second plan still being published", async () => {
  for (const full of [true, false]) {
    const h = harness();
    const terms = JSON.parse(h.d.one("select terms from deposits_plans").terms);
    if (full)
      h.d.run(
        "update deposits_plans set terms=?",
        JSON.stringify({
          deposit: { type: "full" },
          balance: null,
          discount: { type: "percentage", value: 10 },
        }),
      );
    rememberTerms(h.d, shop, "11", terms);
    h.remote.place(1, {
      lines: [
        { plan: "42", quantity: 1 },
        { plan: "43", quantity: 1 },
      ],
      total: full ? "190.00" : "200.00",
      received: full ? "110.00" : "40.00",
    });
    h.hook("orders/create", created(1));
    await h.tick();
    assert.equal(h.order()?.state, "new");
    assert.ok(h.order().next > h.ctx.now);
    h.d.run(
      `insert into deposits_plans(shop,plan,id,groupid,state,terms,created,updated)
       values(?,'43','11','gid://shopify/SellingPlanGroup/55','active',?,1,1)`,
      shop,
      JSON.stringify(terms),
    );
    forgetTerms(h.d, shop, "11");
    await h.tick(h.at(11 * minute));
    assert.equal(h.order().state, "scheduled");
    assert.deepEqual(JSON.parse(h.order().plans), full ? ["43"] : ["42", "43"]);
    assert.equal(h.order().owed, full ? "80.00" : "160.00");
    await h.tick(h.at(start));
    assert.equal(h.remote.state.payments, 1);
  }
});

test("an order with several deposit lines has one balance, one date and one charge", async () => {
  const later = iso(30);
  const options = {
    plans: [{ plan: "43", balance: { mode: "date", date: later } }],
  };
  const lines = [
    { plan: "42", quantity: 1 },
    { plan: "43", quantity: 2 },
    { plan: null, quantity: 1 },
  ];
  // Shopify keeps one due date for the order. Its date decides.
  {
    const h = harness(options);
    const dueAt = new Date(h.ctx.now + 12 * day).toISOString();
    h.remote.place(1, { lines, total: "350.00", received: "110.00", dueAt });
    h.hook("orders/create", created(1));
    await h.tick();
    const row = h.order();
    assert.deepEqual(
      [row.state, row.plans, row.mode, row.agreed, row.owed],
      ["scheduled", '["42","43"]', "date", Date.parse(dueAt), "240.00"],
    );
    await h.tick(h.at(start));
    assert.equal(h.remote.state.charges.length, 0);
    await h.tick(h.at(12 * day + hour));
    await h.tick(h.at(12 * day + hour + 2 * minute));
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.order().state, "paid");
    assert.equal(h.remote.orders.get("1").received, "350.00");
  }
  // Without a date from Shopify the earliest plan date is used, as Shopify
  // does, and never "at fulfillment" rules.
  {
    const h = harness({
      balance: { mode: "fulfillment" },
      plans: [{ plan: "43", balance: { mode: "date", date: later } }],
    });
    h.remote.place(1, { lines });
    h.hook("orders/create", created(1));
    await h.tick();
    assert.deepEqual([h.order().mode, h.order().agreed], ["date", noon(later)]);
    h.remote.orders.get("1").fulfillment = "FULFILLED";
    h.hook("orders/fulfilled", { id: 1 });
    await h.tick(h.at(day));
    assert.equal(h.remote.state.charges.length, 0);
  }
  // One plan's lines are removed: the other still owes, the order stays.
  {
    const h = harness(options);
    h.remote.place(1, { lines, total: "350.00", received: "110.00" });
    h.hook("orders/create", created(1));
    await h.tick();
    Object.assign(h.remote.orders.get("1"), {
      total: "250.00",
      lines: [
        { plan: "42", quantity: 0 },
        { plan: "43", quantity: 2 },
        { plan: null, quantity: 1 },
      ],
    });
    h.hook("orders/edited", { order_edit: { order_id: 1 } });
    await h.tick(h.at(day));
    assert.equal(h.order().state, "scheduled");
    assert.equal(h.order().owed, "140.00");
    // Every deposit line is removed: nothing is left to collect.
    h.remote.orders.get("1").lines = [
      { plan: "42", quantity: 0 },
      { plan: "43", quantity: 0 },
      { plan: null, quantity: 1 },
    ];
    h.hook("orders/edited", { order_edit: { order_id: 1 } });
    await h.tick(h.at(2 * day));
    assert.equal(h.order().state, "cancelled");
    for (const days of [11, 40]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 0);
  }
});

test("payment terms the feature did not sell are shown, never charged", async () => {
  const h = harness();
  h.remote.place(1, { termsType: "FULFILLMENT" });
  h.hook("orders/create", created(1));
  await h.tick();
  assert.deepEqual(
    [h.order().state, h.order().reason],
    ["action", "foreign_terms"],
  );
  const view = summary(h.order(), h.ctx.now + start);
  assert.deepEqual(
    [view.collectable, view.next.code],
    [false, "collect_in_shopify"],
  );
  assert.equal(await h.collectNow(1, h.at(start)), "not_collectable");
  for (const days of [11, 60]) await h.tick(h.at(days * day));
  assert.equal(h.remote.state.charges.length, 0);
  assert.equal(h.ctx.mail.sent.length, 0);
});

test("without the payment terms scope the order is kept and explained, then collected", async () => {
  const h = harness();
  h.remote.state.termsDenied = true;
  h.remote.place(1);
  h.hook("orders/create", created(1));
  await h.tick();
  assert.deepEqual(
    [h.order().state, h.order().blocked, h.order().schedule, h.order().owed],
    ["scheduled", "missing_scope", null, "80.00"],
  );
  assert.equal(summary(h.order()).next.code, "grant_scope");
  // Due, and still no scope: nothing is sent without seeing the schedule.
  for (const hours of [0, 1, 2, 30]) await h.tick(h.at(start + hours * hour));
  assert.equal(await h.collectNow(1, h.at(start)), "missing_scope");
  assert.equal(h.remote.state.charges.length, 0);
  assert.equal(h.order().state, "scheduled");
  // A paid or cancelled order is still noticed without that scope.
  const other = harness();
  other.remote.state.termsDenied = true;
  other.remote.place(1);
  other.hook("orders/create", created(1));
  await other.tick();
  other.remote.orders.get("1").cancelledAt = "2026-01-01T00:00:00Z";
  other.hook("orders/cancelled", { id: 1 });
  await other.tick(other.at(day));
  assert.equal(other.order().state, "cancelled");
  // Granted, and Shopify's own due date turns out to be later than the
  // plan's: the buyer was shown Shopify's date, so that one is kept.
  {
    const late = harness();
    late.remote.state.termsDenied = true;
    const dueAt = new Date(late.ctx.now + 20 * day).toISOString();
    late.remote.place(1, { dueAt });
    late.hook("orders/create", created(1));
    await late.tick();
    late.remote.state.termsDenied = false;
    await late.tick(late.at(start));
    assert.equal(late.remote.state.charges.length, 0);
    assert.deepEqual(
      [late.order().agreed, late.order().next, late.order().blocked],
      [Date.parse(dueAt), Date.parse(dueAt), null],
    );
    assert.equal(await late.collectNow(1, late.at(start + day)), "not_due");
    await late.tick(late.at(20 * day + hour));
    assert.equal(late.remote.state.charges.length, 1);
    // Terms that turn out to be "due on fulfillment" are never charged.
    const foreign = harness();
    foreign.remote.state.termsDenied = true;
    foreign.remote.place(1, { termsType: "FULFILLMENT" });
    foreign.hook("orders/create", created(1));
    await foreign.tick();
    foreign.remote.state.termsDenied = false;
    await foreign.tick(foreign.at(start));
    assert.deepEqual(
      [foreign.order().state, foreign.order().reason],
      ["action", "foreign_terms"],
    );
    assert.equal(foreign.remote.state.charges.length, 0);
  }
  // The owner grants it.
  h.remote.state.termsDenied = false;
  await h.tick(h.at(start + 40 * hour));
  await h.tick(h.at(start + 40 * hour + 2 * minute));
  assert.equal(h.remote.state.charges.length, 1);
  assert.deepEqual([h.order().state, h.order().blocked], ["paid", null]);
});

test("no charge is sent while any payment on the order is undecided", async () => {
  for (const status of ["PENDING", "AWAITING_RESPONSE", "UNKNOWN"]) {
    const h = await due();
    const open = h.remote.pay(h.remote.orders.get("1"), { status });
    await h.tick(h.at(start));
    assert.equal(await h.collectNow(1, h.at(start)), "payment_pending");
    assert.equal(h.remote.state.charges.length, 0);
    // The buyer's own payment succeeds: nothing is left to charge.
    open.status = "SUCCESS";
    h.remote.orders.get("1").received = "100.00";
    await h.tick(h.at(start + hour));
    assert.equal(h.order().state, "paid");
    assert.equal(h.details("1", "paid")[0].by, "other");
    assert.equal(h.remote.state.charges.length, 0);
  }
});

test("failed charges are retried on a bounded schedule and the buyer is told once per stage", async () => {
  const h = await due();
  h.remote.state.outcome = "decline";
  let at = start;
  await h.tick(h.at(at));
  await h.tick(h.at(at + 2 * minute));
  // A merchant clicks Collect now between two automatic attempts. That is
  // attempt 2: it takes the place of an automatic one.
  assert.equal(await h.collectNow(1, h.at(at + hour)), "sent");
  await h.tick(h.at(at + hour + 2 * minute));
  assert.deepEqual([h.order().attempts, h.order().state], [2, "failed"]);
  at += hour + retryDelays[1] + 3 * minute;
  await h.tick(h.at(at));
  await h.tick(h.at(at + 2 * minute));
  at += retryDelays[2] + 2 * minute;
  await h.tick(h.at(at));
  await h.tick(h.at(at + 2 * minute));
  assert.deepEqual(
    [h.order().attempts, h.order().state, h.order().reason],
    [maxAttempts, "action", "retries_exhausted"],
  );
  const subjects = () => h.ctx.mail.sent.map(({ message }) => message.subject);
  assert.equal(subjects().length, maxAttempts);
  assert.equal(new Set(subjects().slice(0, 3)).size, 1);
  assert.notEqual(subjects()[3], subjects()[0]);
  // Every notice has its own key.
  assert.equal(
    new Set(h.ctx.mail.sent.map(({ message }) => message.key)).size,
    maxAttempts,
  );

  // Nothing more happens by itself, for a year.
  for (const days of [1, 5, 30, 365]) await h.tick(h.at(at + days * day));
  assert.equal(h.remote.state.charges.length, maxAttempts);

  // A merchant tries again, three times. Each is recorded, the buyer is
  // not written to again: the final notice was sent.
  for (const n of [1, 2, 3]) {
    const when = at + 400 * day + n * hour;
    assert.equal(await h.collectNow(1, h.at(when)), "sent");
    await h.tick(h.at(when + 2 * minute));
    assert.deepEqual(
      [h.order().attempts, h.order().state, h.order().reason],
      [maxAttempts + n, "action", "retries_exhausted"],
    );
    await h.tick(h.at(when + 20 * minute));
  }
  assert.equal(h.ctx.mail.sent.length, maxAttempts);
  assert.equal(h.kinds().filter((kind) => kind === "notified").length, 4);
  assert.equal(h.kinds().filter((kind) => kind === "failed").length, 7);
  assert.equal(keys(h.remote).size, maxAttempts + 3);
  // And one that works.
  h.remote.state.outcome = "success";
  const when = at + 401 * day;
  assert.equal(await h.collectNow(1, h.at(when)), "sent");
  await h.tick(h.at(when + 2 * minute));
  assert.equal(h.order().state, "paid");
  assert.equal(h.remote.orders.get("1").received, "100.00");
  assert.equal(h.ctx.mail.sent.length, maxAttempts);
});

test("a buyer is not asked to pay a balance that has gone meanwhile", async () => {
  for (const change of [
    (order) => (order.cancelledAt = "2026-01-01T00:00:00Z"),
    (order) => (order.received = "100.00"),
  ]) {
    const h = await due();
    h.remote.state.outcome = "decline";
    h.ctx.mail.status = "retry";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.ctx.mail.sent.length, 1);
    assert.equal(h.order().notice, "failed");
    // The mail service asked to wait. Meanwhile the order changes.
    change(h.remote.orders.get("1"));
    h.ctx.mail.status = "accepted";
    await h.tick(h.at(start + 15 * minute));
    assert.equal(h.ctx.mail.sent.length, 1);
    assert.equal(h.order().notice, null);
    await h.tick(h.at(start + 16 * minute));
    assert.ok(["cancelled", "paid"].includes(h.order().state));
  }
});

test("the preorder.cancelled event stops collection exactly once", async () => {
  // A whole order: closed at once, before Shopify is read again.
  {
    const h = await due();
    assert.equal(h.emit({ orderId: "1", whole: true, units: 1 }), true);
    assert.deepEqual(
      [h.order().state, h.order().dirty, typeof h.order().closed],
      ["cancelled", 1, "number"],
    );
    // Delivered again, also by the orders/cancelled webhook: no change.
    const before = h.order();
    assert.equal(h.emit({ orderId: "1", whole: true, units: 1 }), false);
    assert.equal(stop(h.ctx, { orderId: "1", whole: true }), false);
    h.hook("orders/cancelled", { id: 1 });
    assert.deepEqual(h.order(), before);
    assert.deepEqual(h.kinds(), ["deposit", "scheduled", "cancelled"]);
    // Shopify has not caught up, and the balance is long overdue.
    for (const days of [11, 12, 40]) await h.tick(h.at(days * day));
    assert.equal(await h.collectNow(1, h.at(start)), "not_collectable");
    assert.equal(h.remote.state.charges.length, 0);
    assert.equal(h.order().state, "cancelled");
    assert.equal(h.kinds().filter((kind) => kind === "cancelled").length, 1);
    // Shopify shows the cancellation and the refund: still one entry.
    Object.assign(h.remote.orders.get("1"), {
      cancelledAt: "2026-01-01T00:00:00Z",
      refunded: "20.00",
    });
    h.hook("orders/cancelled", { id: 1 });
    await h.tick(h.at(41 * day));
    assert.equal(h.kinds().filter((kind) => kind === "cancelled").length, 1);
    assert.equal(h.order().refunded, "20.00");
    assert.equal(h.ctx.mail.sent.length, 0);
  }
  // After a failed payment: the retry and the queued notice are dropped.
  {
    const h = await due();
    h.remote.state.outcome = "decline";
    h.ctx.mail.status = "retry";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    assert.deepEqual([h.order().state, h.order().notice], ["failed", "failed"]);
    h.emit({ orderId: "1", whole: true }, h.at(start + 3 * minute));
    assert.deepEqual([h.order().state, h.order().notice], ["cancelled", null]);
    h.ctx.mail.status = "accepted";
    h.remote.state.outcome = "success";
    for (const days of [12, 13, 20]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.ctx.mail.sent.length, 1);
  }
  // Part of the order: nothing is decided by the event, and it never
  // brings a retry forward.
  {
    const h = await due();
    h.remote.state.outcome = "decline";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    const retry = h.order().next;
    assert.equal(h.emit({ orderId: "1", whole: false, units: 1 }), false);
    assert.deepEqual(
      [h.order().state, h.order().next, h.order().dirty],
      ["failed", retry, 1],
    );
    h.remote.state.outcome = "success";
    await h.tick(h.at(start + hour));
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.order().state, "failed");
    // The removed lines were the deposit lines: closed by the read.
    h.remote.orders.get("1").lines = [
      { plan: null, quantity: 1 },
      { plan: "42", quantity: 0 },
    ];
    h.emit({ orderId: "1", whole: false, units: 1 });
    await h.tick(h.at(start + 2 * hour));
    assert.equal(h.order().state, "cancelled");
    for (const days of [13, 30]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 1);
  }
  // A charge is in flight: it cannot be recalled. The order is marked,
  // and money that still lands is flagged as a refund to make.
  {
    const h = await due();
    h.remote.state.outcome = "silent";
    await h.tick(h.at(start));
    assert.equal(h.emit({ orderId: "1", whole: true }), true);
    assert.equal(h.emit({ orderId: "1", whole: true }), false);
    assert.deepEqual(
      [h.order().state, h.order().reason],
      ["charging", "cancelled"],
    );
    const landed = h.remote.orders.get("1");
    Object.assign(landed, {
      cancelledAt: "2026-01-01T00:00:00Z",
      refunded: "20.00",
      received: "100.00",
    });
    h.remote.pay(landed, { status: "SUCCESS" });
    await h.tick(h.at(start + 2 * minute));
    assert.deepEqual(
      [h.order().state, h.order().reason],
      ["action", "refund_due"],
    );
    assert.equal(h.kinds().filter((kind) => kind === "cancelled").length, 1);
    assert.equal(h.remote.state.charges.length, 1);
  }
  // In flight, and the charge fails: closed, no retry, no email.
  {
    const h = await due();
    h.remote.state.outcome = "decline";
    await h.tick(h.at(start));
    h.emit({ orderId: "1", whole: true });
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "cancelled");
    for (const days of [12, 13, 30]) await h.tick(h.at(days * day));
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.ctx.mail.sent.length, 0);
  }
  // Orders the feature does not track, not yet identified, already paid,
  // and malformed events.
  {
    const h = await due();
    h.remote.place(2);
    h.hook("orders/create", created(2));
    assert.equal(h.emit({ orderId: "2", whole: true }), true);
    assert.equal(h.order("2"), undefined);
    for (const payload of [
      undefined,
      null,
      {},
      { orderId: "404", whole: true },
      { orderId: "1'--", whole: true },
      { orderId: 1.5, whole: true },
    ])
      assert.equal(h.emit(payload), false);
    // "whole" must be exactly true to close an order.
    assert.equal(h.emit({ orderId: "1", whole: "yes" }), false);
    assert.equal(h.order().state, "scheduled");
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    assert.equal(h.order().state, "paid");
    assert.equal(h.emit({ orderId: "1", whole: true }), false);
    assert.equal(h.order().state, "paid");
    assert.equal(h.d.all("select * from deposits_orders").length, 1);
  }
});

test("amounts keep every digit Shopify reported, in the shop's and the buyer's currency", async () => {
  // No float ever touches an amount.
  assert.equal(exact(minor("0.10") + minor("0.20")), "0.30");
  assert.equal(exact(minor("1234567890.99")), "1234567890.99");
  assert.equal(exact(minor("10.125")), "10.125");
  assert.equal(exact(minor("10.120")), "10.12");
  assert.equal(exact(minor("1000")), "1000.00");
  assert.equal(exact(minor("0.005")), "0.005");
  assert.equal(minor("-5.00"), null);
  // A three-decimal currency: a balance of 0.005 is still a balance.
  {
    const h = await due({}, { total: "100.005", received: "20.000" });
    assert.equal(h.order().total, "100.005");
    h.remote.orders.get("1").received = "100.000";
    h.hook("orders/paid", { id: 1 });
    // The fake's own arithmetic rounds to cents, so report the amount.
    const g = async (query, variables) => {
      const answer = await h.remote.g(query, variables);
      if (answer.order?.totalOutstandingSet)
        answer.order.totalOutstandingSet.shopMoney.amount = "0.005";
      return answer;
    };
    await h.tick(h.at(day), g);
    assert.deepEqual([h.order().state, h.order().owed], ["scheduled", "0.005"]);
  }
  // The shop owes the buyer (a negative outstanding amount): never charged.
  {
    const h = await due();
    const g = async (query, variables) => {
      const answer = await h.remote.g(query, variables);
      if (answer.order?.totalOutstandingSet)
        answer.order.totalOutstandingSet.shopMoney.amount = "-12.50";
      return answer;
    };
    await h.tick(h.at(start), g);
    assert.equal(h.order().state, "paid");
    assert.equal(h.remote.state.charges.length, 0);
  }
  // Paid in another currency: the row is in the shop currency, the buyer
  // is written to in theirs, and the charge carries no amount at all.
  {
    const h = await due({}, { rate: 1.1, buyerCurrency: "USD" });
    assert.deepEqual([h.order().currency, h.order().owed], ["EUR", "80.00"]);
    h.remote.state.outcome = "decline";
    await h.tick(h.at(start));
    await h.tick(h.at(start + 2 * minute));
    const [{ message }] = h.ctx.mail.sent;
    assert.match(message.text, /88[.,]00/);
    assert.match(message.text, /\$|USD/);
    assert.doesNotMatch(message.text, /80[.,]00/);
    assert.ok(!("amount" in h.remote.state.charges[0]));
  }
});

test("erasure removes everything kept for an attempt in flight", async () => {
  const h = await due();
  h.remote.state.outcome = "silent";
  await h.tick(h.at(start));
  const row = h.order();
  assert.ok(row.mandate && row.reference && row.baseline);
  // Nothing about the buyer is in the row or its timeline.
  const stored = JSON.stringify([
    row,
    h.d.all("select * from deposits_events"),
  ]);
  assert.doesNotMatch(stored, /buyer@|example\.test|#1001|fr-FR/);
  feature.erase.order(h.ctx, 1);
  assert.equal(h.order(), undefined);
  assert.equal(h.d.all("select * from deposits_events").length, 0);
  // The answer that arrives afterwards finds nothing and stores nothing.
  assert.equal(
    await confirm(h.at(start + minute), h.remote.g, "1"),
    "not_charging",
  );
  assert.equal(await h.tick(h.at(start + 2 * minute)), 0);
  assert.equal(h.d.all("select * from deposits_orders").length, 0);
  // Retention: an attempt nobody could settle still ages out.
  const old = await due();
  old.d.run("update deposits_orders set state='action',reason='unconfirmed'");
  assert.equal(
    feature.expire({ ...old.ctx, now: old.ctx.now + 420 * day }),
    false,
  );
  assert.equal(old.d.all("select * from deposits_orders").length, 0);
  assert.equal(old.d.all("select * from deposits_events").length, 0);
  // The shop row going (uninstall, shop/redact) takes the rest with it.
  const gone = await due();
  gone.d.run("delete from stores where shop=?", shop);
  for (const table of ["deposits_orders", "deposits_events", "deposits_plans"])
    assert.equal(gone.d.all("select * from " + table).length, 0);
});

test("the feature declares a flag, and its hooks that ignore the flag only delete", () => {
  assert.equal(feature.flag, "FEATURE_DEPOSITS");
  // erase and expire run with the flag off: they must not need Shopify.
  const h = harness();
  const ctx = { d: h.d, shop, now: Date.now() };
  feature.erase.order(ctx, 1);
  assert.equal(feature.expire(ctx), false);
  assert.deepEqual(Object.keys(feature.erase), ["order"]);
});

test("a new balance date never moves an order that also holds another deposit plan", async () => {
  const d = memory();
  const eta = seed(d)().eta;
  const remote = remotePlan({ eta });
  const ctx = context(d, remote.g);
  await applyTerms(ctx, remote.g, {
    id: "10",
    plan: "42",
    terms: {
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "fulfillment" },
      discount: null,
    },
  });
  const agreed = noon(eta);
  for (const [id, plans] of [
    ["1", '["42"]'],
    ["2", '["42","43"]'],
    ["3", null],
  ])
    d.run(
      `insert into deposits_orders(shop,order_id,plan,plans,mode,state,agreed,due,next,created,updated)
       values(?,?,'42',?,?,'scheduled',?,?,?,1,1)`,
      shop,
      id,
      plans,
      id === "2" ? "date" : "fulfillment",
      agreed,
      agreed,
      agreed,
    );
  const later = iso(90);
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      id: "10",
      plan: "42",
      balance: { mode: "date", date: later },
      orders: true,
    }),
    { ok: true },
  );
  assert.deepEqual(
    d
      .all("select order_id,due,mode from deposits_orders order by order_id")
      .map((row) => [row.order_id, row.due, row.mode]),
    [
      ["1", noon(later), "date"],
      ["2", agreed, "date"],
      ["3", noon(later), "date"],
    ],
  );
});
