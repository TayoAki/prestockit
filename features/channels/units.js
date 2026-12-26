// Two small synchronous answers about wholesale preorders, for other
// features (features/README.md, "A feature that needs an answer"). A
// wholesale preorder is a draft order, and later an order, that carries no
// selling plan (Shopify does not allow one in B2B, docs/channels.md), so
// the features that recognise a preorder by its selling plan ask here.
// This file imports nothing, and both functions answer "none" when the
// table is missing or unreadable.

// Units of one variant that wholesale preorders hold since `since`: every
// draft that exists or may exist, and every order that was not cancelled.
// features/quantity-caps counts them against the variant's cap.
export function wholesaleUnits(d, shop, variant, since = 0) {
  try {
    return (
      d.one(
        `SELECT coalesce(sum(quantity),0) units FROM channels_wholesale
         WHERE shop=? AND id=? AND created>=?
           AND state IN('pending','draft','ordered','fulfilled')`,
        shop,
        String(variant),
        since,
      )?.units ?? 0
    );
  } catch {
    return 0;
  }
}

// The preorder lines of one order that came from a wholesale draft: a Map
// from the line item GID to its ship date (YYYY-MM-DD or null). Empty for
// every other order. features/cancellation treats these lines as preorder
// lines the buyer may cancel.
export function wholesaleLines(d, shop, orderId) {
  const found = new Map();
  try {
    const id = /(\d{1,24})$/.exec(String(orderId ?? ""))?.[1];
    if (!id) return found;
    for (const row of d.all(
      `SELECT eta,lines FROM channels_wholesale
       WHERE shop=? AND order_id=? AND state='ordered'`,
      shop,
      id,
    ))
      for (const line of JSON.parse(row.lines ?? "[]"))
        if (typeof line === "string")
          found.set(
            line,
            /^\d{4}-\d{2}-\d{2}$/.test(row.eta ?? "") ? row.eta : null,
          );
  } catch {
    found.clear();
  }
  return found;
}
