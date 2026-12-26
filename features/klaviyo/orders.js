// Preorder events for Klaviyo flows: Preorder Placed, Preorder Delayed and
// Preorder Cancelled.
//
// A webhook only records which order to look at (no buyer data). tick reads
// the order from Shopify, keeps the lines sold on a selling plan this app
// owns, and queues the event. Nothing is written to Shopify.
import { digest } from "../_marketing/core.js";
import { metrics, queueEvent, settingsFor } from "./events.js";

const orderGid = /^gid:\/\/shopify\/Order\/([1-9]\d*)$/;
const scheduleGid = /^gid:\/\/shopify\/FulfillmentOrder\/[1-9]\d*$/;
const order = `id name email phone test cancelledAt createdAt currencyCode
  lineItems(first:50){nodes{title quantity sellingPlan{name sellingPlanId}
    variant{id} product{id onlineStoreUrl}
    originalUnitPriceSet{shopMoney{amount}}}}`;
export const orderQuery = `query KlaviyoOrder($id:ID!){order(id:$id){${order}}}`;
export const scheduleQuery = `query KlaviyoSchedule($id:ID!){fulfillmentOrder(id:$id){fulfillAt order{${order}}}}`;

export function migrateOrders(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS klaviyo_inbox(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      topic TEXT NOT NULL,ref TEXT NOT NULL,stamp INTEGER NOT NULL DEFAULT 0,
      order_id TEXT,received INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,topic,ref,stamp));
    CREATE TABLE IF NOT EXISTS klaviyo_schedule(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      ref TEXT NOT NULL,order_id TEXT NOT NULL,fulfill_ms INTEGER NOT NULL,
      seen INTEGER NOT NULL,PRIMARY KEY(shop,ref));
  `);
}

// Webhook handlers. Idempotent: Shopify's retries and duplicate
// subscriptions collapse on the primary key. A malformed payload is ignored
// rather than thrown, so Shopify does not redeliver it forever.
function record(ctx, topic, ref, stamp, orderId) {
  if (!settingsFor(ctx.d, ctx.shop)?.events) return;
  ctx.d.run(
    `INSERT OR IGNORE INTO klaviyo_inbox(shop,topic,ref,stamp,order_id,received)
     VALUES(?,?,?,?,?,?)`,
    ctx.shop,
    topic,
    ref,
    stamp,
    orderId,
    Date.now(),
  );
}
function orderEvent(topic) {
  return (ctx, payload) => {
    const match = orderGid.exec(payload?.admin_graphql_api_id ?? "");
    if (match) record(ctx, topic, match[0], 0, match[1]);
  };
}
export const webhooks = {
  "orders/paid": orderEvent("orders/paid"),
  "orders/cancelled": orderEvent("orders/cancelled"),
  "fulfillment_orders/rescheduled"(ctx, payload) {
    const { id, fulfill_at } = payload?.fulfillment_order ?? {};
    const time = Date.parse(fulfill_at);
    if (scheduleGid.test(id ?? "") && Number.isFinite(time))
      record(ctx, "fulfillment_orders/rescheduled", id, time, null);
  },
};

// Events from other features (registry "events"). A buyer who cancels only
// the preorder lines of a mixed order leaves the order open, so Shopify
// sends no orders/cancelled. The cancellation feature reports it instead.
// A whole-order cancellation arrives through the webhook above.
export const events = {
  "preorder.cancelled"(ctx, event) {
    const id = String(event?.orderId ?? "");
    if (event?.whole || !/^[1-9]\d*$/.test(id)) return;
    record(ctx, "preorder/cancelled", "gid://shopify/Order/" + id, 0, id);
  },
};

function preorderLines(d, shop, o) {
  const lines = [];
  for (const l of o.lineItems?.nodes ?? []) {
    const plan = /^gid:\/\/shopify\/SellingPlan\/([1-9]\d*)$/.exec(
      l?.sellingPlan?.sellingPlanId ?? "",
    )?.[1];
    if (
      !plan ||
      !d.one("SELECT 1 FROM plans WHERE shop=? AND plan=?", shop, plan)
    )
      continue;
    const variant = /\/(\d+)$/.exec(l.variant?.id ?? "")?.[1] ?? null;
    const price = Number(l.originalUnitPriceSet?.shopMoney?.amount);
    lines.push({
      ProductName: l.title ?? null,
      VariantID: variant,
      ProductID: /\/(\d+)$/.exec(l.product?.id ?? "")?.[1] ?? null,
      Quantity: Number.isSafeInteger(l.quantity) ? l.quantity : 0,
      SellingPlan: l.sellingPlan.name ?? null,
      URL: l.product?.onlineStoreUrl ?? null,
      Price: Number.isFinite(price) ? price : null,
      ExpectedDate: variant
        ? (d.one("SELECT eta FROM items WHERE shop=? AND id=?", shop, variant)
            ?.eta ?? null)
        : null,
    });
  }
  return lines;
}

function describe(shop, o, lines) {
  const total = lines.reduce((sum, l) => sum + (l.Price ?? 0) * l.Quantity, 0);
  return {
    orderId: orderGid.exec(o.id)[1],
    value: Math.round(total * 100) / 100,
    currency: /^[A-Z]{3}$/.test(o.currencyCode ?? "")
      ? o.currencyCode
      : undefined,
    properties: {
      OrderId: orderGid.exec(o.id)[1],
      OrderName: o.name ?? null,
      ShopDomain: shop,
      Test: Boolean(o.test),
      ProductName: lines[0].ProductName,
      URL: lines[0].URL,
      ExpectedDate: lines.find((l) => l.ExpectedDate)?.ExpectedDate ?? null,
      ItemNames: lines.map((l) => l.ProductName),
      ItemCount: lines.reduce((n, l) => n + l.Quantity, 0),
      Items: lines,
      SendMessage: false,
    },
  };
}

async function handle(ctx, row) {
  const { d, shop, g } = ctx;
  const delayed = row.topic === "fulfillment_orders/rescheduled";
  const data = await g(delayed ? scheduleQuery : orderQuery, { id: row.ref });
  const o = delayed ? data?.fulfillmentOrder?.order : data?.order;
  if (!o || !orderGid.test(o.id ?? "") || typeof o.email !== "string") return;
  const lines = preorderLines(d, shop, o);
  if (!lines.length) return;
  const base = describe(shop, o, lines);
  const phone = /^\+[1-9]\d{7,14}$/.test(o.phone ?? "") ? o.phone : undefined;
  const send = (metric, uniqueId, time, properties = {}) =>
    queueEvent(ctx, shop, {
      metric,
      uniqueId,
      email: o.email,
      phone,
      time: Number.isFinite(time) && time > 0 ? time : Date.now(),
      orderId: base.orderId,
      value: base.value,
      currency: base.currency,
      properties: { ...base.properties, ...properties },
    });
  if (row.topic === "orders/paid")
    return send(
      metrics.placed,
      "placed-" + base.orderId,
      Date.parse(o.createdAt),
    );
  // The lines listed are the ones sold as preorders: exactly what the buyer
  // removed. Shopify keeps a removed line's original quantity.
  if (row.topic === "preorder/cancelled")
    return send(metrics.cancelled, "cancelled-" + base.orderId, Date.now(), {
      WholeOrder: false,
    });
  if (row.topic === "orders/cancelled") {
    if (!o.cancelledAt) return;
    return send(
      metrics.cancelled,
      "cancelled-" + base.orderId,
      Date.parse(o.cancelledAt),
    );
  }
  if (o.cancelledAt) return;
  // A reschedule is a delay when the date moved later than the last one we
  // saw for this shipment, or than the offer's planned date on first sight.
  const ref = digest(["schedule", shop, row.ref]);
  const seen = d.one(
    "SELECT fulfill_ms FROM klaviyo_schedule WHERE shop=? AND ref=?",
    shop,
    ref,
  );
  const planned = Date.parse(base.properties.ExpectedDate + "T12:00:00Z");
  const previous =
    seen?.fulfill_ms ?? (Number.isFinite(planned) ? planned : null);
  d.run(
    `INSERT INTO klaviyo_schedule(shop,ref,order_id,fulfill_ms,seen) VALUES(?,?,?,?,?)
     ON CONFLICT(shop,ref) DO UPDATE SET fulfill_ms=excluded.fulfill_ms,seen=excluded.seen`,
    shop,
    ref,
    base.orderId,
    row.stamp,
    Date.now(),
  );
  if (previous !== null && row.stamp <= previous) return;
  const date = (ms) => new Date(ms).toISOString().slice(0, 10);
  return send(
    metrics.delayed,
    "delayed-" + base.orderId + "-" + row.stamp,
    Date.now(),
    {
      NewShipDate: date(row.stamp),
      PreviousShipDate: previous === null ? null : date(previous),
    },
  );
}

// A bounded number of recorded webhooks per pass. A Shopify read that fails
// is tried again with backoff and dropped after five attempts.
export async function processOrders(ctx) {
  const { d, shop } = ctx;
  const rows = d.all(
    `SELECT topic,ref,stamp,attempts FROM klaviyo_inbox
     WHERE shop=? AND next_at<=? ORDER BY received LIMIT 10`,
    shop,
    Date.now(),
  );
  if (rows.length) ctx.v.audit(shop, "klaviyo_order_events");
  for (const row of rows) {
    const where = "shop=? AND topic=? AND ref=? AND stamp=?";
    const key = [shop, row.topic, row.ref, row.stamp];
    try {
      await handle(ctx, row);
      d.run(`DELETE FROM klaviyo_inbox WHERE ${where}`, ...key);
    } catch {
      if (row.attempts >= 4)
        d.run(`DELETE FROM klaviyo_inbox WHERE ${where}`, ...key);
      else
        d.run(
          `UPDATE klaviyo_inbox SET attempts=attempts+1,next_at=? WHERE ${where}`,
          Date.now() + 60000 * 2 ** row.attempts,
          ...key,
        );
    }
  }
}

export function expireOrders(d, shop, now) {
  const day = 86400000;
  const inbox = d.run(
    `DELETE FROM klaviyo_inbox WHERE shop=? AND rowid IN (
       SELECT rowid FROM klaviyo_inbox WHERE shop=? AND received<=? LIMIT 500)`,
    shop,
    shop,
    now - 2 * day,
  ).changes;
  const schedule = d.run(
    `DELETE FROM klaviyo_schedule WHERE shop=? AND rowid IN (
       SELECT rowid FROM klaviyo_schedule WHERE shop=? AND seen<=? LIMIT 500)`,
    shop,
    shop,
    now - 180 * day,
  ).changes;
  return inbox === 500 || schedule === 500;
}
