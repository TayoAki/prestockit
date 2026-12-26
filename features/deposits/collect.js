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
//   - An attempt whose outcome cannot be read is never sent again by the
//     worker. It ends in 'action' for a person to check.
//   - A new automatic attempt happens only after Shopify shows a failed
//     payment for the previous one.
//   - Every attempt starts with a fresh read: a cancelled or settled order
//     is never charged.
//   - An attempt is judged only by payments that did not exist when it was
//     sent. An older failure is never counted against a newer attempt.
//   - Nothing is charged before the date the buyer agreed to, by the worker
//     or by a person, and nothing is charged without a payment schedule.
//   - An order Shopify will not let the app read is kept and reported. Its
//     row and timeline are never deleted because of a failed read.
// Nothing about the buyer is stored: no email, name, address or order
// number. The buyer's address is read from Shopify when a notice is sent.
import { balanceDay, minor, money, termsInput } from "./plan.js";
import { notice } from "./strings.js";
import { cancelling } from "../cancellation/engine.js";
import { manageLink } from "../order-mail/manage.js";

export const maxAttempts = 4;
// Wait after the first, second and third failed attempt.
export const retryDelays = [1, 3, 5].map((days) => days * 86400000);
const confirmWindow = 6 * 3600000;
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
  `);
  // The payments that existed when the current attempt was sent.
  if (
    !db
      .prepare("PRAGMA table_info(deposits_orders)")
      .all()
      .some(({ name }) => name === "baseline")
  )
    db.exec("ALTER TABLE deposits_orders ADD COLUMN baseline TEXT");
}

export const orderState = `query DepositsOrder($id:ID!){order(id:$id){id cancelledAt totalPriceSet{shopMoney{amount currencyCode} presentmentMoney{amount currencyCode}} totalReceivedSet{shopMoney{amount} presentmentMoney{amount}} totalRefundedSet{shopMoney{amount} presentmentMoney{amount}} totalOutstandingSet{shopMoney{amount} presentmentMoney{amount}} paymentTerms{paymentSchedules(first:5){nodes{id dueAt completedAt}}} lineItems(first:100){nodes{currentQuantity sellingPlan{sellingPlanId}}} transactions(first:100){id kind status createdAt errorCode}}}`;
// Kept apart from the order read: it needs the payment mandate scope, and a
// missing scope must not stop the timeline from updating.
export const orderMandate = `query DepositsMandate($id:ID!){order(id:$id){paymentCollectionDetails{vaultedPaymentMethods{id}}}}`;
export const collectBalance = `mutation DepositsCollect($id:ID!,$mandateId:ID!,$idempotencyKey:String!,$paymentScheduleId:ID){orderCreateMandatePayment(id:$id,mandateId:$mandateId,idempotencyKey:$idempotencyKey,paymentScheduleId:$paymentScheduleId){job{id} paymentReferenceId userErrors{field message code}}}`;
// Read only at the moment a notice is sent. Never stored, never logged.
export const orderBuyer = `query DepositsBuyer($id:ID!){order(id:$id){name email customerLocale statusPageUrl totalOutstandingSet{presentmentMoney{amount currencyCode}}}}`;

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
function linesRemoved(current, order) {
  if (!current.plan) return false;
  const lines = (order.lineItems?.nodes ?? []).filter(
    (line) =>
      line?.sellingPlan?.sellingPlanId?.split("/").pop() === current.plan,
  );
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
function set(ctx, order, fields) {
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
async function read(ctx, g, order) {
  return (await g(orderState, { id: gid(order) })).order ?? null;
}
const paymentKinds = new Set(["SALE", "CAPTURE", "AUTHORIZATION"]);
const payments = (order) =>
  (order.transactions ?? []).filter((entry) => paymentKinds.has(entry.kind));
// The instalment Shopify still expects. Without one there is no balance the
// buyer agreed to have charged.
const openSchedule = (order) =>
  order.paymentTerms?.paymentSchedules?.nodes?.find(
    (entry) => !entry.completedAt,
  ) ?? null;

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
    } else if (minor(seen.owed) === 0n && current.state !== "paid") {
      // "collected" is our own charge. Anything else was paid elsewhere,
      // for example by the buyer from the order page.
      close("paid", "paid", {
        amount: seen.paid,
        by: current.state === "charging" ? "collected" : "other",
      });
    }
  });
  return Boolean(order.cancelledAt) || removed || minor(seen.owed) === 0n;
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
  const matched = (order.lineItems?.nodes ?? [])
    .map((line) => plans.get(line.sellingPlan?.sellingPlanId?.split("/").pop()))
    .filter(Boolean);
  if (!matched.length) return forget(ctx, id);
  const seen = figures(order);
  if (order.cancelledAt || minor(seen.owed) === 0n) return forget(ctx, id);
  // The plan's first terms are still being confirmed (the write may have
  // landed and its answer been lost). Decide once the plan row is settled.
  if (matched.some((plan) => !plan.terms)) return wait(60000);
  // A plan without a deposit (a discount only) has no balance to collect:
  // whatever is unpaid on such an order is not ours to charge.
  const plan = matched
    .map((entry) => ({
      ...entry,
      terms: termsInput.parse(JSON.parse(entry.terms)),
    }))
    .find(({ terms }) => terms.deposit.type !== "full");
  if (!plan) return forget(ctx, id);
  const { terms } = plan;
  const schedule = openSchedule(order);
  // The ship date may have moved since the terms were confirmed.
  const live = ctx.d.one(
    "SELECT eta FROM items WHERE shop=? AND plan=?",
    ctx.shop,
    plan.plan,
  );
  const planned = balanceDay(terms, live?.eta ?? plan.eta);
  const agreed =
    Date.parse(schedule?.dueAt) ||
    (planned && Date.parse(planned + "T12:00:00Z")) ||
    ctx.now;
  ctx.d.atomic(() => {
    set(ctx, id, {
      ...seen,
      plan: plan.plan,
      mode: terms.balance.mode,
      dirty: 0,
      agreed,
      due: agreed,
      schedule: schedule?.id ?? null,
      ...(schedule
        ? {
            state: "scheduled",
            next:
              current.fulfilled && terms.balance.mode === "fulfillment"
                ? 0
                : agreed,
          }
        : // A deposit order with no payment schedule in Shopify. It is
          // shown to the merchant and never charged by the app.
          { state: "action", reason: "no_schedule", next: 0 }),
    });
    event(ctx, id, "deposit", { amount: seen.paid });
    if (schedule) event(ctx, id, "scheduled", { due: agreed, owed: seen.owed });
    else event(ctx, id, "no_schedule", { owed: seen.owed });
  });
}

function queueNotice(ctx, order, kind, attempt) {
  set(ctx, order, { notice: kind, notice_n: attempt, notice_next: 0 });
}

// A payment Shopify shows as failed, or a request Shopify refused.
function failed(ctx, current, code) {
  const attempts = current.attempts;
  ctx.d.atomic(() => {
    if (attempts < maxAttempts) {
      const next =
        ctx.now + retryDelays[Math.min(attempts, retryDelays.length) - 1];
      set(ctx, current.order_id, { state: "failed", reason: code, next });
      event(ctx, current.order_id, "failed", {
        code,
        attempt: attempts,
        retry: next,
      });
      queueNotice(ctx, current.order_id, "failed", attempts);
    } else {
      set(ctx, current.order_id, {
        state: "action",
        reason: "retries_exhausted",
      });
      event(ctx, current.order_id, "failed", {
        code,
        attempt: attempts,
        final: true,
      });
      queueNotice(ctx, current.order_id, "final", attempts);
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

// One charge attempt. manual is a merchant's deliberate "collect now".
export async function charge(ctx, g, order, manual = false) {
  let current = row(ctx, order);
  if (
    !current ||
    !["scheduled", "failed", "action"].includes(current.state) ||
    current.reason === "refund_due"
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
  // A payment is still being processed, ours or the buyer's own. Sending
  // another one now could charge the buyer twice.
  if (payments(seen).some((entry) => entry.status === "PENDING")) {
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
  // Only the instalment Shopify shows as open is ever charged.
  const schedule = openSchedule(seen)?.id;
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
    // The app is not yet allowed to read payment mandates. Keep the order
    // where it is, say so on the timeline, and look again in an hour.
    set(ctx, order, {
      blocked: "missing_scope",
      ...(manual ? {} : { next: ctx.now + hour }),
    });
    return "missing_scope";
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
  const attempt = current.attempts + 1;
  ctx.d.atomic(() => {
    set(ctx, order, {
      state: "charging",
      reason: null,
      blocked: null,
      attempts: attempt,
      attempt_started: ctx.now,
      // What already existed. Only a payment that is not in this list can
      // be the result of this attempt.
      baseline: JSON.stringify(
        (seen.transactions ?? []).map((entry) => entry.id).filter(Boolean),
      ),
      schedule,
      next: ctx.now + 60000,
    });
    event(ctx, order, "attempt", { attempt, manual, owed: figures(seen).owed });
  });
  current = row(ctx, order);
  let result;
  try {
    result = (
      await g(collectBalance, {
        id: gid(order),
        mandateId: mandate,
        // Stable for this attempt, so Shopify also treats a duplicate
        // delivery of the same request as one payment.
        idempotencyKey:
          "prestockit-" + ctx.token.sign(["charge", ctx.shop, order, attempt]),
        paymentScheduleId: schedule,
      })
    ).orderCreateMandatePayment;
  } catch {
    // No proof either way. The next read decides. Never send it again.
    return "uncertain";
  }
  if (result?.userErrors?.length)
    return failed(
      ctx,
      current,
      errorCode(result.userErrors[0].code, "rejected"),
    );
  return "sent";
}

// Decide the outcome of the recorded attempt by reading the order.
export async function confirm(ctx, g, order) {
  const current = row(ctx, order);
  if (current?.state !== "charging") return "not_charging";
  const seen = await read(ctx, g, order);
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
  const message = notice(current.notice, {
    manage,
    locale: buyer.customerLocale,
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

// Refresh after a webhook said the order changed.
async function refresh(ctx, g, current) {
  const seen = await read(ctx, g, current.order_id);
  if (!seen) return unreadable(ctx, current);
  settle(ctx, current, seen);
}

// One bounded pass for one shop. A failing order is skipped until the next
// pass and never stops the others.
export async function collectDue(ctx, g) {
  // An unreadable order is read again once an hour, and a cancelled order
  // that still holds money every six hours, instead of on every pass.
  const due = ctx.d.all(
    `SELECT order_id FROM deposits_orders WHERE shop=? AND (
       dirty=1
       OR (blocked='order_unreadable' AND checked<=?)
       OR (coalesce(blocked,'')<>'order_unreadable' AND (
         (state IN('new','scheduled','failed','charging') AND next<=?)
         OR (state='action' AND reason='refund_due' AND checked<=?)))
       OR (notice IS NOT NULL AND notice_next<=?))
     ORDER BY checked,order_id LIMIT ?`,
    ctx.shop,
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
