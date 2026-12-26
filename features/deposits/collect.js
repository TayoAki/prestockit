// Balance collection for deposit preorders.
//
// Shopify does not charge a deferred balance by itself. This module charges
// the payment method the buyer saved at checkout (orderCreateMandatePayment)
// when the balance falls due, and keeps one row per order that says what was
// paid, what is owed, when it will be charged, what failed and what happens
// next.
//
// Safety rules, in the style of pending_plans / recoverPlan in shop.js:
//   - The attempt is recorded (state 'charging') before the mutation is sent.
//   - The outcome is decided only by reading the order afterwards.
//   - An attempt whose outcome is unknown is never repeated blind. It is
//     settled by reading the order and, when Shopify gave a payment
//     reference, the payment's own status (orderPaymentStatus). When the
//     answer to the request itself was lost, the SAME request is sent once
//     more with the SAME idempotency key: Shopify answers a known key with
//     the original payment instead of making a new one. If that still
//     proves nothing the order ends in 'action' for a person to check, and
//     a person's "collect now" then reuses that same key too.
//   - A new attempt (a new idempotency key) starts only after Shopify has
//     shown that the previous one failed or was refused.
//   - The step from "may be charged" to "charging" is a compare-and-set on
//     the order row, so two callers can never both send a charge.
//   - Every attempt starts with a fresh read: a cancelled, refunded, voided
//     or settled order is never charged, and neither is an order whose
//     deposit lines were removed. No amount is sent with the charge:
//     Shopify charges what it shows as outstanding at that moment.
//   - An attempt is judged only by payments that did not exist when it was
//     sent. An older failure is never counted against a newer attempt.
//   - Nothing is charged before the date the buyer agreed to, by the worker
//     or by a person, and nothing is charged without a payment schedule.
//   - An order Shopify will not let the app read is kept and reported. Its
//     row and timeline are never deleted because of a failed read.
// Nothing about the buyer is stored: no email, name, address or order
// number. The buyer's address is read from Shopify when a notice is sent.
// While a charge is in flight the row holds the payment mandate ID and
// Shopify's payment reference, so the same request can be recognised. The
// mandate ID is dropped as soon as the attempt is decided.
//
// Checked against the Shopify Admin GraphQL reference, version 2026-10
// (see docs/verification/deposits.md for what was confirmed and how).
import { balanceDay, exact as money, minor, termsInput } from "./plan.js";
import { notice } from "./strings.js";
import { cancelling } from "../cancellation/engine.js";
import { manageLink } from "../order-mail/manage.js";
import { enabled as wideLanguages } from "../i18n/t.js";
import { noticeLanguage } from "../i18n/buyer.js";

export const maxAttempts = 4;
// Wait after the first, second and third failed attempt.
export const retryDelays = [1, 3, 5].map((days) => days * 86400000);
const confirmWindow = 6 * 3600000;
// How long a charge whose answer was lost may stay without any trace in
// Shopify before the same request is sent once more with the same key.
const resendAfter = 600000;
const batch = 10;
const hour = 3600000;

export function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deposits_plans(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      plan TEXT NOT NULL,id TEXT NOT NULL,groupid TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('intended','active','mismatch')),
      terms TEXT,wanted TEXT,eta TEXT,move_orders INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,plan));
    CREATE INDEX IF NOT EXISTS deposits_plan_variant ON deposits_plans(shop,id);
    CREATE TABLE IF NOT EXISTS deposits_orders(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,plan TEXT,mode TEXT,
      state TEXT NOT NULL CHECK(state IN('new','scheduled','charging','failed','action','paid','cancelled')),
      reason TEXT,blocked TEXT,dirty INTEGER NOT NULL DEFAULT 0,fulfilled INTEGER NOT NULL DEFAULT 0,
      currency TEXT,total TEXT,paid TEXT,refunded TEXT,owed TEXT,
      agreed INTEGER,due INTEGER,next INTEGER NOT NULL DEFAULT 0,schedule TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,attempt_started INTEGER,baseline TEXT,
      notice TEXT,notice_n INTEGER,notice_next INTEGER,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,checked INTEGER NOT NULL DEFAULT 0,closed INTEGER,
      PRIMARY KEY(shop,order_id));
    CREATE INDEX IF NOT EXISTS deposits_order_queue ON deposits_orders(shop,checked);
    CREATE INDEX IF NOT EXISTS deposits_order_age ON deposits_orders(shop,closed);
    CREATE TABLE IF NOT EXISTS deposits_events(
      n INTEGER PRIMARY KEY,
      shop TEXT NOT NULL,order_id TEXT NOT NULL,at INTEGER NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,
      FOREIGN KEY(shop,order_id) REFERENCES deposits_orders(shop,order_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS deposits_event_order ON deposits_events(shop,order_id,n);
    -- Terms sent with a one-step publish whose result is not yet recorded
    -- (features/_wiring/deposit-publish.js). The merchant's terms only.
    CREATE TABLE IF NOT EXISTS deposits_publish(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,terms TEXT NOT NULL,created INTEGER NOT NULL,
      PRIMARY KEY(shop,id));
  `);
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(deposits_orders)")
      .all()
      .map(({ name }) => name),
  );
  for (const [name, type] of [
    // The payments that existed when the current attempt was sent.
    ["baseline", "TEXT"],
    // Shopify's paymentReferenceId for the current attempt, once known.
    ["reference", "TEXT"],
    // The payment mandate the current attempt was sent with. Only while
    // the attempt is undecided.
    ["mandate", "TEXT"],
    // 1 once the current attempt was sent a second time with the same key.
    ["resent", "INTEGER NOT NULL DEFAULT 0"],
    // Every deposit plan on the order, as a JSON array of plan IDs.
    ["plans", "TEXT"],
    // A change of the plan's balance date that this order has to follow
    // (move.js): the wanted due date, where it stands, why it stopped, the
    // date the buyer knew before, when the Shopify write was sent, when to
    // look again, whether the buyer was told, and the plan change it
    // belongs to. Dates and codes only.
    ["move_target", "INTEGER"],
    ["move_state", "TEXT"],
    ["move_reason", "TEXT"],
    ["move_from", "INTEGER"],
    ["move_sent", "INTEGER"],
    ["move_next", "INTEGER NOT NULL DEFAULT 0"],
    ["move_told", "TEXT"],
    ["move_change", "INTEGER"],
  ])
    if (!columns.has(name))
      db.exec(`ALTER TABLE deposits_orders ADD COLUMN ${name} ${type}`);
  db.exec(
    "CREATE INDEX IF NOT EXISTS deposits_order_move ON deposits_orders(shop,move_state,move_next)",
  );
}

// Order.paymentTerms needs the read_payment_terms scope. Everything else in
// this read needs read_orders only, so basicState is the same read without
// the payment terms: with that scope missing the timeline still updates and
// the row says what is missing, instead of every read failing.
const orderFields = `id cancelledAt displayFinancialStatus displayFulfillmentStatus totalPriceSet{shopMoney{amount currencyCode} presentmentMoney{amount currencyCode}} totalReceivedSet{shopMoney{amount} presentmentMoney{amount}} totalRefundedSet{shopMoney{amount} presentmentMoney{amount}} totalOutstandingSet{shopMoney{amount} presentmentMoney{amount}} lineItems(first:100){nodes{currentQuantity sellingPlan{sellingPlanId}}} transactions(first:100){id kind status createdAt errorCode}`;
export const orderState = `query DepositsOrder($id:ID!){order(id:$id){${orderFields} paymentTerms{paymentTermsType paymentSchedules(first:5){nodes{id dueAt completedAt}}}}}`;
export const basicState = `query DepositsOrderBasic($id:ID!){order(id:$id){${orderFields}}}`;
// Kept apart from the order read: PaymentMandate needs the
// read_payment_mandate scope, and a missing scope must not stop the
// timeline from updating.
export const orderMandate = `query DepositsMandate($id:ID!){order(id:$id){paymentCollectionDetails{vaultedPaymentMethods{id}}}}`;
// No amount: Shopify charges the balance it shows as outstanding (an amount
// is a Shopify Plus option). autoCapture is left at its default, true.
export const collectBalance = `mutation DepositsCollect($id:ID!,$mandateId:ID!,$idempotencyKey:String!,$paymentScheduleId:ID){orderCreateMandatePayment(id:$id,mandateId:$mandateId,idempotencyKey:$idempotencyKey,paymentScheduleId:$paymentScheduleId){job{id} paymentReferenceId userErrors{field message code}}}`;
// The status of one payment, by the reference orderCreateMandatePayment
// returned. Only the status is read: error messages are free text.
export const paymentStatus = `query DepositsPayment($orderId:ID!,$paymentReferenceId:String!){orderPaymentStatus(orderId:$orderId,paymentReferenceId:$paymentReferenceId){status}}`;
// Read only at the moment a notice is sent. Never stored, never logged.
export const orderBuyer = `query DepositsBuyer($id:ID!){order(id:$id){name email customerLocale statusPageUrl cancelledAt totalOutstandingSet{presentmentMoney{amount currencyCode}}}}`;

const gid = (order) => "gid://shopify/Order/" + order;

// True while this feature has a balance charge in flight for the order: the
// money may still arrive. The cancellation feature asks before it decides
// what to refund. Safe to call when this feature is not installed.
const installed = new WeakSet();
export function collecting(d, shop, order) {
  if (!installed.has(d)) {
    if (
      !d.one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='deposits_orders'",
      )
    )
      return false;
    installed.add(d);
  }
  return Boolean(
    d.one(
      "SELECT 1 FROM deposits_orders WHERE shop=? AND order_id=? AND state='charging'",
      shop,
      String(order),
    ),
  );
}
// The buyer removed every line that was sold on the order's deposit plan
// (a buyer cancellation of the preorder lines of a mixed order). The order
// lives on, but nothing of the deposit sale is left to collect. A read that
// does not report line quantities proves nothing.
// An order can hold lines of several deposit plans: only when the lines of
// every one of them are gone is nothing left to collect. Shopify reports
// one balance for the order, so a remaining deposit line keeps it open.
function trackedPlans(current) {
  try {
    const plans = JSON.parse(current.plans ?? "null");
    if (Array.isArray(plans) && plans.length) return new Set(plans);
  } catch {
    // Fall through to the single plan.
  }
  return new Set(current.plan ? [current.plan] : []);
}
function depositLines(current, order) {
  const plans = trackedPlans(current);
  return (order.lineItems?.nodes ?? []).filter((line) =>
    plans.has(line?.sellingPlan?.sellingPlanId?.split("/").pop()),
  );
}
function linesRemoved(current, order) {
  const lines = depositLines(current, order);
  return lines.length > 0 && lines.every((line) => line.currentQuantity === 0);
}
const row = (ctx, order) =>
  ctx.d.one(
    "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
    ctx.shop,
    order,
  );
function event(ctx, order, kind, detail = {}) {
  ctx.d.run(
    "INSERT INTO deposits_events(shop,order_id,at,kind,detail) VALUES(?,?,?,?,?)",
    ctx.shop,
    order,
    ctx.now,
    kind,
    JSON.stringify(detail),
  );
}
function set(ctx, order, values) {
  // The mandate ID is kept only while an attempt is undecided.
  const fields =
    values.state && values.state !== "charging" && !("mandate" in values)
      ? { ...values, mandate: null }
      : values;
  const names = Object.keys(fields);
  ctx.d.run(
    "UPDATE deposits_orders SET " +
      names.map((name) => name + "=?").join(",") +
      ",updated=? WHERE shop=? AND order_id=?",
    ...names.map((name) => fields[name]),
    ctx.now,
    ctx.shop,
    order,
  );
}
function forget(ctx, order) {
  ctx.d.run(
    "DELETE FROM deposits_orders WHERE shop=? AND order_id=?",
    ctx.shop,
    order,
  );
}

// Shopify reports a negative outstanding amount when the shop owes the
// buyer. That is nothing to collect, so it reads as zero.
const sum = (set, kind) => money(minor(set?.[kind]?.amount) ?? 0n);
// Amounts in the shop currency, or in the currency the buyer paid in.
function figures(order, kind = "shopMoney") {
  return {
    currency: order.totalPriceSet?.[kind]?.currencyCode ?? null,
    total: sum(order.totalPriceSet, kind),
    paid: sum(order.totalReceivedSet, kind),
    refunded: sum(order.totalRefundedSet, kind),
    owed: sum(order.totalOutstandingSet, kind),
  };
}
const held = (sums) => {
  const net = minor(sums.paid) - minor(sums.refunded);
  return net > 0n ? net : 0n;
};
// The order as Shopify shows it now, or null. termsDenied is true when the
// app may not read payment terms (read_payment_terms): the order is then
// read without them, and nothing is concluded about its payment schedule.
async function read(ctx, g, order) {
  try {
    return (await g(orderState, { id: gid(order) })).order ?? null;
  } catch (error) {
    if (error?.name !== "ShopifyScopeDenied") throw error;
  }
  const basic = (await g(basicState, { id: gid(order) })).order ?? null;
  return basic && { ...basic, termsDenied: true };
}
const paymentKinds = new Set(["SALE", "CAPTURE", "AUTHORIZATION"]);
const payments = (order) =>
  (order.transactions ?? []).filter((entry) => paymentKinds.has(entry.kind));
// OrderTransactionStatus values that are not a result yet.
const undecided = new Set(["PENDING", "AWAITING_RESPONSE", "UNKNOWN"]);
const inFlight = (entries) =>
  entries.some((entry) => undecided.has(entry.status));
// The instalment Shopify still expects. Without one there is no balance the
// buyer agreed to have charged. Shopify gives an order one deferred due
// date, also when it has several deposit lines.
const openSchedule = (order) =>
  order.paymentTerms?.paymentSchedules?.nodes?.find(
    (entry) => !entry.completedAt,
  ) ?? null;
// The order was refunded or voided without being cancelled: whatever
// Shopify still shows as outstanding is not the app's to charge.
function reversed(order, seen) {
  const status = order.displayFinancialStatus;
  if (status === "REFUNDED") return "refunded";
  if (status === "VOIDED" || status === "EXPIRED") return "voided";
  // Everything the buyer paid has gone back.
  return minor(seen.refunded) > 0n && held(seen) === 0n ? "refunded" : null;
}

// Shopify answered null. That also happens when the app may not read the
// order (older than 60 days without read_all_orders), so nothing is
// concluded and nothing is deleted. The row says so and is read again later.
function unreadable(ctx, current) {
  if (current.blocked === "order_unreadable")
    // Seen before. Leave "updated" alone, so an order that is really gone
    // still ages out through expire().
    ctx.d.run(
      "UPDATE deposits_orders SET dirty=0 WHERE shop=? AND order_id=?",
      ctx.shop,
      current.order_id,
    );
  else
    ctx.d.atomic(() => {
      set(ctx, current.order_id, { blocked: "order_unreadable", dirty: 0 });
      event(ctx, current.order_id, "unreadable");
    });
  return "unreadable";
}

// Save what Shopify says now. Returns true when nothing is left to collect.
function settle(ctx, current, order) {
  const seen = figures(order);
  const id = current.order_id;
  // A charge in flight is judged by confirm(), never closed from here.
  const removed = current.state !== "charging" && linesRemoved(current, order);
  const undone =
    current.state !== "charging" && !order.cancelledAt && !removed
      ? reversed(order, seen)
      : null;
  const close = (state, kind, detail) => {
    set(ctx, id, { state, reason: null, notice: null, closed: ctx.now });
    if (kind) event(ctx, id, kind, detail);
  };
  ctx.d.atomic(() => {
    set(ctx, id, {
      ...seen,
      dirty: 0,
      ...(current.blocked === "order_unreadable" ? { blocked: null } : {}),
    });
    if (!order.cancelledAt && removed) {
      // Whatever was paid for those lines is the cancellation's to refund.
      if (!["paid", "cancelled"].includes(current.state))
        close("cancelled", "cancelled", { paid: seen.paid, lines: true });
    } else if (order.cancelledAt) {
      const net = held(seen);
      // Money that arrived since the last look, on an order we charged.
      const arrived =
        current.paid !== null &&
        minor(seen.paid) > minor(current.paid) &&
        net > 0n;
      const refundDue = () => {
        set(ctx, id, {
          state: "action",
          reason: "refund_due",
          notice: null,
          closed: null,
        });
        event(ctx, id, "refund_due", { amount: money(net) });
      };
      if (current.state === "action" && current.reason === "refund_due") {
        if (net === 0n) close("cancelled", "refunded");
      } else if (current.state === "charging") {
        // A charge is in flight. It can still land on the cancelled order,
        // so keep reading until the confirmation window has passed.
        if (current.reason !== "cancelled")
          event(ctx, id, "cancelled", { paid: seen.paid });
        if (arrived) refundDue();
        else if (ctx.now - current.attempt_started > confirmWindow)
          close("cancelled");
        else
          set(ctx, id, {
            reason: "cancelled",
            notice: null,
            next: ctx.now + 120000,
          });
      } else if (current.state === "cancelled") {
        if (arrived && current.attempts > 0) refundDue();
      } else close("cancelled", "cancelled", { paid: seen.paid });
    } else if (minor(seen.owed) === 0n) {
      // "collected" is our own charge. Anything else was paid elsewhere,
      // for example by the buyer from the order page.
      if (!["paid", "cancelled"].includes(current.state))
        close("paid", "paid", {
          amount: seen.paid,
          by: current.state === "charging" ? "collected" : "other",
        });
    } else if (undone) {
      // Shown to the merchant and never charged, by the worker or a person.
      if (
        !["paid", "cancelled"].includes(current.state) &&
        !(current.state === "action" && current.reason === undone)
      ) {
        set(ctx, id, { state: "action", reason: undone, notice: null });
        event(ctx, id, "reversed", { status: undone, owed: seen.owed });
      }
    }
  });
  return (
    Boolean(order.cancelledAt) ||
    removed ||
    minor(seen.owed) === 0n ||
    Boolean(undone)
  );
}

// Every plan this shop has put terms on, confirmed or still being confirmed.
const depositPlans = (ctx) =>
  new Map(
    ctx.d
      .all("SELECT plan,terms,eta FROM deposits_plans WHERE shop=?", ctx.shop)
      .map((plan) => [plan.plan, plan]),
  );

// First look at an order reported by a webhook. Orders without one of this
// shop's deposit plans, and orders with nothing left to pay, are dropped.
export async function intake(ctx, g, current) {
  const id = current.order_id;
  // Not decided yet. expire() drops an order nobody could identify in a week.
  const wait = (delay) => set(ctx, id, { dirty: 0, next: ctx.now + delay });
  const order = await read(ctx, g, id);
  if (!order) return wait(600000);
  const plans = depositPlans(ctx);
  const sold = (order.lineItems?.nodes ?? [])
    .map((line) => line.sellingPlan?.sellingPlanId?.split("/").pop())
    .filter(Boolean);
  const seen = figures(order);
  if (order.cancelledAt || minor(seen.owed) === 0n) return forget(ctx, id);
  // An unknown plan may be the one still being published, even if another
  // line already matched. Scheduling only the known subset can lose the
  // entire balance when the known plan was a discount paid in full.
  if (
    sold.some((plan) => !plans.has(plan)) &&
    ctx.d.one("SELECT 1 FROM deposits_publish WHERE shop=?", ctx.shop)
  )
    return wait(600000);
  const matched = sold.map((plan) => plans.get(plan)).filter(Boolean);
  if (!matched.length) return forget(ctx, id);
  // The plan's first terms are still being confirmed (the write may have
  // landed and its answer been lost). Decide once the plan row is settled.
  if (matched.some((plan) => !plan.terms)) return wait(60000);
  // A plan without a deposit (a discount only) has no balance to collect:
  // whatever is unpaid on such an order is not ours to charge.
  const deposits = [
    ...new Map(
      matched
        .map((entry) => ({
          ...entry,
          terms: termsInput.parse(JSON.parse(entry.terms)),
        }))
        .filter(({ terms }) => terms.deposit.type !== "full")
        .map((entry) => [entry.plan, entry]),
    ).values(),
  ];
  if (!deposits.length) return forget(ctx, id);
  const schedule = openSchedule(order);
  // The day each plan's balance falls due. The ship date may have moved
  // since the terms were confirmed.
  const planned = deposits
    .map((plan) => {
      const live = ctx.d.one(
        "SELECT eta FROM items WHERE shop=? AND plan=?",
        ctx.shop,
        plan.plan,
      );
      const date = balanceDay(plan.terms, live?.eta ?? plan.eta);
      return date ? Date.parse(date + "T12:00:00Z") : NaN;
    })
    .filter(Number.isFinite);
  // Shopify's own due date decides. With several deposit lines it keeps
  // one date for the order, the earliest, so that is the fallback too.
  const agreed =
    Date.parse(schedule?.dueAt) ||
    (planned.length ? Math.min(...planned) : 0) ||
    ctx.now;
  // "At fulfillment" (charge early once shipped, follow a postponed ship
  // date) applies only when the order has one deposit plan sold that way.
  const [plan] = deposits;
  const mode = deposits.length === 1 ? plan.terms.balance.mode : "date";
  // Payment terms of another kind than a fixed date (Shopify's "due on
  // fulfillment" wins when any line in the cart has it): not what this
  // feature sells, so the app does not decide when to charge it.
  const foreign = order.paymentTerms?.paymentTermsType === "FULFILLMENT";
  ctx.d.atomic(() => {
    set(ctx, id, {
      ...seen,
      plan: plan.plan,
      plans: JSON.stringify(deposits.map((entry) => entry.plan)),
      mode,
      dirty: 0,
      agreed,
      due: agreed,
      schedule: schedule?.id ?? null,
      blocked: order.termsDenied ? "missing_scope" : null,
      ...(foreign
        ? { state: "action", reason: "foreign_terms", next: 0 }
        : schedule || order.termsDenied
          ? {
              // Without the scope the schedule is unknown: the order is
              // kept, and charge() asks again before anything is sent.
              state: "scheduled",
              next: current.fulfilled && mode === "fulfillment" ? 0 : agreed,
            }
          : // A deposit order with no payment schedule in Shopify. It is
            // shown to the merchant and never charged by the app.
            { state: "action", reason: "no_schedule", next: 0 }),
    });
    event(ctx, id, "deposit", { amount: seen.paid });
    if (foreign) event(ctx, id, "foreign_terms", { owed: seen.owed });
    else if (schedule || order.termsDenied)
      event(ctx, id, "scheduled", { due: agreed, owed: seen.owed });
    else event(ctx, id, "no_schedule", { owed: seen.owed });
  });
}

function queueNotice(ctx, order, kind, attempt) {
  set(ctx, order, { notice: kind, notice_n: attempt, notice_next: 0 });
}

// A payment Shopify shows as failed, or a request Shopify refused.
// The buyer is told once per stage: after each automatic-range attempt
// (with the next retry date), and once when the last of them has failed.
// Further attempts a person starts fail silently for the buyer: the
// timeline shows them, and the buyer already has the final notice.
function failed(ctx, current, code) {
  const attempts = current.attempts;
  const id = current.order_id;
  ctx.d.atomic(() => {
    if (current.reason === "cancelled") {
      // The buyer cancelled while this charge was in flight. Nothing is
      // retried and nobody is asked to pay.
      set(ctx, id, {
        state: "cancelled",
        reason: null,
        notice: null,
        closed: ctx.now,
      });
      event(ctx, id, "failed", { code, attempt: attempts, final: true });
    } else if (ctx.existingOrdersOnly === true) {
      // During agreement rollover we may settle the old attempt, but cannot
      // schedule another charge or promise the buyer a retry.
      set(ctx, id, { state: "action", reason: code, notice: null });
      event(ctx, id, "failed", { code, attempt: attempts, final: true });
    } else if (attempts < maxAttempts) {
      const next =
        ctx.now + retryDelays[Math.min(attempts, retryDelays.length) - 1];
      set(ctx, id, { state: "failed", reason: code, next });
      event(ctx, id, "failed", { code, attempt: attempts, retry: next });
      queueNotice(ctx, id, "failed", attempts);
    } else {
      set(ctx, id, { state: "action", reason: "retries_exhausted" });
      event(ctx, id, "failed", { code, attempt: attempts, final: true });
      if (attempts === maxAttempts) queueNotice(ctx, id, "final", attempts);
    }
  });
  return "failed";
}
const errorCode = (value, fallback) =>
  typeof value === "string" && /^[A-Za-z_]{1,48}$/.test(value)
    ? value.toLowerCase()
    : fallback;

// False while a scheduled balance is not yet due under the buyer's terms.
export function chargeable(order, now) {
  return !(
    order.state === "scheduled" &&
    now < order.agreed &&
    !(order.mode === "fulfillment" && order.fulfilled)
  );
}

// The idempotency key of one attempt. It depends only on the shop, the
// order and the attempt number, so the same attempt always carries the
// same key: across a retry, a second worker and a process restart.
export const attemptKey = (ctx, order, attempt) =>
  "prestockit-" + ctx.token.sign(["charge", ctx.shop, order, attempt]);

// Send the recorded attempt. The row is already 'charging' and holds the
// mandate and the schedule of this attempt.
async function send(ctx, g, order) {
  const current = row(ctx, order);
  let result;
  try {
    result = (
      await g(collectBalance, {
        id: gid(order),
        mandateId: current.mandate,
        idempotencyKey: attemptKey(ctx, order, current.attempts),
        paymentScheduleId: current.schedule,
      })
    ).orderCreateMandatePayment;
  } catch {
    // No proof either way. confirm() decides by reading.
    return "uncertain";
  }
  const after = row(ctx, order);
  // Decided meanwhile by someone else (the order was erased, or read).
  if (after?.state !== "charging" || after.attempts !== current.attempts)
    return "sent";
  if (result?.userErrors?.length)
    return failed(ctx, after, errorCode(result.userErrors[0].code, "rejected"));
  const reference = result?.paymentReferenceId;
  if (typeof reference === "string" && /^[\x21-\x7e]{1,200}$/.test(reference))
    set(ctx, order, { reference });
  return "sent";
}

// One charge attempt. manual is a merchant's deliberate "collect now".
export async function charge(ctx, g, order, manual = false) {
  const current = row(ctx, order);
  if (
    !current ||
    !["scheduled", "failed", "action"].includes(current.state) ||
    (current.state === "action" &&
      ["refund_due", "foreign_terms"].includes(current.reason))
  )
    return "not_collectable";
  // The buyer is cancelling this order right now (features/cancellation).
  // Shopify may not show it yet, so the fresh read below would not stop the
  // charge. Wait for the cancellation to settle, whoever asks.
  if (cancelling(ctx.d, ctx.shop, order)) {
    if (!manual) set(ctx, order, { next: ctx.now + 600000 });
    return "cancelling";
  }
  const seen = await read(ctx, g, order);
  if (!seen) return unreadable(ctx, current);
  if (settle(ctx, current, seen)) return row(ctx, order).state;
  // Never before the date the buyer agreed to, whoever asks. The one
  // exception is a balance sold as "at fulfillment" on a shipped order.
  if (!chargeable(current, ctx.now)) {
    if (!manual)
      set(ctx, order, { next: Math.max(current.due ?? 0, current.agreed) });
    return "not_due";
  }
  // That exception rests on a webhook. Before the agreed date Shopify
  // itself has to show the order as shipped.
  if (
    current.state === "scheduled" &&
    ctx.now < current.agreed &&
    seen.displayFulfillmentStatus !== "FULFILLED"
  ) {
    if (!manual) set(ctx, order, { next: ctx.now + hour });
    return "not_due";
  }
  // A payment is still being processed, ours or the buyer's own. Sending
  // another one now could charge the buyer twice.
  if (inFlight(payments(seen))) {
    if (!manual) set(ctx, order, { next: ctx.now + 600000 });
    return "payment_pending";
  }
  // "At fulfillment": while the order has not shipped, follow the plan's
  // current ship date. A postponed shipment postpones the charge.
  if (!manual && current.mode === "fulfillment" && !current.fulfilled) {
    const item = ctx.d.one(
      "SELECT eta FROM items WHERE shop=? AND plan=?",
      ctx.shop,
      current.plan,
    );
    const at = item?.eta ? Date.parse(item.eta + "T12:00:00Z") : 0;
    if (at > ctx.now) {
      ctx.d.atomic(() => {
        set(ctx, order, { due: at, next: at });
        event(ctx, order, "moved", { due: at, cause: "ship_date" });
      });
      return "postponed";
    }
  }
  const scopeMissing = () => {
    // The app is not yet allowed to read payment terms or mandates. Keep
    // the order where it is, say so on the timeline, and look again in an
    // hour.
    set(ctx, order, {
      blocked: "missing_scope",
      ...(manual ? {} : { next: ctx.now + hour }),
    });
    return "missing_scope";
  };
  if (seen.termsDenied) return scopeMissing();
  // Terms Shopify calls "due on fulfillment" are not ours to time. They
  // can only show up here when the schedule was unreadable at intake.
  if (seen.paymentTerms?.paymentTermsType === "FULFILLMENT") {
    ctx.d.atomic(() => {
      set(ctx, order, { state: "action", reason: "foreign_terms" });
      event(ctx, order, "foreign_terms", { owed: figures(seen).owed });
    });
    return "not_collectable";
  }
  // Only the instalment Shopify shows as open is ever charged.
  const open = openSchedule(seen);
  const schedule = open?.id;
  // Shopify shows a later due date than the one on record (the schedule
  // was unreadable at intake, or the terms were changed in Shopify). The
  // buyer sees Shopify's date, so nothing is charged before it. A shipped
  // order sold "at fulfillment" is the agreed exception.
  const dueAt = Date.parse(open?.dueAt);
  if (
    schedule &&
    dueAt > ctx.now &&
    !(current.mode === "fulfillment" && current.fulfilled)
  ) {
    ctx.d.atomic(() => {
      set(ctx, order, {
        schedule,
        blocked: null,
        due: dueAt,
        ...(current.state === "scheduled"
          ? { agreed: Math.max(current.agreed ?? 0, dueAt) }
          : {}),
        ...(manual && current.state !== "scheduled" ? {} : { next: dueAt }),
      });
      if (current.due !== dueAt)
        event(ctx, order, "moved", { due: dueAt, cause: "payment_terms" });
    });
    return "not_due";
  }
  if (typeof schedule !== "string" || !schedule) {
    ctx.d.atomic(() => {
      set(ctx, order, {
        state: "action",
        reason: "no_schedule",
        schedule: null,
      });
      if (current.reason !== "no_schedule")
        event(ctx, order, "no_schedule", { owed: figures(seen).owed });
    });
    return "no_schedule";
  }
  let mandate;
  try {
    mandate = (await g(orderMandate, { id: gid(order) })).order
      ?.paymentCollectionDetails?.vaultedPaymentMethods?.[0]?.id;
  } catch (error) {
    if (error?.name !== "ShopifyScopeDenied") throw error;
    return scopeMissing();
  }
  if (typeof mandate !== "string" || !mandate) {
    ctx.d.atomic(() => {
      set(ctx, order, {
        state: "action",
        reason: "no_payment_method",
        blocked: null,
      });
      event(ctx, order, "no_method");
      if (current.reason !== "no_payment_method")
        queueNotice(ctx, order, "method", current.attempts);
    });
    return "no_payment_method";
  }
  // The earlier attempt was sent and never decided. It is not replaced by
  // a new one: the same attempt goes out again under the same key, so
  // Shopify answers with the original payment if it ever received it.
  const again =
    current.state === "action" &&
    current.reason === "unconfirmed" &&
    current.attempts > 0;
  const attempt = again ? current.attempts : current.attempts + 1;
  // Compare-and-set. Everything above awaited Shopify, and another caller
  // (a worker pass and a person's "collect now", or two processes) may
  // have got here first. Only the caller that still finds the row as it
  // read it may record the attempt and send the charge.
  let claimed = false;
  ctx.d.atomic(() => {
    const latest = row(ctx, order);
    if (
      !latest ||
      latest.state !== current.state ||
      latest.attempts !== current.attempts ||
      latest.attempt_started !== current.attempt_started ||
      cancelling(ctx.d, ctx.shop, order)
    )
      return;
    claimed = true;
    set(ctx, order, {
      state: "charging",
      reason: null,
      blocked: null,
      attempts: attempt,
      attempt_started: ctx.now,
      // What already existed. Only a payment that is not in this list can
      // be the result of this attempt. A repeated attempt keeps the list
      // of its first sending.
      baseline:
        again && current.baseline
          ? current.baseline
          : JSON.stringify(
              (seen.transactions ?? [])
                .map((entry) => entry.id)
                .filter(Boolean),
            ),
      reference: null,
      resent: again ? 1 : 0,
      mandate,
      schedule,
      next: ctx.now + 60000,
    });
    event(ctx, order, "attempt", {
      attempt,
      manual,
      owed: figures(seen).owed,
      ...(again ? { again: true } : {}),
    });
  });
  if (!claimed) return "not_collectable";
  return send(ctx, g, order);
}

// Shopify's own status of the payment this attempt created, or null.
// OrderPaymentStatusResult: ERROR, RETRYABLE and VOIDED mean no money moved.
async function referenceFailed(g, current) {
  try {
    const status = (
      await g(paymentStatus, {
        orderId: gid(current.order_id),
        paymentReferenceId: current.reference,
      })
    ).orderPaymentStatus?.status;
    return ["ERROR", "RETRYABLE", "VOIDED"].includes(status);
  } catch {
    // The order read still decides.
    return false;
  }
}

// If the first request never arrived, a resend can actually move money.
// Only retry the same open instalment while a deposit line is still owed.
// If the evidence changed, keep watching the original attempt instead.
function stillDue(ctx, current, seen) {
  const open = openSchedule(seen);
  if (
    seen.termsDenied ||
    seen.paymentTerms?.paymentTermsType === "FULFILLMENT" ||
    !current.schedule ||
    open?.id !== current.schedule ||
    !depositLines(current, seen).some((line) => line.currentQuantity > 0)
  )
    return false;
  if (current.mode === "fulfillment") {
    if (current.fulfilled && seen.displayFulfillmentStatus === "FULFILLED")
      return true;
    const item = ctx.d.one(
      "SELECT eta FROM items WHERE shop=? AND plan=?",
      ctx.shop,
      current.plan,
    );
    if (item?.eta && Date.parse(item.eta + "T12:00:00Z") > ctx.now)
      return false;
  }
  return (
    current.agreed <= ctx.now &&
    (open.dueAt == null || Date.parse(open.dueAt) <= ctx.now)
  );
}

// Decide the outcome of the recorded attempt by reading the order.
export async function confirm(ctx, g, order) {
  const current = row(ctx, order);
  if (current?.state !== "charging") return "not_charging";
  const readOnly = ctx.existingOrdersOnly === true;
  if (readOnly && !ctx.cancellationAuthority?.covers(ctx.shop, order))
    return "waiting";
  const seen = readOnly
    ? (await g(basicState, { id: gid(order) })).order
    : await read(ctx, g, order);
  // Nothing can be decided without the order. It is read again in an hour.
  if (!seen) return unreadable(ctx, current);
  if (settle(ctx, current, seen)) return row(ctx, order).state;
  // Only payments that did not exist when this attempt was sent. A failure
  // that belongs to an earlier attempt says nothing about this one.
  const before = current.baseline
    ? new Set(JSON.parse(current.baseline))
    : null;
  const recent = payments(seen).filter((entry) =>
    before
      ? !before.has(entry.id)
      : Date.parse(entry.createdAt) >= current.attempt_started,
  );
  const failure = recent.find((entry) =>
    ["FAILURE", "ERROR"].includes(entry.status),
  );
  if (failure)
    return failed(ctx, current, errorCode(failure.errorCode, "declined"));
  if (recent.some((entry) => entry.status === "SUCCESS")) {
    // Money arrived and a balance remains. A person decides what is next.
    ctx.d.atomic(() => {
      set(ctx, order, { state: "action", reason: "partial" });
      event(ctx, order, "partial", { owed: figures(seen).owed });
    });
    return "partial";
  }
  const processing = inFlight(payments(seen));
  // No transaction yet. A payment that failed before reaching the gateway
  // never shows one, so ask Shopify about the payment itself.
  if (
    !processing &&
    current.reference &&
    (!readOnly || ctx.cancellationAuthority?.covers(ctx.shop, order)) &&
    (await referenceFailed(g, current))
  )
    return failed(ctx, row(ctx, order), "payment_error");
  // The answer to the request was lost (a dropped connection, or the
  // process stopped between recording the attempt and hearing back), and
  // Shopify shows no trace of it. Send the same request once more with the
  // same key: if Shopify has the first one it answers with that payment,
  // and if it never arrived this is the charge that was due.
  if (
    !readOnly &&
    !processing &&
    !current.reference &&
    !current.resent &&
    current.mandate &&
    ctx.now - current.attempt_started >= resendAfter &&
    ctx.now - current.attempt_started <= confirmWindow &&
    !reversed(seen, figures(seen)) &&
    stillDue(ctx, current, seen) &&
    !cancelling(ctx.d, ctx.shop, order)
  ) {
    ctx.d.atomic(() => {
      set(ctx, order, { resent: 1, next: ctx.now + 60000 });
      event(ctx, order, "resent", { attempt: current.attempts });
    });
    const result = await send(ctx, g, order);
    return result === "failed" ? "failed" : "resent";
  }
  if (ctx.now - current.attempt_started > confirmWindow) {
    ctx.d.atomic(() => {
      set(ctx, order, { state: "action", reason: "unconfirmed" });
      event(ctx, order, "unconfirmed", { attempt: current.attempts });
    });
    return "unconfirmed";
  }
  set(ctx, order, { next: ctx.now + 120000 });
  return "waiting";
}

// Tell the buyer about a failed or impossible charge. The address is read
// from Shopify for this one message and is not kept.
export async function sendNotice(ctx, g, order) {
  const current = row(ctx, order);
  if (!current?.notice) return "none";
  const done = (kind, detail) =>
    ctx.d.atomic(() => {
      set(ctx, order, { notice: null, notice_n: null, notice_next: null });
      event(ctx, order, kind, detail);
    });
  if (!["failed", "action"].includes(current.state)) {
    // Paid or cancelled meanwhile: the message would be wrong.
    set(ctx, order, { notice: null, notice_n: null, notice_next: null });
    return "stale";
  }
  const buyer = (await g(orderBuyer, { id: gid(order) })).order;
  ctx.v.audit(ctx.shop, "deposit_balance_notice", "worker");
  const owed = buyer?.totalOutstandingSet?.presentmentMoney;
  // Cancelled or settled since the notice was queued. Nobody is asked to
  // pay a balance Shopify no longer shows.
  if (buyer && (buyer.cancelledAt || !((minor(owed?.amount) ?? 0n) > 0n))) {
    set(ctx, order, {
      notice: null,
      notice_n: null,
      notice_next: null,
      dirty: 1,
    });
    return "stale";
  }
  if (!buyer?.email || !buyer.statusPageUrl || !owed?.currencyCode) {
    done("notice_skipped", { notice: current.notice });
    return "skipped";
  }
  // The buyer's own cancellation link. Null with that feature off.
  const manage = await manageLink(
    { d: ctx.d, v: ctx.v, env: ctx.env },
    ctx.shop,
    order,
  );
  // With FEATURE_I18N the language is resolved once per notice and only its
  // code is kept, so a retry sends the identical message.
  const wide = wideLanguages(ctx.env);
  const message = notice(current.notice, {
    manage,
    wide,
    locale: wide
      ? await noticeLanguage(ctx.d, ctx.env, ctx.shop, {
          scope: "deposit",
          ref: [order, current.notice, current.notice_n].join(":"),
          orderLocale: buyer.customerLocale ?? null,
          g,
          orderId: order,
        })
      : buyer.customerLocale,
    name: buyer.name,
    amount: owed.amount,
    currency: owed.currencyCode,
    retryAt: current.state === "failed" ? current.next : null,
    url: buyer.statusPageUrl,
  });
  const status = await ctx.mail.send(ctx.shop, {
    key:
      "notice." +
      ctx.token.sign([
        "notice",
        ctx.shop,
        order,
        current.notice,
        current.notice_n,
      ]),
    to: buyer.email,
    ...message,
  });
  if (status === "accepted") done("notified", { notice: current.notice });
  else if (status === "retry" || status === "uncertain")
    set(ctx, order, { notice_next: ctx.now + 600000 });
  else done("notice_failed", { notice: current.notice, status });
  return status;
}

// The "preorder.cancelled" event (features/cancellation): the buyer's
// cancellation is already committed in Shopify. Synchronous, records only.
//   - whole order: collection stops at once. The row closes as cancelled
//     with one timeline entry. A second delivery of the event, or a later
//     orders/cancelled webhook, finds it closed and changes nothing.
//   - a charge in flight cannot be recalled: the row keeps 'charging' and
//     is marked, and confirm() flags any money that still lands as a
//     refund the merchant owes.
//   - part of the order: nothing is decided here. The row is marked for a
//     fresh read, which closes it when the deposit lines are gone.
// In every case the schedule is left alone: this never makes a charge
// happen earlier.
export function stop(ctx, payload) {
  const order = String(payload?.orderId ?? "");
  if (!/^[1-9]\d{0,23}$/.test(order)) return false;
  // No transaction here: the emitting feature may be anywhere in its own
  // work. Each step is one statement, and the state is written first, so
  // the worst a crash can leave is a closed order without its entry.
  const current = row(ctx, order);
  if (!current) return false;
  const again = () => {
    set(ctx, order, { dirty: 1 });
    return false;
  };
  if (payload.whole !== true) return again();
  if (current.state === "new") {
    // Never identified, never charged: nothing to keep.
    forget(ctx, order);
    return true;
  }
  if (current.state === "charging") {
    if (current.reason === "cancelled") return false;
    set(ctx, order, { reason: "cancelled", notice: null, dirty: 1 });
    event(ctx, order, "cancelled", { paid: current.paid, buyer: true });
    return true;
  }
  if (
    ["paid", "cancelled"].includes(current.state) ||
    current.reason === "refund_due"
  )
    // Already closed. Read once more, in case money has to go back.
    return again();
  set(ctx, order, {
    state: "cancelled",
    reason: null,
    notice: null,
    notice_n: null,
    notice_next: null,
    closed: ctx.now,
    dirty: 1,
  });
  event(ctx, order, "cancelled", { paid: current.paid, buyer: true });
  return true;
}

// Refresh after a webhook said the order changed.
async function refresh(ctx, g, current) {
  const seen = await read(ctx, g, current.order_id);
  if (!seen) return unreadable(ctx, current);
  settle(ctx, current, seen);
}

// One bounded pass for one shop. A failing order is skipped until the next
// pass and never stops the others.
export async function collectDue(ctx, g) {
  const readOnly = ctx.existingOrdersOnly === true;
  // An unreadable order is read again once an hour, and a cancelled order
  // that still holds money every six hours, instead of on every pass.
  const due = ctx.d.all(
    `SELECT order_id FROM deposits_orders WHERE shop=? AND (?=0 OR state='charging') AND (
       dirty=1
       OR (blocked='order_unreadable' AND checked<=?)
       OR (coalesce(blocked,'')<>'order_unreadable' AND (
         (state IN('new','scheduled','failed','charging') AND next<=?)
         OR (state='action' AND reason='refund_due' AND checked<=?)))
       OR (notice IS NOT NULL AND notice_next<=?))
     ORDER BY checked,order_id LIMIT ?`,
    ctx.shop,
    Number(readOnly),
    ctx.now - hour,
    ctx.now,
    ctx.now - 6 * hour,
    ctx.now,
    batch,
  );
  let problems = 0;
  for (const { order_id: order } of due) {
    let current = row(ctx, order);
    const idle = ctx.now - current.checked;
    ctx.d.run(
      "UPDATE deposits_orders SET checked=? WHERE shop=? AND order_id=?",
      ctx.now,
      ctx.shop,
      order,
    );
    try {
      // An unresolved payment blocks buyer cancellation. During an agreement
      // change, inspect only those attempts. Never run intake, charge or mail.
      if (readOnly) {
        await confirm(ctx, g, order);
        continue;
      }
      const blocked = current.blocked === "order_unreadable";
      if (!blocked || current.dirty || idle >= hour) {
        if (current.state === "new") {
          if (current.next <= ctx.now || current.dirty)
            await intake(ctx, g, current);
        } else if (current.state === "charging") {
          if (current.next <= ctx.now || current.dirty || blocked)
            await confirm(ctx, g, order);
        } else if (
          current.dirty ||
          blocked ||
          (current.reason === "refund_due" && idle >= 6 * hour)
        )
          await refresh(ctx, g, current);
        current = row(ctx, order);
        if (
          current &&
          ["scheduled", "failed"].includes(current.state) &&
          current.blocked !== "order_unreadable" &&
          current.next <= ctx.now
        )
          await charge(ctx, g, order);
      }
      current = row(ctx, order);
      if (current?.notice && current.notice_next <= ctx.now)
        await sendNotice(ctx, g, order);
    } catch {
      problems++;
    }
  }
  // Fixed text and a count only.
  if (problems) console.error("Deposit balance pass skipped orders", problems);
  return due.length;
}

// For the cancellation team: what the buyer has paid on an order, read from
// Shopify at the moment of the call. See paidSoFar in index.js.
export async function paid(ctx, shop, order) {
  if (!/^[1-9]\d{0,23}$/.test(String(order))) throw Error("Invalid order");
  const id = String(order);
  const scoped = { ...ctx, shop, now: ctx.now ?? Date.now() };
  const g = ctx.shop === shop && ctx.g ? ctx.g : await ctx.offline(shop);
  const seen = await read(scoped, g, id);
  const tracked = row(scoped, id);
  if (!seen) {
    if (!tracked) return null;
    // We know this order exists and has a balance. A null answer means
    // Shopify will not let the app read it, never "nothing paid".
    unreadable(scoped, tracked);
    throw Error("Order unreadable");
  }
  const sums = figures(seen);
  const buyer = figures(seen, "presentmentMoney");
  // Let the worker pick up whatever changed, such as a cancellation.
  if (tracked) set(scoped, id, { dirty: 1 });
  return {
    orderId: id,
    currency: sums.currency,
    total: sums.total,
    paid: sums.paid,
    refunded: sums.refunded,
    net: money(held(sums)),
    owed: sums.owed,
    presentment: {
      currency: buyer.currency,
      total: buyer.total,
      paid: buyer.paid,
      refunded: buyer.refunded,
      net: money(held(buyer)),
      owed: buyer.owed,
    },
    cancelled: Boolean(seen.cancelledAt),
    deposit: Boolean(tracked),
    state: tracked?.state ?? null,
    pending: tracked?.state === "charging",
  };
}
