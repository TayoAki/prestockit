// A changed balance date, carried to the orders that were already placed.
//
// Changing the date on the plan (apply.js) only changes what new buyers
// agree to. For an existing order with an unpaid balance this module
//   1. moves the due date on the Shopify order's payment terms
//      (paymentTermsUpdate), so the buyer's order page shows the new date,
//   2. tells the buyer once, by email, in their language, and
//   3. only then lets the app charge on the new date when that date is
//      EARLIER than the one the buyer knew.
//
// Rules, in the style of collect.js:
//   - One order at a time, a few per worker pass. Everything is resumable:
//     the state of each order's move is on its row (move_* columns).
//   - The write is recorded ('writing', with the time) before it is sent,
//     and its result is decided only by reading the order afterwards.
//   - A write whose result is unknown is never sent again by the worker. It
//     is read until Shopify shows the new date or, after a quiet period,
//     ends as a failure a person can retry. A retry starts with a fresh
//     read, and writes only when Shopify still shows another date.
//   - A later date postpones the app's charge at once (apply.js): that is
//     always safe. An earlier date never moves the app's charge until the
//     buyer has been told, and only when the new date is at least seven
//     days away at that moment. Otherwise the order keeps its date.
//   - An order with a pending buyer cancellation is left alone until the
//     cancellation is settled: nothing is written, nobody is told and no
//     charge is brought forward.
//   - Only an order that is still 'scheduled' moves. A failed, charging,
//     paid or cancelled order keeps what it has.
// Nothing about the buyer is stored. The address is read from Shopify for
// the one message and is not kept.
//
// Shapes from the Admin GraphQL reference 2026-10 (not yet run against a
// store, see docs/verification/deposits.md section 11):
// paymentTermsUpdate(input: PaymentTermsUpdateInput!) with
// { paymentTermsId, paymentTermsAttributes: { paymentTermsTemplateId,
// paymentSchedules: [{ dueAt }] } }, payload { paymentTerms, userErrors
// { field message code } }. It needs the write_payment_terms scope and
// replaces the payment schedule, so the schedule ID can change.
// paymentTermsTemplates(paymentTermsType: FIXED) lists the template a fixed
// due date needs.
import { minor } from "./plan.js";
import { dateNotice } from "./strings.js";
import { cancelling } from "../cancellation/engine.js";
import { manageLink } from "../order-mail/manage.js";

export const noticeDays = 7;
const notice = noticeDays * 86400000;
const settleWindow = 300000;
const batch = 5;

export const orderTerms = `query DepositsTerms($id:ID!){order(id:$id){id cancelledAt totalOutstandingSet{shopMoney{amount}} paymentTerms{id paymentTermsType paymentSchedules(first:5){nodes{id dueAt completedAt}}}}}`;
export const fixedTemplates = `query DepositsTemplates{paymentTermsTemplates(paymentTermsType:FIXED){id paymentTermsType}}`;
export const moveDue = `mutation DepositsDue($input:PaymentTermsUpdateInput!){paymentTermsUpdate(input:$input){paymentTerms{id} userErrors{field message code}}}`;
// Read only at the moment the buyer is told. Never stored, never logged.
export const moveBuyer = `query DepositsMoveBuyer($id:ID!){order(id:$id){name email customerLocale statusPageUrl cancelledAt totalOutstandingSet{presentmentMoney{amount currencyCode}}}}`;

// Shopify may store the due date at another time of day than the one sent.
// Balance dates are whole days, so two different dates are a day apart.
const same = (a, b) => Math.abs(a - b) < 86400000;
const gid = (order) => "gid://shopify/Order/" + order;
const row = (ctx, order) =>
  ctx.d.one(
    "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
    ctx.shop,
    order,
  );
function set(ctx, order, values) {
  const names = Object.keys(values);
  ctx.d.run(
    "UPDATE deposits_orders SET " +
      names.map((name) => name + "=?").join(",") +
      ",updated=? WHERE shop=? AND order_id=?",
    ...names.map((name) => values[name]),
    ctx.now,
    ctx.shop,
    order,
  );
}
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

// True when a move of open orders to this date has to be refused: some
// buyer would be charged earlier than they know, with less than seven
// days' notice. apply.js asks before it changes anything.
export function shortNotice(ctx, plan, at) {
  if (at >= ctx.now + notice) return false;
  return Boolean(
    ctx.d.one(
      "SELECT 1 FROM deposits_orders WHERE shop=? AND plan=? AND state='scheduled' AND agreed>?",
      ctx.shop,
      plan,
      at,
    ),
  );
}

// Called by apply.js, inside its transaction, for each open order of a
// plan whose new balance date Shopify has confirmed. Records only.
export function queueMove(ctx, order, at) {
  // Already on its way to this date, or there.
  if (
    order.move_target === at &&
    !["failed", "skipped"].includes(order.move_state)
  )
    return;
  // The buyer already knows this date and no move was ever started. When
  // one was, Shopify may show its date: the worker reads and decides.
  if (at === order.agreed && order.move_target == null) return;
  // An earlier write may still be on its way. Let it settle first.
  const wait =
    order.move_state === "writing"
      ? (order.move_sent ?? ctx.now) + settleWindow
      : 0;
  ctx.d.run(
    `UPDATE deposits_orders SET move_target=?,move_state='queued',move_reason=NULL,
       move_from=?,move_sent=NULL,move_next=?,move_told=NULL,move_change=?
     WHERE shop=? AND order_id=?`,
    at,
    order.agreed,
    wait,
    ctx.now,
    ctx.shop,
    order.order_id,
  );
}

const open = (order) =>
  order?.paymentTerms?.paymentSchedules?.nodes?.find(
    (entry) => !entry.completedAt,
  ) ?? null;
// The order's payment terms as Shopify shows them now.
//   { gone } | { closed } | { denied } | { terms, schedule, dueAt }
async function read(g, order) {
  let seen;
  try {
    seen = (await g(orderTerms, { id: gid(order) })).order;
  } catch (error) {
    if (error?.name !== "ShopifyScopeDenied") throw error;
    return { denied: true };
  }
  if (!seen) return { gone: true };
  if (
    seen.cancelledAt ||
    !((minor(seen.totalOutstandingSet?.shopMoney?.amount) ?? 0n) > 0n)
  )
    return { closed: true };
  const schedule = open(seen);
  return {
    terms: seen.paymentTerms?.id ?? null,
    fixed: seen.paymentTerms?.paymentTermsType === "FIXED",
    schedule: schedule?.id ?? null,
    dueAt: Date.parse(schedule?.dueAt),
  };
}

function finish(ctx, current, state, reason, extra = {}) {
  ctx.d.atomic(() => {
    // Erased meanwhile: nothing to record.
    if (!row(ctx, current.order_id)) return;
    set(ctx, current.order_id, {
      move_state: state,
      move_reason: reason,
      ...extra,
    });
    event(ctx, current.order_id, "due_" + state, {
      due: current.move_target,
      reason,
    });
  });
  return state;
}
const later = (ctx, current, delay) => {
  set(ctx, current.order_id, { move_next: ctx.now + delay });
  return "waiting";
};

// Shopify shows the new date. A later date is now what the buyer sees, so
// it becomes the date nothing is charged before. An earlier date changes
// nothing in the app until the buyer has been told.
function confirmed(ctx, current, seen) {
  const earlier = current.move_target < current.agreed;
  ctx.d.atomic(() => {
    set(ctx, current.order_id, {
      move_state: "confirmed",
      move_reason: null,
      move_next: 0,
      ...(seen.schedule ? { schedule: seen.schedule } : {}),
      ...(earlier ? {} : { agreed: current.move_target }),
    });
    event(ctx, current.order_id, "due_moved", { due: current.move_target });
  });
  return "confirmed";
}

async function write(ctx, g, current, seen, templates) {
  const order = current.order_id;
  if (!seen.fixed || !seen.terms || !seen.schedule)
    return finish(ctx, current, "failed", "no_schedule");
  let template;
  try {
    template = await templates();
  } catch (error) {
    if (error?.name !== "ShopifyScopeDenied") throw error;
    return finish(ctx, current, "failed", "missing_scope");
  }
  if (!template) return finish(ctx, current, "failed", "no_template");
  // Compare-and-set: the reads above awaited Shopify. Only a caller that
  // still finds the move as it read it records the intent and writes.
  let claimed = false;
  ctx.d.atomic(() => {
    const latest = row(ctx, order);
    if (
      latest?.state !== "scheduled" ||
      latest.move_state !== "queued" ||
      latest.move_target !== current.move_target ||
      cancelling(ctx.d, ctx.shop, order)
    )
      return;
    claimed = true;
    set(ctx, order, {
      move_state: "writing",
      move_sent: ctx.now,
      move_next: ctx.now + 60000,
    });
    event(ctx, order, "due_write", { due: current.move_target });
  });
  if (!claimed) return "waiting";
  let result;
  try {
    result = (
      await g(moveDue, {
        input: {
          paymentTermsId: seen.terms,
          paymentTermsAttributes: {
            paymentTermsTemplateId: template,
            paymentSchedules: [
              { dueAt: new Date(current.move_target).toISOString() },
            ],
          },
        },
      })
    ).paymentTermsUpdate;
  } catch (error) {
    // Shopify refused the request for want of a scope: nothing was written.
    if (error?.name === "ShopifyScopeDenied")
      return finish(ctx, current, "failed", "missing_scope");
    // No proof either way. The next pass decides by reading.
    return "uncertain";
  }
  if (result?.userErrors?.length)
    return finish(ctx, current, "failed", "rejected");
  // Accepted. Still decided by reading the order back.
  const after = await read(g, order);
  const latest = row(ctx, order);
  if (latest?.move_state !== "writing") return "waiting";
  return same(after.dueAt, latest.move_target)
    ? confirmed(ctx, latest, after)
    : "uncertain";
}

// The buyer is told once per change. The key carries the order, the date
// and the plan change, so a repeat can only be the same message.
async function tell(ctx, g, current) {
  const order = current.order_id;
  const earlier = current.move_target < current.agreed;
  const buyer = (await g(moveBuyer, { id: gid(order) })).order;
  ctx.v.audit(ctx.shop, "deposit_balance_date_notice", "worker");
  const owed = buyer?.totalOutstandingSet?.presentmentMoney;
  if (buyer && (buyer.cancelledAt || !((minor(owed?.amount) ?? 0n) > 0n))) {
    set(ctx, order, { dirty: 1 });
    return finish(ctx, current, "skipped", "not_open");
  }
  // Without the buyer, an earlier date is never charged.
  const untold = (told) =>
    earlier
      ? finish(ctx, current, "failed", "buyer_not_told", { move_told: told })
      : finish(ctx, current, "done", "buyer_not_told", { move_told: told });
  if (!buyer?.email || !buyer.statusPageUrl || !owed?.currencyCode)
    return untold("none");
  const manage = await manageLink(
    { d: ctx.d, v: ctx.v, env: ctx.env },
    ctx.shop,
    order,
  );
  const message = dateNotice({
    manage,
    locale: buyer.customerLocale,
    name: buyer.name,
    date: current.move_target,
    previous: current.move_from,
    amount: owed.amount,
    currency: owed.currencyCode,
    url: buyer.statusPageUrl,
  });
  const status = await ctx.mail.send(ctx.shop, {
    key:
      "due." +
      ctx.token.sign([
        "due",
        ctx.shop,
        order,
        current.move_target,
        current.move_change,
      ]),
    to: buyer.email,
    ...message,
  });
  if (status === "retry" || status === "uncertain")
    return later(ctx, current, 600000);
  if (status !== "accepted") return untold("failed");
  if (!earlier) {
    ctx.d.atomic(() => {
      set(ctx, order, { move_state: "done", move_told: "sent" });
      event(ctx, order, "due_told", { due: current.move_target });
    });
    return "done";
  }
  // The buyer knows the earlier date now. Bring the charge forward only
  // when the order is still open, nobody is cancelling it and the notice
  // is still at least seven days.
  let moved = false;
  ctx.d.atomic(() => {
    const latest = row(ctx, order);
    if (
      latest?.state !== "scheduled" ||
      latest.move_target !== current.move_target ||
      cancelling(ctx.d, ctx.shop, order) ||
      current.move_target < ctx.now + notice
    )
      return;
    moved = true;
    set(ctx, order, {
      move_state: "done",
      move_told: "sent",
      agreed: current.move_target,
      due: current.move_target,
      next: current.move_target,
    });
    event(ctx, order, "due_told", { due: current.move_target });
    event(ctx, order, "moved", {
      due: current.move_target,
      cause: "balance_date",
    });
  });
  return moved
    ? "done"
    : finish(ctx, current, "skipped", "short_notice", { move_told: "sent" });
}

// One step for one order. Returns what happened, for the tests.
export async function step(ctx, g, order, templates) {
  const current = row(ctx, order);
  if (!["queued", "writing", "confirmed"].includes(current?.move_state))
    return "none";
  if (current.state !== "scheduled")
    return finish(ctx, current, "skipped", "not_open");
  // A buyer is cancelling this order. Wait for that to be settled.
  if (cancelling(ctx.d, ctx.shop, order)) return later(ctx, current, 600000);
  const earlier = current.move_target < current.agreed;
  if (earlier && current.move_target < ctx.now + notice)
    return finish(ctx, current, "skipped", "short_notice");
  if (current.move_state === "confirmed") return tell(ctx, g, current);
  const seen = await read(g, order);
  if (seen.denied) return finish(ctx, current, "failed", "missing_scope");
  if (seen.gone) return finish(ctx, current, "failed", "unreadable");
  if (seen.closed) {
    set(ctx, order, { dirty: 1 });
    return finish(ctx, current, "skipped", "not_open");
  }
  if (same(seen.dueAt, current.move_target)) {
    // Shopify already shows the date and the buyer already knew it.
    if (
      current.move_state === "queued" &&
      current.agreed === current.move_target
    ) {
      set(ctx, order, { move_state: "done", move_reason: "unchanged" });
      return "done";
    }
    return confirmed(ctx, current, seen);
  }
  if (current.move_state === "queued")
    return write(ctx, g, current, seen, templates);
  // Sent, and Shopify still shows another date.
  if (ctx.now - current.move_sent > settleWindow)
    return finish(ctx, current, "failed", "unconfirmed");
  return later(ctx, current, 60000);
}

// One bounded pass for one shop.
export async function moveOrders(ctx, g) {
  const due = ctx.d.all(
    `SELECT order_id FROM deposits_orders WHERE shop=?
       AND move_state IN('queued','writing','confirmed') AND move_next<=?
     ORDER BY move_next,order_id LIMIT ?`,
    ctx.shop,
    ctx.now,
    batch,
  );
  // The fixed-date template is the same for every order of a shop.
  let template;
  const templates = async () =>
    (template ??=
      (await g(fixedTemplates)).paymentTermsTemplates?.find(
        (entry) => typeof entry?.id === "string" && entry.id,
      )?.id ?? null);
  let problems = 0;
  for (const { order_id: order } of due) {
    try {
      await step(ctx, g, order, templates);
    } catch {
      problems++;
      // Look again later, so one unreadable order never holds up the rest.
      ctx.d.run(
        "UPDATE deposits_orders SET move_next=? WHERE shop=? AND order_id=?",
        ctx.now + 300000,
        ctx.shop,
        order,
      );
    }
  }
  if (problems) console.error("Deposit date pass skipped orders", problems);
  return due.length;
}

// A person asks again for the orders of a plan whose move failed, as long
// as the plan still has that date. Each starts over with a fresh read.
export function retryMoves(ctx, plan, at) {
  return ctx.d.run(
    `UPDATE deposits_orders SET move_state='queued',move_reason=NULL,move_sent=NULL,move_next=0
     WHERE shop=? AND plan=? AND state='scheduled' AND move_state='failed'
       AND move_target=? AND coalesce(move_told,'')<>'sent'`,
    ctx.shop,
    plan,
    at,
  ).changes;
}

// Progress of the latest date change of each plan, for the panel.
export function progress(ctx) {
  const plans = {};
  for (const entry of ctx.d.all(
    `SELECT o.plan,o.move_state state,o.move_reason reason,o.move_told told,count(*) n
     FROM deposits_orders o WHERE o.shop=?1 AND o.move_target IS NOT NULL
       AND o.move_change=(SELECT max(move_change) FROM deposits_orders
         WHERE shop=?1 AND plan=o.plan)
     GROUP BY 1,2,3,4`,
    ctx.shop,
  )) {
    const view = (plans[entry.plan] ??= {
      total: 0,
      waiting: 0,
      moved: 0,
      told: 0,
      failed: 0,
      skipped: 0,
      reasons: {},
    });
    view.total += entry.n;
    if (["queued", "writing"].includes(entry.state)) view.waiting += entry.n;
    if (["confirmed", "done"].includes(entry.state)) view.moved += entry.n;
    if (entry.told === "sent") view.told += entry.n;
    const stopped =
      entry.state === "failed" ||
      entry.state === "skipped" ||
      (entry.state === "done" && entry.reason === "buyer_not_told");
    if (entry.state === "skipped") view.skipped += entry.n;
    else if (stopped) view.failed += entry.n;
    if (stopped)
      view.reasons[entry.reason] = (view.reasons[entry.reason] ?? 0) + entry.n;
  }
  return plans;
}
