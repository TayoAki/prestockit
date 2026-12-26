// A refund of one preorder line that the merchant starts, without cancelling
// anything (features/fulfillment, parity row 34). The items stay on the order
// and still ship; the buyer gets the line's amount back on the original
// payment methods and Shopify's refund notification.
//
// The discipline is the cancellation engine's (engine.js):
//   - every decision comes from one fresh read of the order;
//   - the request, its idempotency key, the exact refundCreate input and the
//     refund total seen on the order are stored before anything is sent;
//   - refundCreate carries Shopify's @idempotent key, so the only request
//     that is ever repeated is the identical one, which cannot refund twice;
//   - the refund exists once a read shows the order's refund transactions
//     grew by the amount, and counts as arrived only when successful
//     transactions alone cover it: a refund the gateway has not resolved
//     (PENDING, AWAITING_RESPONSE, UNKNOWN) reserves its amount and proves
//     nothing. Without proof the request ends in review;
//   - one refund per order line through the app. Only a request that
//     certainly changed nothing ("failed") can be replaced by a new one.
//
// API shapes (Admin GraphQL 2026-10): mutations/refundCreate and
// input-objects/RefundInput. A refund with `transactions` and no
// `refundLineItems` returns money and leaves the line items as they are.
import { randomUUID } from "node:crypto";
import { collecting } from "../deposits/collect.js";
import {
  amount,
  cancelling,
  credited,
  decimal,
  lineValue,
  ownedPlan,
  planRefund,
  positive,
  queries,
  readOrder,
  refunding,
  refunds,
  refused,
  units,
  unsettledRefunds,
} from "./engine.js";

const minute = 60000;
const retryWindow = 30 * minute;
const checkWindow = 24 * 60 * minute;
const attempts = 3;
const note = "Refunded by the merchant through PreStockIt";

export function migrateRefunds(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cancellation_refunds(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      line TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','done','failed','review')),
      reason TEXT,
      amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      refunded_before TEXT NOT NULL,
      refund_state TEXT NOT NULL DEFAULT 'pending' CHECK(refund_state IN('pending','verified')),
      refund_key TEXT NOT NULL,
      refund_plan TEXT NOT NULL CHECK(json_valid(refund_plan)),
      attempts INTEGER NOT NULL DEFAULT 1,
      recheck INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      sent INTEGER NOT NULL,
      checked INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,order_id,line));
    CREATE INDEX IF NOT EXISTS cancellation_refunds_work ON cancellation_refunds(shop,state,checked);
  `);
}

const find = (d, shop, orderId, line) =>
  d.one(
    "SELECT * FROM cancellation_refunds WHERE shop=? AND order_id=? AND line=?",
    shop,
    orderId,
    line,
  );
function set(d, row, fields, now = Date.now()) {
  const names = Object.keys(fields);
  d.run(
    `UPDATE cancellation_refunds SET ${names.map((name) => name + "=?,").join("")}updated=?,checked=?,recheck=0 WHERE shop=? AND order_id=? AND line=? AND id=?`,
    ...names.map((name) => fields[name]),
    now,
    now,
    row.shop,
    row.order_id,
    row.line,
    row.id,
  );
  return find(d, row.shop, row.order_id, row.line);
}

// What the merchant is told about one request.
//   refunded        the refund is on the order
//   refund_pending  Shopify created it, the order does not show it yet
//   in_progress     sent, no answer yet: it is confirmed by reading
//   needs_review    could not be confirmed: check the order in Shopify
//   not_completed   certainly nothing was refunded
export const refundStatus = (row) =>
  row.state === "pending"
    ? "in_progress"
    : row.state === "failed"
      ? "not_completed"
      : row.state === "review"
        ? "needs_review"
        : row.refund_state === "verified"
          ? "refunded"
          : "refund_pending";

const tail = (gid) => String(gid ?? "").replace(/^.*\//, "");
// Money on the order that a refund can still return: received, minus
// refunded, minus refunds the gateway may still complete.
const available = (order) =>
  positive(amount(order.netPaymentSet) - refunds(order, unsettledRefunds));

// Decide from one fresh read which preorder lines can be refunded.
//   { state: "ok" | "ineligible", reason?, currencyCode,
//     lines: [{ line, title, quantity, amount, state, reason? }] }
// A line's state is "ok", a refundStatus() word for a request that exists,
// or "ineligible" with a reason.
export function assessRefunds(d, env, shop, orderId, order) {
  const none = (reason, currencyCode = "XXX") => ({
    state: "ineligible",
    reason,
    currencyCode,
    lines: [],
  });
  if (!order) return none("not_found");
  const currencyCode = order.presentmentCurrencyCode;
  let reason = null;
  if (order.cancelledAt) reason = "cancelled";
  else if (order.incomplete) reason = "unavailable";
  // As for a cancellation: outside production only test orders may be
  // changed, so a staging deployment can never refund a real payment.
  else if (env.NODE_ENV !== "production" && !order.test) reason = "unavailable";
  // The amount paid is not settled while a cancellation, a balance charge
  // or another refund of this order is in flight.
  else if (
    cancelling(d, shop, orderId) ||
    collecting(d, shop, orderId) ||
    refunding(d, shop, orderId)
  )
    reason = "try_again";
  const free = available(order);
  const lines = [];
  for (const line of order.lines) {
    if (!(line.currentQuantity > 0) || !ownedPlan(d, shop, line)) continue;
    const id = tail(line.id);
    const value = lineValue(order, line);
    const row = find(d, shop, orderId, id);
    const entry = {
      line: id,
      title: String(line.name ?? ""),
      quantity: line.currentQuantity,
      amount: decimal(value),
    };
    if (row && row.state !== "failed")
      lines.push({ ...entry, amount: row.amount, state: refundStatus(row) });
    else if (reason) lines.push({ ...entry, state: "ineligible", reason });
    else if (value <= 0n)
      lines.push({ ...entry, state: "ineligible", reason: "nothing_paid" });
    // Only the full line amount is refunded here. An order that has not
    // received that much (a deposit, an unpaid order, earlier refunds) is
    // left to Shopify admin, where the merchant chooses the amount.
    else if (free < value)
      lines.push({ ...entry, state: "ineligible", reason: "not_paid" });
    else if (planRefund(order, value).planned !== value)
      lines.push({
        ...entry,
        state: "ineligible",
        reason: "refund_unavailable",
      });
    else lines.push({ ...entry, state: "ok" });
  }
  if (!lines.length) return none(reason ?? "no_preorder", currencyCode);
  return { state: "ok", currencyCode, lines };
}

const answer = (row) => ({
  state: refundStatus(row),
  ...(row.reason ? { reason: row.reason } : {}),
  amount: row.amount,
  currencyCode: row.currency,
});

// What this read shows of the refund, as in the engine's refundEvidence:
// "verified" when successful refund transactions alone reach the total seen
// before plus this amount, "pending" when the order's credits grew by the
// amount but the gateway has not resolved them all, null when it is not on
// the order.
function evidence(row, order) {
  const target = units(row.refunded_before) + units(row.amount);
  if (refunds(order, ["SUCCESS"]) >= target) return "verified";
  return credited(order) >= target ? "pending" : null;
}

async function send(ctx, row, g) {
  const { d } = ctx;
  // Only the first request can be called "not run" from its answer. A
  // repeat says nothing about the request before it.
  const first = row.attempts === 1;
  let result;
  try {
    result = (
      await g(queries.refund(row.refund_key), {
        input: JSON.parse(row.refund_plan),
      })
    )?.refundCreate;
  } catch (error) {
    if (first && refused(error))
      return set(d, row, { state: "failed", reason: "try_again" });
    // Unknown outcome. The intent stays recorded. The next pass reads first
    // and may then repeat the identical request with the same key.
    return row;
  }
  if (result?.userErrors?.length || !result?.refund?.id) {
    // Shopify answered and created nothing.
    if (first) return set(d, row, { state: "failed", reason: "refused" });
    if (row.attempts >= attempts)
      return set(d, row, { state: "review", reason: "refund_refused" });
    return row;
  }
  // Shopify created the refund. Recorded before the confirming read, so a
  // failed read can never lead to another request.
  row = set(d, row, { state: "done", refund_state: "pending" });
  try {
    const order = await readOrder(g, row.order_id);
    if (order && evidence(row, order) === "verified")
      row = set(d, row, { refund_state: "verified" });
  } catch {
    // The worker verifies on a later pass.
  }
  return row;
}

// Bring one request in line with Shopify by reading. Returns the fresh row.
export async function reconcileRefund(ctx, row, g) {
  const { d } = ctx;
  const now = Date.now();
  if (row.state === "done" && row.refund_state !== "pending") return row;
  if (row.state !== "pending" && row.state !== "done") return row;
  const order = await readOrder(g, row.order_id);
  const seen = order ? evidence(row, order) : null;
  if (seen === "verified")
    return set(d, row, { state: "done", refund_state: "verified" });
  if (seen === "pending" && row.state === "pending") {
    // The refund is on the order and the gateway has not resolved it. It is
    // never requested again; the arrival is confirmed on a later pass.
    return set(d, row, { state: "done", refund_state: "pending" });
  }
  if (row.state === "done") {
    if (now - row.created > checkWindow)
      return set(d, row, { state: "review", reason: "refund_unverified" });
    return set(d, row, {});
  }
  if (row.attempts >= attempts || now - row.created > retryWindow)
    return set(d, row, { state: "review", reason: "refund_unconfirmed" });
  if (!order || now - row.sent < minute) return set(d, row, {});
  row = set(d, row, { attempts: row.attempts + 1, sent: now });
  return send(ctx, row, g);
}

// Call inside the shop's lock, with the reader that should make the refund
// (the staff member's token, so Shopify applies their permissions).
// options.expect: the amount shown to the merchant before confirming. When
// the fresh read decides another amount, nothing is sent.
// Returns { state, reason?, amount?, currencyCode? }: a refundStatus() word,
// or "ineligible" with a reason when nothing was started.
export async function refundLine(ctx, shop, orderId, line, source, g, options) {
  const { d, env } = ctx;
  let row = find(d, shop, orderId, line);
  if (row?.state === "pending") row = await reconcileRefund(ctx, row, g);
  if (row && row.state !== "failed") return answer(row);
  const order = await readOrder(g, orderId);
  const verdict = assessRefunds(d, env, shop, orderId, order);
  const no = (reason) => ({ state: "ineligible", reason });
  if (verdict.state !== "ok") return no(verdict.reason);
  const target = verdict.lines.find((entry) => entry.line === line);
  if (!target) return no("no_preorder");
  if (target.state !== "ok") return no(target.reason ?? "try_again");
  if (options?.expect && options.expect !== target.amount) return no("changed");
  const value = units(target.amount);
  const { transactions, planned } = planRefund(order, value);
  if (planned !== value || !transactions.length)
    return no("refund_unavailable");
  const now = Date.now();
  // Intent first: the key, the exact input and the refund total seen on the
  // order are stored before the refund is requested.
  d.atomic(() => {
    d.run(
      "DELETE FROM cancellation_refunds WHERE shop=? AND order_id=? AND line=? AND state='failed'",
      shop,
      orderId,
      line,
    );
    d.run(
      `INSERT INTO cancellation_refunds(shop,order_id,line,id,source,state,amount,currency,refunded_before,refund_key,refund_plan,created,sent,checked,updated)
       VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?)`,
      shop,
      orderId,
      line,
      randomUUID(),
      source,
      target.amount,
      verdict.currencyCode,
      decimal(credited(order)),
      randomUUID(),
      JSON.stringify({
        orderId: order.id,
        notify: true,
        note,
        currency: order.presentmentCurrencyCode,
        transactions,
      }),
      now,
      now,
      now,
      now,
    );
  });
  return answer(await send(ctx, find(d, shop, orderId, line), g));
}

// The refunds/create webhook only marks the order for a fresh read.
export function markRefunds(d, shop, orderId) {
  if (!/^\d{1,24}$/.test(String(orderId ?? ""))) return;
  d.run(
    "UPDATE cancellation_refunds SET recheck=1 WHERE shop=? AND order_id=? AND (state='pending' OR (state='done' AND refund_state='pending'))",
    shop,
    String(orderId),
  );
}

// One bounded worker pass for a shop. Returns false when a read failed.
export async function reconcileRefunds(ctx, g, now = Date.now()) {
  const { d, shop } = ctx;
  const rows = d.all(
    `SELECT * FROM cancellation_refunds WHERE shop=? AND (
       state='pending' OR (state='done' AND refund_state='pending' AND (recheck=1 OR checked<?)))
     ORDER BY checked LIMIT 20`,
    shop,
    now - 10 * minute,
  );
  let ok = true;
  for (const row of rows) {
    try {
      await reconcileRefund(ctx, row, g);
    } catch {
      ok = false;
      d.run(
        "UPDATE cancellation_refunds SET checked=? WHERE shop=? AND order_id=? AND line=? AND id=?",
        Date.now(),
        shop,
        row.order_id,
        row.line,
        row.id,
      );
    }
  }
  return ok;
}
