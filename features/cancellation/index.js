// Buyer self-cancellation of preorders (App Store requirement 5.4.8).
// A buyer cancels from a signed link or from the customer account, with no
// merchant step. See docs/finish-plan.md section 3.1.
import { z } from "zod";
import { migrateLinks } from "./link.js";
import {
  boundOnly,
  covered,
  mark,
  migrateRequests,
  queries,
  reconcileShop,
  status,
} from "./engine.js";
import { markRefunds, migrateRefunds, reconcileRefunds } from "./refund.js";
import { languages, notice } from "./page.js";
import { routes } from "./routes.js";

const day = 86400000;
// Finished requests are kept for the merchant's list for 180 days. Nothing
// outlives 400 days, which also bounds how long a manage link works.
export const retention = { finished: 180 * day, any: 400 * day };

// The merchant's language, if the app may read it. shopLocales needs the
// read_locales scope, which the notice must not depend on.
async function noticeLanguage(ctx) {
  try {
    const { shopLocales } = await ctx.g(queries.locale);
    const primary = (shopLocales ?? []).find((l) => l.primary)?.locale;
    return languages.find((l) => primary?.toLowerCase().startsWith(l)) ?? "en";
  } catch {
    return "en";
  }
}

// Returns false when the notices could not be worked on. They stay pending
// and the next pass tries again. A notice never fails the worker pass: the
// cancellation itself is already settled.
async function notify(ctx) {
  const { d, shop, v } = ctx;
  const rows = d
    .all(
      `SELECT * FROM cancellation_requests WHERE shop=? AND notice='pending'
       AND (state='review' OR (state='done' AND refund_state<>'pending'))
     ${boundOnly(ctx)}
     ORDER BY authority_checked,updated LIMIT 10`,
      shop,
    )
    .filter((row) => covered(ctx, shop, row));
  if (!rows.length) return true;
  try {
    const info = await ctx.g(queries.shop);
    const to = z.email().max(254).safeParse(info?.shop?.contactEmail);
    const lang = to.success ? await noticeLanguage(ctx) : "en";
    v.audit(shop, "cancellation_notice");
    for (const row of rows) {
      let result = "skipped";
      // The merchant's own cancellation: only a refund that needs a check.
      if (to.success && (row.source !== "merchant" || row.state === "review"))
        result = await ctx.mail.send(shop, {
          key: "notice-" + row.id,
          to: to.data,
          ...notice(lang, row, v.open(shop, row.label).name),
        });
      if (result === "retry" || result === "uncertain") continue;
      d.run(
        "UPDATE cancellation_requests SET notice=? WHERE shop=? AND order_id=? AND id=?",
        result === "accepted" ? "sent" : "skipped",
        shop,
        row.order_id,
        row.id,
      );
    }
    return true;
  } catch (error) {
    console.error("Cancellation notice postponed", error?.name);
    return false;
  }
}

export default {
  name: "cancellation",
  flag: "FEATURE_CANCELLATION",
  migrate(db) {
    migrateLinks(db);
    migrateRequests(db);
    migrateRefunds(db);
    db.exec(`CREATE TABLE IF NOT EXISTS cancellation_authority(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,proof TEXT NOT NULL,created INTEGER NOT NULL,
      PRIMARY KEY(shop,order_id));
      CREATE INDEX IF NOT EXISTS cancellation_authority_age ON cancellation_authority(shop,created);`);
  },
  routes,
  // Webhooks only mark the order. The worker reads Shopify and decides.
  // Marking is idempotent, so a redelivered event needs no deduplication.
  webhooks: {
    "orders/cancelled": (ctx, payload) => mark(ctx.d, ctx.shop, payload?.id),
    "orders/edited": (ctx, payload) =>
      mark(ctx.d, ctx.shop, payload?.order_edit?.order_id),
    "refunds/create": (ctx, payload) => {
      mark(ctx.d, ctx.shop, payload?.order_id);
      markRefunds(ctx.d, ctx.shop, payload?.order_id);
    },
  },
  erase: {
    // Both tables are keyed by order and hold nothing keyed by customer.
    // Uninstall and shop/redact are covered by the stores cascade.
    order(ctx, orderId) {
      ctx.d.run(
        "DELETE FROM cancellation_authority WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
      ctx.d.run(
        "DELETE FROM cancellation_requests WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
      ctx.d.run(
        "DELETE FROM cancellation_links WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
      ctx.d.run(
        "DELETE FROM cancellation_refunds WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
    },
  },
  expire(ctx) {
    const { d, shop, now } = ctx;
    const requests = d.run(
      `DELETE FROM cancellation_requests WHERE shop=? AND rowid IN (
         SELECT rowid FROM cancellation_requests WHERE shop=? AND (
           (state IN('done','failed','review') AND updated<=?) OR created<=?)
         LIMIT 500)`,
      shop,
      shop,
      now - retention.finished,
      now - retention.any,
    ).changes;
    const links = d.run(
      `DELETE FROM cancellation_links WHERE shop=? AND rowid IN (
         SELECT rowid FROM cancellation_links WHERE shop=? AND touched<=? LIMIT 500)`,
      shop,
      shop,
      now - retention.any,
    ).changes;
    const refunds = d.run(
      `DELETE FROM cancellation_refunds WHERE shop=? AND rowid IN (
         SELECT rowid FROM cancellation_refunds WHERE shop=? AND (
           (state IN('done','failed','review') AND updated<=?) OR created<=?)
         LIMIT 500)`,
      shop,
      shop,
      now - retention.finished,
      now - retention.any,
    ).changes;
    const authorities = d.run(
      `DELETE FROM cancellation_authority WHERE shop=? AND rowid IN (
      SELECT rowid FROM cancellation_authority WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - retention.any,
    ).changes;
    return (
      requests === 500 ||
      links === 500 ||
      refunds === 500 ||
      authorities === 500
    );
  },
  // Buyers cancel without the merchant (App Store requirement 5.4.8), so the
  // routes and this pass also run for a shop that has not accepted the
  // current merchant agreement.
  ungated: true,
  async tick(ctx) {
    const requests = await reconcileShop(ctx, ctx.g);
    const refunds = await reconcileRefunds(ctx, ctx.g);
    await notify(ctx);
    if (!requests || !refunds)
      throw Error("Cancellation reconciliation incomplete");
  },
  panel: "panel.html",
  // The merchant's list. There is no approval step and no action here.
  load(ctx) {
    if (!ctx.staff.canReport) return { canView: false, rows: [] };
    const rows = ctx.d.all(
      "SELECT * FROM cancellation_requests WHERE shop=? ORDER BY created DESC LIMIT 50",
      ctx.shop,
    );
    if (rows.length) ctx.v.audit(ctx.shop, "cancellation_list", ctx.subject);
    return {
      canView: true,
      rows: rows.map((row) => ({
        order: ctx.v.open(ctx.shop, row.label).name,
        at: row.created,
        source: row.source,
        mode: row.mode,
        status: status(row),
        amount: row.refund_amount,
        currency: row.currency,
      })),
    };
  },
};
