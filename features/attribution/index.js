// Recovered-order attribution. When an order is paid, each line is compared
// with the restock alerts this app sent: same variant, same buyer, alert
// sent before the order and inside the merchant's window (default 7 days).
//
// The buyer is matched by the keyed hash that alerts.js already stores
// (recipientDigest). No email address, name or order number is stored here:
// the order and the alert are kept as keyed tags, for 90 days, so that a
// repeated webhook, a cancellation or an erasure request can find the row.
// After 90 days a match is folded into a per-day, per-variant total that
// carries no buyer or order reference at all.
//
// One alert is credited with one order at most (the first one paid). A
// cancelled order is removed, and a refund removes the refunded units.
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";

const day = 86400000;
const keep = 90 * day;
const totalsKeep = 730;
const defaultWindow = 7;

const saveInput = z.strictObject({
  action: z.literal("attributionSave"),
  windowDays: z.int().min(1).max(30),
});
const reportInput = z.strictObject({
  action: z.literal("attributionReport"),
  days: z
    .union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)])
    .default(30),
});

// Shop-currency decimal string to thousandths, or null.
export function milli(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,3}))?$/.exec(
    typeof value === "number" ? String(value) : (value ?? ""),
  );
  if (!match) return null;
  return Number(match[1]) * 1000 + Number((match[2] ?? "").padEnd(3, "0"));
}
const digits = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^[1-9]\d{0,23}$/.test(value)
      ? value
      : null;

function windowDays(d, shop) {
  return (
    d.one("SELECT window_days FROM attribution_settings WHERE shop=?", shop)
      ?.window_days ?? defaultWindow
  );
}
const orderTag = (ctx, id) => ctx.token.sign(["order", ctx.shop, id]);

// Group the paid lines by variant: units and discounted shop-currency amount.
export function paidLines(payload) {
  const lines = new Map();
  for (const line of Array.isArray(payload?.line_items)
    ? payload.line_items
    : []) {
    const id = digits(line?.variant_id);
    const units = line?.quantity;
    if (!id || !Number.isSafeInteger(units) || units < 1 || units > 100000)
      continue;
    const price = milli(line.price);
    // A discount code or automatic discount is reported per line in
    // discount_allocations (shop currency), including the line's share of an
    // order-level discount. total_discount is only filled by draft orders,
    // scripts and the API, and is "0.00" for an ordinary checkout. The two
    // can describe the same reduction, so take the larger, never the sum.
    const allocated = (
      Array.isArray(line.discount_allocations) ? line.discount_allocations : []
    ).reduce((sum, allocation) => sum + (milli(allocation?.amount) ?? 0), 0);
    const discount = Math.max(
      allocated,
      milli(line.total_discount ?? "0") ?? 0,
    );
    const amount = price === null ? 0 : Math.max(0, price * units - discount);
    const entry = lines.get(id) ?? { units: 0, amount: 0 };
    entry.units += units;
    entry.amount += amount;
    lines.set(id, entry);
  }
  return lines;
}

function paid(ctx, payload) {
  const { d, shop, env } = ctx;
  const order = digits(payload?.id);
  // Test orders are not revenue.
  if (!order || payload.test === true) return;
  const email = [
    payload.email,
    payload.contact_email,
    payload.customer?.email,
  ].find((value) => typeof value === "string" && value.includes("@"));
  if (!email) return;
  const lines = paidLines(payload);
  if (!lines.size) return;
  const now = Date.now();
  const placed = Date.parse(payload.created_at);
  const ordered = Number.isFinite(placed) && placed <= now ? placed : now;
  const since = ordered - windowDays(d, shop) * day;
  const recipient = recipientDigest(env.DATA_KEY, shop, email);
  const currency = /^[A-Z]{3}$/.test(payload.currency ?? "")
    ? payload.currency
    : "XXX";
  const tag = orderTag(ctx, order);
  let matched = 0;
  d.atomic(() => {
    for (const [id, line] of lines) {
      const alert = d.one(
        `SELECT a.code,a.sent FROM alerts a
         LEFT JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
         WHERE a.shop=? AND a.id=? AND a.recipient=? AND a.sent IS NOT NULL
         AND a.sent<=? AND a.sent>=?
         AND coalesce(j.state,'') NOT IN ('bounced','complained','suppressed','failed')`,
        shop,
        id,
        recipient,
        ordered,
        since,
      );
      if (!alert) continue;
      // Both keys ignore a repeat: the same order line again (a redelivered
      // webhook) and a second order claiming an alert already credited.
      matched += d.run(
        `INSERT OR IGNORE INTO attribution_matches
         (shop,order_tag,id,recipient,alert_tag,units,amount,currency,alert_sent,ordered,created)
         SELECT shop,?,?,?,?,?,?,?,?,?,? FROM stores WHERE shop=?`,
        tag,
        id,
        recipient,
        ctx.token.sign(["alert", shop, alert.code]),
        line.units,
        line.amount,
        currency,
        alert.sent,
        ordered,
        now,
        shop,
      ).changes;
    }
  });
  // An order followed a restock alert (registry "events"). The milestones
  // feature records the shop's first recovered sale from this. Only a time.
  if (matched) ctx.emit?.(shop, "sale.recovered", { at: ordered });
}

function cancelled(ctx, payload) {
  const order = digits(payload?.id);
  if (!order) return;
  ctx.d.run(
    "DELETE FROM attribution_matches WHERE shop=? AND order_tag=?",
    ctx.shop,
    orderTag(ctx, order),
  );
}

// A refund takes the returned units and their amount out of the match. The
// payload is the REST refund (webhook reference, refunds/create): order_id,
// refund_line_items[].quantity, .subtotal (shop currency) and
// .line_item.variant_id. Each refund counts once: its ID is kept as a keyed
// tag. A refund that arrives after the match was folded into the anonymous
// totals (90 days) no longer changes anything.
function refunded(ctx, payload) {
  const { d, shop } = ctx;
  const refund = digits(payload?.id);
  const order = digits(payload?.order_id);
  if (!refund || !order || !Array.isArray(payload.refund_line_items)) return;
  const tag = orderTag(ctx, order);
  d.atomic(() => {
    if (
      !d.one(
        "SELECT 1 FROM attribution_matches WHERE shop=? AND order_tag=?",
        shop,
        tag,
      ) ||
      d.run(
        `INSERT OR IGNORE INTO attribution_refunds(shop,refund_tag,created)
         SELECT shop,?,? FROM stores WHERE shop=?`,
        ctx.token.sign(["refund", shop, refund]),
        Date.now(),
        shop,
      ).changes !== 1
    )
      return;
    for (const line of payload.refund_line_items.slice(0, 1000)) {
      const id = digits(line?.line_item?.variant_id);
      const units = line?.quantity;
      if (!id || !Number.isSafeInteger(units) || units < 1) continue;
      const match = d.one(
        "SELECT units,amount FROM attribution_matches WHERE shop=? AND order_tag=? AND id=?",
        shop,
        tag,
        id,
      );
      if (!match) continue;
      const left = match.units - units;
      if (left <= 0) {
        d.run(
          "DELETE FROM attribution_matches WHERE shop=? AND order_tag=? AND id=?",
          shop,
          tag,
          id,
        );
        continue;
      }
      // Without a usable subtotal the refunded share is taken by units.
      const back =
        milli(
          typeof line.subtotal === "number"
            ? String(line.subtotal)
            : line.subtotal,
        ) ?? Math.round((match.amount * units) / match.units);
      d.run(
        "UPDATE attribution_matches SET units=?,amount=? WHERE shop=? AND order_tag=? AND id=?",
        left,
        Math.max(0, match.amount - back),
        shop,
        tag,
        id,
      );
    }
  });
}

export function report(d, shop, days, now = Date.now()) {
  const since = now - days * day;
  const sinceDay = Math.floor(since / day);
  const totals = d.all(
    `SELECT currency,sum(orders) orders,sum(units) units,sum(amount) amount FROM (
       SELECT currency,count(DISTINCT order_tag) orders,sum(units) units,sum(amount) amount
       FROM attribution_matches WHERE shop=? AND ordered>=? GROUP BY currency
       UNION ALL
       SELECT currency,sum(orders),sum(units),sum(amount) FROM attribution_totals
       WHERE shop=? AND id='*' AND day>=? GROUP BY currency)
     GROUP BY currency ORDER BY amount DESC,currency`,
    shop,
    since,
    shop,
    sinceDay,
  );
  const variants = d.all(
    `SELECT t.id,i.title,t.currency,sum(t.orders) orders,sum(t.units) units,sum(t.amount) amount FROM (
       SELECT id,currency,count(*) orders,sum(units) units,sum(amount) amount
       FROM attribution_matches WHERE shop=? AND ordered>=? GROUP BY id,currency
       UNION ALL
       SELECT id,currency,sum(orders),sum(units),sum(amount) FROM attribution_totals
       WHERE shop=? AND id<>'*' AND day>=? GROUP BY id,currency) t
     LEFT JOIN items i ON i.shop=? AND i.id=t.id
     GROUP BY t.id,t.currency ORDER BY amount DESC,t.id LIMIT 100`,
    shop,
    since,
    shop,
    sinceDay,
    shop,
  );
  const money = (row) => ({ ...row, amount: row.amount / 1000 });
  return {
    days,
    windowDays: windowDays(d, shop),
    totals: totals.map(money),
    variants: variants.map(money),
  };
}

// Fold matches older than 90 days into anonymous totals, a bounded number
// of orders per pass. Returns true when more may remain.
function fold(d, shop, now) {
  const orders = d.all(
    `SELECT DISTINCT order_tag FROM attribution_matches
     WHERE shop=? AND ordered<=? LIMIT 100`,
    shop,
    now - keep,
  );
  const add = `INSERT INTO attribution_totals(shop,day,id,currency,orders,units,amount)
    VALUES(?,?,?,?,1,?,?) ON CONFLICT(shop,day,id,currency) DO UPDATE SET
    orders=orders+1,units=units+excluded.units,amount=amount+excluded.amount`;
  d.atomic(() => {
    for (const { order_tag } of orders) {
      const rows = d.all(
        "SELECT id,currency,units,amount,ordered FROM attribution_matches WHERE shop=? AND order_tag=?",
        shop,
        order_tag,
      );
      if (!rows.length) continue;
      const on = Math.floor(rows[0].ordered / day);
      for (const row of rows)
        d.run(add, shop, on, row.id, row.currency, row.units, row.amount);
      // "*" counts each order once, however many variants it recovered.
      d.run(
        add,
        shop,
        on,
        "*",
        rows[0].currency,
        rows.reduce((sum, row) => sum + row.units, 0),
        rows.reduce((sum, row) => sum + row.amount, 0),
      );
      d.run(
        "DELETE FROM attribution_matches WHERE shop=? AND order_tag=?",
        shop,
        order_tag,
      );
    }
  });
  return orders.length === 100;
}

export default {
  name: "attribution",
  flag: "FEATURE_ATTRIBUTION",
  migrate(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS attribution_settings(
        shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
        window_days INTEGER NOT NULL CHECK(window_days BETWEEN 1 AND 30));
      -- amount is in thousandths of the shop currency unit.
      CREATE TABLE IF NOT EXISTS attribution_matches(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        order_tag TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,
        alert_tag TEXT NOT NULL,units INTEGER NOT NULL,amount INTEGER NOT NULL,
        currency TEXT NOT NULL,alert_sent INTEGER NOT NULL,ordered INTEGER NOT NULL,
        created INTEGER NOT NULL,
        PRIMARY KEY(shop,order_tag,id));
      CREATE UNIQUE INDEX IF NOT EXISTS attribution_alert ON attribution_matches(shop,alert_tag);
      CREATE INDEX IF NOT EXISTS attribution_person ON attribution_matches(shop,recipient);
      CREATE INDEX IF NOT EXISTS attribution_age ON attribution_matches(shop,ordered);
      -- Refunds already applied, as keyed tags, so a repeat changes nothing.
      CREATE TABLE IF NOT EXISTS attribution_refunds(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        refund_tag TEXT NOT NULL,created INTEGER NOT NULL,
        PRIMARY KEY(shop,refund_tag));
      CREATE TABLE IF NOT EXISTS attribution_totals(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        day INTEGER NOT NULL,id TEXT NOT NULL,currency TEXT NOT NULL,
        orders INTEGER NOT NULL,units INTEGER NOT NULL,amount INTEGER NOT NULL,
        PRIMARY KEY(shop,day,id,currency));
    `);
  },
  actions: {
    attributionSave: {
      owner: true,
      handler(ctx) {
        const input = saveInput.parse(ctx.body);
        ctx.d.run(
          `INSERT INTO attribution_settings(shop,window_days) VALUES(?,?)
           ON CONFLICT(shop) DO UPDATE SET window_days=excluded.window_days`,
          ctx.shop,
          input.windowDays,
        );
        return { saved: true, windowDays: input.windowDays };
      },
    },
    attributionReport: {
      canEdit: false,
      canReport: true,
      handler(ctx) {
        const input = reportInput.parse(ctx.body);
        return report(ctx.d, ctx.shop, input.days);
      },
    },
  },
  webhooks: {
    "orders/paid": paid,
    "orders/cancelled": cancelled,
    "refunds/create": refunded,
  },
  erase: {
    customer(ctx, payload) {
      const email = payload?.customer?.email;
      if (typeof email !== "string" || !email) return;
      ctx.d.run(
        "DELETE FROM attribution_matches WHERE shop=? AND recipient=?",
        ctx.shop,
        recipientDigest(ctx.env.DATA_KEY, ctx.shop, email),
      );
    },
    order(ctx, id) {
      ctx.d.run(
        "DELETE FROM attribution_matches WHERE shop=? AND order_tag=?",
        ctx.shop,
        orderTag(ctx, id),
      );
    },
  },
  expire(ctx) {
    const { d, shop, now } = ctx;
    const more = fold(d, shop, now);
    const old = d.run(
      `DELETE FROM attribution_totals WHERE shop=? AND rowid IN (
        SELECT rowid FROM attribution_totals WHERE shop=? AND day<=? LIMIT 500)`,
      shop,
      shop,
      Math.floor(now / day) - totalsKeep,
    ).changes;
    // A refund can only matter while its match is kept.
    const refunds = d.run(
      `DELETE FROM attribution_refunds WHERE shop=? AND rowid IN (
        SELECT rowid FROM attribution_refunds WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - keep,
    ).changes;
    return more || old === 500 || refunds === 500;
  },
  load(ctx) {
    const view = {
      owner: Boolean(ctx.staff.owner),
      canReport: Boolean(ctx.staff.canReport),
      windowDays: windowDays(ctx.d, ctx.shop),
    };
    // Revenue is order data: only for staff who may read orders.
    if (view.canReport) view.report = report(ctx.d, ctx.shop, 30);
    return view;
  },
  panel: "panel.html",
};
