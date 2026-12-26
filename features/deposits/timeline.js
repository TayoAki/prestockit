// The per-order payment timeline a merchant sees: what was paid, what is
// owed, when it will be charged, what failed and the next action. Codes
// only: the panel turns them into English, French or Spanish.

import { chargeable } from "./collect.js";

// What happens next, and who has to act.
//   by: "app" (nothing to do), "buyer", "merchant" or "owner".
export function nextAction(order) {
  if (order.blocked === "order_unreadable")
    return { code: "check_access", by: "owner", at: null };
  if (order.blocked === "missing_scope" && order.state !== "charging")
    return { code: "grant_scope", by: "owner", at: null };
  switch (order.state) {
    case "new":
      return { code: "reading", by: "app", at: null };
    case "scheduled":
      return order.mode === "fulfillment" && !order.fulfilled
        ? { code: "charge_at_shipping", by: "app", at: order.due }
        : { code: "charge_on_date", by: "app", at: order.due };
    case "charging":
      return { code: "confirming", by: "app", at: null };
    case "failed":
      return { code: "retry_on_date", by: "app", at: order.next };
    case "action":
      return {
        code:
          {
            no_payment_method: "send_invoice",
            retries_exhausted: "contact_buyer",
            refund_due: "refund_buyer",
            no_schedule: "collect_in_shopify",
            foreign_terms: "collect_in_shopify",
            partial: "check_balance",
            refunded: "order_reversed",
            voided: "order_reversed",
          }[order.reason] ?? "check_shopify",
        by: "merchant",
        at: null,
      };
    default:
      return { code: "none", by: "app", at: null };
  }
}

// collectable: a person may send a charge now. Never before the date the
// buyer agreed to, and never for an order the app cannot read or should
// not charge.
export function summary(order, now = Date.now()) {
  return {
    order: order.order_id,
    state: order.state,
    reason: order.reason,
    currency: order.currency,
    total: order.total,
    paid: order.paid,
    refunded: order.refunded,
    owed: order.owed,
    due: order.due,
    agreed: order.agreed,
    attempts: order.attempts,
    collectable:
      ["scheduled", "failed", "action"].includes(order.state) &&
      order.blocked !== "order_unreadable" &&
      ![
        "refund_due",
        "no_schedule",
        "foreign_terms",
        "refunded",
        "voided",
      ].includes(order.reason) &&
      chargeable(order, now),
    next: nextAction(order),
  };
}

export function timeline(order, events, now) {
  return {
    ...summary(order, now),
    entries: events.map(({ at, kind, detail }) => ({
      ...JSON.parse(detail),
      at,
      kind,
    })),
  };
}
