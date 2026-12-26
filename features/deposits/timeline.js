// The per-order payment timeline a merchant sees: what was paid, what is
// owed, when it will be charged, what failed and the next action. Codes
// only: the panel turns them into English, French or Spanish.

// What happens next, and who has to act.
//   by: "app" (nothing to do), "buyer", "merchant" or "owner".
export function nextAction(order) {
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
          order.reason === "no_payment_method"
            ? "send_invoice"
            : order.reason === "retries_exhausted"
              ? "contact_buyer"
              : "check_shopify",
        by: "merchant",
        at: null,
      };
    default:
      return { code: "none", by: "app", at: null };
  }
}

export function summary(order) {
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
    collectable: ["scheduled", "failed", "action"].includes(order.state),
    next: nextAction(order),
  };
}

export function timeline(order, events) {
  return {
    ...summary(order),
    entries: events.map(({ at, kind, detail }) => ({
      ...JSON.parse(detail),
      at,
      kind,
    })),
  };
}
