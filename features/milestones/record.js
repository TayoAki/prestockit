// Time to first success, per shop (finish-plan 5.3).
//
// One row per shop and kind: when it first happened and how long after
// install. No buyer, order, product or alert identifier is stored or logged.
//
// Other features report a success with recordMilestone(). The reporting
// feature that attributes an order to an alert should call
//   recordMilestone(ctx.d, ctx.shop, "recovered_sale", at)
// It is safe to call repeatedly: only the first call per shop is kept.
export const kinds = ["preorder_order", "alert_sent", "recovered_sale"];

export function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS milestones_events(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN('preorder_order','alert_sent','recovered_sale')),
      at INTEGER NOT NULL,
      -- Milliseconds from install. NULL when the install date is unknown.
      elapsed INTEGER,
      -- 0 when an earlier success may have happened before tracking began.
      exact INTEGER NOT NULL CHECK(exact IN(0,1)),
      PRIMARY KEY(shop,kind));
    CREATE TABLE IF NOT EXISTS milestones_state(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      started INTEGER NOT NULL, order_from INTEGER, order_tried INTEGER);
    CREATE TABLE IF NOT EXISTS milestones_reviews(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      asked INTEGER NOT NULL, code TEXT,
      PRIMARY KEY(shop,asked));
  `);
  // Whether the first order scan could see back to the install. Decided
  // once, when order_from is first written, and never recomputed.
  if (
    !db
      .prepare("PRAGMA table_info(milestones_state)")
      .all()
      .some((column) => column.name === "order_exact")
  )
    db.exec(
      "ALTER TABLE milestones_state ADD COLUMN order_exact INTEGER CHECK(order_exact IN(0,1))",
    );
}

export function installedAt(d, shop) {
  return (
    d.one("SELECT installed FROM installations WHERE shop=?", shop)
      ?.installed ?? null
  );
}

// Returns true only for the call that recorded the milestone.
export function recordMilestone(d, shop, kind, at = Date.now(), exact = true) {
  if (!kinds.includes(kind) || !Number.isSafeInteger(at) || at <= 0)
    throw Error("Invalid milestone");
  const installed = installedAt(d, shop);
  const known = installed !== null && at >= installed;
  const elapsed = known ? at - installed : null;
  const written = d.run(
    `INSERT OR IGNORE INTO milestones_events(shop,kind,at,elapsed,exact)
     SELECT shop,?,?,?,? FROM stores WHERE shop=?`,
    kind,
    at,
    elapsed,
    known && exact ? 1 : 0,
    shop,
  ).changes;
  if (written)
    // The operator's metric. No shop and no identifiers.
    console.info(
      JSON.stringify({
        event: "milestone",
        kind,
        hours: elapsed === null ? null : Math.round(elapsed / 3600000),
        exact: known && exact,
      }),
    );
  return written === 1;
}

export function milestones(d, shop) {
  const rows = d.all(
    "SELECT kind,at,elapsed FROM milestones_events WHERE shop=?",
    shop,
  );
  return kinds.map((kind) => {
    const row = rows.find((found) => found.kind === kind);
    return {
      kind,
      reached: Boolean(row),
      at: row?.at ?? null,
      days: row?.elapsed == null ? null : Math.floor(row.elapsed / 86400000),
    };
  });
}

// Across all shops, for the operator: how many reached each success and the
// median time from install among those measured exactly.
export function summary(d) {
  return Object.fromEntries(
    kinds.map((kind) => {
      const rows = d.all(
        "SELECT elapsed,exact FROM milestones_events WHERE kind=? ORDER BY elapsed",
        kind,
      );
      const exact = rows.filter((row) => row.exact === 1);
      const middle = exact.length >> 1;
      const median = !exact.length
        ? null
        : exact.length % 2
          ? exact[middle].elapsed
          : (exact[middle - 1].elapsed + exact[middle].elapsed) / 2;
      return [
        kind,
        {
          shops: rows.length,
          measured: exact.length,
          medianHours: median === null ? null : Math.round(median / 3600000),
        },
      ];
    }),
  );
}
