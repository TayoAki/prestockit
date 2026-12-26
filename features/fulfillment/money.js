// Merchant cancel and refund of a preorder order (parity row 34).
//
// There is no second money path. Both actions run the buyer cancellation
// engine in features/cancellation (intent recorded before each write, every
// outcome confirmed by reading the order, an unconfirmed write never sent
// again, refunds under Shopify's idempotency key), with the source recorded
// as "merchant". They exist only while that feature is switched on.
//
// The Shopify requests use the staff member's own token, so Shopify applies
// that person's permissions to cancel, edit and refund orders. Anything the
// worker still has to confirm is read with the app's own token.
import { collecting } from "../deposits/collect.js";
import {
  assess,
  cancelOrder,
  readOrder,
  refunding,
  request,
  status,
} from "../cancellation/engine.js";
import { assessRefunds, refundLine } from "../cancellation/refund.js";

export const moneyEnabled = (env) => env.FEATURE_CANCELLATION === "1";

// A read that failed before anything was written.
const unreadable = (error) => ({
  ok: false,
  reason:
    error?.name === "ShopifyScopeDenied" ? "scope" : "shopify_unavailable",
});
const label = (order) => String(order?.name ?? "").slice(0, 40);

// What the two actions would do to one order, from one fresh read.
export async function preview(ctx, id) {
  const { d, env, shop } = ctx;
  if (!moneyEnabled(env)) return { ok: false, reason: "cancellation_off" };
  let order;
  try {
    order = await readOrder(ctx.g, id);
  } catch (error) {
    return unreadable(error);
  }
  if (!order) return { ok: false, reason: "order_not_found" };
  const row = request(d, shop, id);
  let cancel;
  if (row && row.state !== "failed")
    // One cancellation per order, whoever started it.
    cancel = {
      state: status(row),
      mode: row.mode,
      source: row.source,
      amount: row.refund_amount,
      currencyCode: row.currency,
    };
  else {
    const verdict = assess(d, env, shop, order);
    if (verdict.state !== "eligible")
      cancel = {
        state: verdict.state,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      };
    else if (collecting(d, shop, id) || refunding(d, shop, id))
      cancel = { state: "ineligible", reason: "try_again" };
    else
      cancel = {
        state: "eligible",
        mode: verdict.mode,
        lines: verdict.lines,
        amount: verdict.refund.amount,
        currencyCode: verdict.refund.currencyCode,
      };
  }
  return {
    ok: true,
    order: id,
    label: label(order),
    cancel,
    refunds: assessRefunds(d, env, shop, id, order),
  };
}

// The request as it stands after an action, for the panel.
function standing(ctx, id) {
  const row = request(ctx.d, ctx.shop, id);
  return row && row.state !== "failed"
    ? {
        status: status(row),
        amount: row.refund_amount,
        currencyCode: row.currency,
      }
    : {};
}

// Cancel the order, or remove its preorder lines, and refund. expect is what
// the merchant confirmed: the engine reads again and changes nothing when
// its decision is no longer the same.
export async function cancel(ctx, { order: id, reason, expect }) {
  if (!moneyEnabled(ctx.env)) return { ok: false, reason: "cancellation_off" };
  let result;
  try {
    result = await cancelOrder(ctx, ctx.shop, id, "merchant", ctx.g, {
      reason,
      expect,
    });
  } catch (error) {
    // The engine only throws from a read. Whatever it had already recorded
    // is settled by the worker, and shows here as "in progress".
    const now = standing(ctx, id);
    return now.status
      ? { ok: true, state: "pending", ...now }
      : unreadable(error);
  }
  return { ok: true, ...result, ...standing(ctx, id) };
}

// Refund the full amount of one preorder line. Nothing is cancelled.
export async function refund(ctx, { order: id, line, expect }) {
  if (!moneyEnabled(ctx.env)) return { ok: false, reason: "cancellation_off" };
  try {
    return {
      ok: true,
      ...(await refundLine(ctx, ctx.shop, id, line, "merchant", ctx.g, {
        expect,
      })),
    };
  } catch (error) {
    return unreadable(error);
  }
}
