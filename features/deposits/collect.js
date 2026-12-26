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
// Nothing about the buyer is stored: no email, name, address or order
// number. The buyer's address is read from Shopify when a notice is sent.
import { balanceDay, minor, money, termsInput } from "./plan.js";
import { notice } from "./strings.js";

export const maxAttempts = 4;
// Wait after the first, second and third failed attempt.
export const retryDelays = [1, 3, 5].map((days) => days * 86400000);
const confirmWindow = 6 * 3600000;
const batch = 10;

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
      attempts INTEGER NOT NULL DEFAULT 0,attempt_started INTEGER,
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
}

export const orderState = `query DepositsOrder($id:ID!){order(id:$id){id cancelledAt totalPriceSet{shopMoney{amount currencyCode}} totalReceivedSet{shopMoney{amount}} totalRefundedSet{shopMoney{amount}} totalOutstandingSet{shopMoney{amount}} paymentTerms{paymentSchedules(first:5){nodes{id dueAt completedAt}}} lineItems(first:100){nodes{sellingPlan{sellingPlanId}}} transactions(first:100){kind status createdAt errorCode}}}`;
// Kept apart from the order read: it needs the payment mandate scope, and a
// missing scope must not stop the timeline from updating.
export const orderMandate = `query DepositsMandate($id:ID!){order(id:$id){paymentCollectionDetails{vaultedPaymentMethods{id}}}}`;
export const collectBalance = `mutation DepositsCollect($id:ID!,$mandateId:ID!,$idempotencyKey:String!,$paymentScheduleId:ID){orderCreateMandatePayment(id:$id,mandateId:$mandateId,idempotencyKey:$idempotencyKey,paymentScheduleId:$paymentScheduleId){job{id} paymentReferenceId userErrors{field message code}}}`;
// Read only at the moment a notice is sent. Never stored, never logged.
export const orderBuyer = `query DepositsBuyer($id:ID!){order(id:$id){name email customerLocale statusPageUrl totalOutstandingSet{presentmentMoney{amount currencyCode}}}}`;

const gid = (order) => "gid://shopify/Order/" + order;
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

const sum = (set) => money(minor(set?.shopMoney?.amount) ?? 0n);
function figures(order) {
  return {
    currency: order.totalPriceSet?.shopMoney?.currencyCode ?? null,
    total: sum(order.totalPriceSet),
    paid: sum(order.totalReceivedSet),
    refunded: sum(order.totalRefundedSet),
    owed: sum(order.totalOutstandingSet),
  };
}
async function read(ctx, g, order) {
  return (await g(orderState, { id: gid(order) })).order ?? null;
}

// Save what Shopify says now. Returns true when nothing is left to collect.
function settle(ctx, current, order) {
  const seen = figures(order);
  ctx.d.atomic(() => {
    set(ctx, current.order_id, { ...seen, dirty: 0 });
    if (order.cancelledAt) {
      if (current.state !== "cancelled") {
        set(ctx, current.order_id, {
          state: "cancelled",
          reason: null,
          notice: null,
          closed: ctx.now,
        });
        event(ctx, current.order_id, "cancelled", { paid: seen.paid });
      }
    } else if (minor(seen.owed) === 0n && current.state !== "paid") {
      set(ctx, current.order_id, {
        state: "paid",
        reason: null,
        notice: null,
        closed: ctx.now,
      });
      // "collected" is our own charge. Anything else was paid elsewhere,
      // for example by the buyer from the order page.
      event(ctx, current.order_id, "paid", {
        amount: seen.paid,
        by: current.state === "charging" ? "collected" : "other",
      });
    }
  });
  return Boolean(order.cancelledAt) || minor(seen.owed) === 0n;
}

const depositPlans = (ctx) =>
  new Map(
    ctx.d
      .all(
        "SELECT plan,terms,eta FROM deposits_plans WHERE shop=? AND terms IS NOT NULL",
        ctx.shop,
      )
      .map((plan) => [plan.plan, plan]),
  );

// First look at an order reported by a webhook. Orders without one of this
// shop's deposit plans, and orders with nothing left to pay, are dropped.
export async function intake(ctx, g, current) {
  const order = await read(ctx, g, current.order_id);
  const plans = depositPlans(ctx);
  const plan = order?.lineItems?.nodes
    ?.map((line) => line.sellingPlan?.sellingPlanId?.split("/").pop())
    .map((id) => plans.get(id))
    .find(Boolean);
  if (!plan) return forget(ctx, current.order_id);
  const terms = termsInput.parse(JSON.parse(plan.terms));
  const seen = figures(order);
  if (order.cancelledAt || minor(seen.owed) === 0n)
    return forget(ctx, current.order_id);
  const schedule = order.paymentTerms?.paymentSchedules?.nodes?.find(
    (entry) => !entry.completedAt,
  );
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
    set(ctx, current.order_id, {
      ...seen,
      plan: plan.plan,
      mode: terms.balance?.mode ?? "date",
      state: "scheduled",
      dirty: 0,
      agreed,
      due: agreed,
      next:
        current.fulfilled && terms.balance?.mode === "fulfillment" ? 0 : agreed,
      schedule: schedule?.id ?? null,
    });
    event(ctx, current.order_id, "deposit", { amount: seen.paid });
    event(ctx, current.order_id, "scheduled", { due: agreed, owed: seen.owed });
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

// One charge attempt. manual is a merchant's deliberate "collect now".
export async function charge(ctx, g, order, manual = false) {
  let current = row(ctx, order);
  if (!current || !["scheduled", "failed", "action"].includes(current.state))
    return "not_collectable";
  const seen = await read(ctx, g, order);
  if (!seen) {
    forget(ctx, order);
    return "gone";
  }
  if (settle(ctx, current, seen)) return row(ctx, order).state;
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
      ...(manual ? {} : { next: ctx.now + 3600000 }),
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
        paymentScheduleId: current.schedule,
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

const paymentKinds = new Set(["SALE", "CAPTURE", "AUTHORIZATION"]);
// Decide the outcome of the recorded attempt by reading the order.
export async function confirm(ctx, g, order) {
  const current = row(ctx, order);
  if (current?.state !== "charging") return "not_charging";
  const seen = await read(ctx, g, order);
  if (!seen) {
    forget(ctx, order);
    return "gone";
  }
  if (settle(ctx, current, seen)) return row(ctx, order).state;
  const recent = (seen.transactions ?? []).filter(
    (entry) =>
      paymentKinds.has(entry.kind) &&
      Date.parse(entry.createdAt) >= current.attempt_started - 120000,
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
  const message = notice(current.notice, {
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
  if (!seen) return forget(ctx, current.order_id);
  settle(ctx, current, seen);
}

// One bounded pass for one shop. A failing order is skipped until the next
// pass and never stops the others.
export async function collectDue(ctx, g) {
  const due = ctx.d.all(
    `SELECT order_id FROM deposits_orders WHERE shop=? AND (
       state='new' OR dirty=1
       OR (state IN('scheduled','failed','charging') AND next<=?)
       OR (notice IS NOT NULL AND notice_next<=?))
     ORDER BY checked,order_id LIMIT ?`,
    ctx.shop,
    ctx.now,
    ctx.now,
    batch,
  );
  let problems = 0;
  for (const { order_id: order } of due) {
    ctx.d.run(
      "UPDATE deposits_orders SET checked=? WHERE shop=? AND order_id=?",
      ctx.now,
      ctx.shop,
      order,
    );
    try {
      let current = row(ctx, order);
      if (current.state === "new") await intake(ctx, g, current);
      else if (current.state === "charging") {
        if (current.next <= ctx.now || current.dirty)
          await confirm(ctx, g, order);
      } else if (current.dirty) await refresh(ctx, g, current);
      current = row(ctx, order);
      if (
        current &&
        ["scheduled", "failed"].includes(current.state) &&
        current.next <= ctx.now
      )
        await charge(ctx, g, order);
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
  const scoped = { ...ctx, shop, now: ctx.now ?? Date.now() };
  const g = ctx.shop === shop && ctx.g ? ctx.g : await ctx.offline(shop);
  const seen = await read(scoped, g, String(order));
  if (!seen) return null;
  const sums = figures(seen);
  const tracked = row(scoped, String(order));
  // Let the worker pick up whatever changed, such as a cancellation.
  if (tracked) set(scoped, String(order), { dirty: 1 });
  const net = minor(sums.paid) - minor(sums.refunded);
  return {
    orderId: String(order),
    currency: sums.currency,
    total: sums.total,
    paid: sums.paid,
    refunded: sums.refunded,
    net: money(net > 0n ? net : 0n),
    owed: sums.owed,
    cancelled: Boolean(seen.cancelledAt),
    deposit: Boolean(tracked),
    state: tracked?.state ?? null,
  };
}
