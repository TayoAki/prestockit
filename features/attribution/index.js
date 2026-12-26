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
  if (!order || payload.test === true || payload.cancelled_at) return;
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
    // Shopify can deliver a delayed or duplicate paid event after an
    // order has already been reversed. Never resurrect removed matches.
    if (reversed(d, shop, tag)) return;
    const pending = d.all(
      "SELECT pending FROM attribution_refunds WHERE shop=? AND order_tag=? AND pending IS NOT NULL ORDER BY rowid",
      shop,
      tag,
    );
    if (pending.length) {
      for (const event of pending) {
        for (const refund of ctx.v.open(shop, event.pending)) {
          const line = lines.get(refund.id);
          if (!line) continue;
          const net = remaining(line, refund);
          if (net.units > 0) lines.set(refund.id, net);
          else lines.delete(refund.id);
        }
      }
      d.run(
        "UPDATE attribution_refunds SET pending=null WHERE shop=? AND order_tag=?",
        shop,
        tag,
      );
    }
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

// A reversal without pending units means the paid event has already
// been reconciled, or the order was cancelled. Only keyed tags survive.
function reversed(d, shop, tag) {
  return d.one(
    "SELECT 1 FROM attribution_refunds WHERE shop=? AND order_tag=? AND pending IS NULL",
    shop,
    tag,
  );
}
function cancelled(ctx, payload) {
  const order = digits(payload?.id);
  if (!order) return;
  const { d, shop } = ctx;
  const tag = orderTag(ctx, order);
  d.atomic(() => {
    d.run(
      "DELETE FROM attribution_matches WHERE shop=? AND order_tag=?",
      shop,
      tag,
    );
    d.run(
      "UPDATE attribution_refunds SET pending=null WHERE shop=? AND order_tag=?",
      shop,
      tag,
    );
    d.run(
      `INSERT OR IGNORE INTO attribution_refunds(shop,refund_tag,order_tag,created)
      SELECT shop,?,?,? FROM stores WHERE shop=?`,
      tag,
      tag,
      Date.now(),
      shop,
    );
  });
}

// If Shopify omitted the subtotal, apportion the discounted line by units.
function remaining(match, refund) {
  const units = match.units - refund.units;
  if (units <= 0) return { units: 0, amount: 0 };
  const back =
    refund.amount ?? Math.round((match.amount * refund.units) / match.units);
  return { units, amount: Math.max(0, match.amount - back) };
}

function refunded(ctx, payload) {
  const { d, shop } = ctx;
  const refund = digits(payload?.id);
  const order = digits(payload?.order_id);
  if (!refund || !order || !Array.isArray(payload.refund_line_items)) return;
  const tag = orderTag(ctx, order);
  const lines = [];
  for (const line of payload.refund_line_items.slice(0, 1000)) {
    const id = digits(line?.line_item?.variant_id);
    const units = line?.quantity;
    if (!id || !Number.isSafeInteger(units) || units < 1) continue;
    lines.push({ id, units, amount: milli(line.subtotal) });
  }
  if (!lines.length) return;
  d.atomic(() => {
    const matched = d.one(
      "SELECT 1 FROM attribution_matches WHERE shop=? AND order_tag=?",
      shop,
      tag,
    );
    // Only hold a refund that precedes payment for a variant with an
    // actual sent alert. Drop its breakdown upon payment or cancellation.
    let pending = null;
    if (!matched) {
      if (reversed(d, shop, tag)) return;
      const relevant = lines.filter((line) =>
        d.one(
          "select 1 from alerts where shop=? and id=? and sent is not null",
          shop,
          line.id,
        ),
      );
      if (!relevant.length) return;
      pending = ctx.v.seal(shop, relevant);
    }
    if (
      d.run(
        `INSERT OR IGNORE INTO attribution_refunds(shop,refund_tag,order_tag,created,pending)
         SELECT shop,?,?,?,? FROM stores WHERE shop=?`,
        ctx.token.sign(["refund", shop, refund]),
        tag,
        Date.now(),
        pending,
        shop,
      ).changes !== 1 ||
      !matched
    )
      return;
    for (const line of lines) {
      const match = d.one(
        "SELECT units,amount FROM attribution_matches WHERE shop=? AND order_tag=? AND id=?",
        shop,
        tag,
        line.id,
      );
      if (!match) continue;
      const net = remaining(match, line);
      if (!net.units)
        d.run(
          "DELETE FROM attribution_matches WHERE shop=? AND order_tag=? AND id=?",
          shop,
          tag,
          line.id,
        );
      else
        d.run(
          "UPDATE attribution_matches SET units=?,amount=? WHERE shop=? AND order_tag=? AND id=?",
          net.units,
          net.amount,
          shop,
          tag,
          line.id,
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
    const columns = db.prepare("PRAGMA table_info(attribution_refunds)").all();
    for (const name of ["order_tag", "pending"])
      if (!columns.some((c) => c.name === name))
        db.exec("ALTER TABLE attribution_refunds ADD COLUMN " + name + " TEXT");
    db.exec(
      "CREATE INDEX IF NOT EXISTS attribution_reversals ON attribution_refunds(shop,order_tag)",
    );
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
        "DELETE FROM attribution_refunds WHERE shop=? AND order_tag=?",
        ctx.shop,
        orderTag(ctx, id),
      );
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
    // An unreconciled line breakdown contains no identities and is sealed.
    // Drop it when the source alert is no longer retained. Keep only the
    // keyed reversal marker to prevent crediting a very late paid webhook.
    const discarded = d.run(
      `UPDATE attribution_refunds SET pending=null WHERE shop=? AND rowid IN (
        SELECT rowid FROM attribution_refunds WHERE shop=? AND created<=? AND pending IS NOT NULL LIMIT 500)`,
      shop,
      shop,
      now - 30 * day,
    ).changes;
    // A refund can only matter while its match is kept.
    const refunds = d.run(
      `DELETE FROM attribution_refunds WHERE shop=? AND rowid IN (
        SELECT rowid FROM attribution_refunds WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - keep,
    ).changes;
    return more || old === 500 || refunds === 500 || discarded === 500;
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
