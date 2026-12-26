// Billing text message segments to the merchant through Shopify (parity row
// 66). The app is on Shopify App Pricing, where usage is billed by a usage
// meter fed through the App Events API and the Billing API
// (usage records, capped amounts) is not available there. The plans feature
// already owns that path: its charge ledger (plans_charges), its transport
// and its rule that the plan is read again just before anything is sent.
// This file only decides WHICH segments go into WHICH batch, once.
//
// Rules:
// - Nothing here runs unless FEATURE_PLANS=1, the subscription carries the
//   segment meter at one flat price, the cycle is an open monthly one and
//   there is no trial (usageTerms in ../plans/meter.js). Otherwise texts are
//   sent and metered exactly as before and nothing is billed.
// - The owner accepted a price per segment when saving the settings
//   (sms_settings.bill_micros, bill_at). A segment sent before that, or at a
//   meter price above it, is never billed.
// - Every text gets exactly one verdict, in sms_messages.bill: the
//   idempotency key of the one batch it is in, or "-" and the reason it is
//   not billed. A verdict is never changed, so no segment is billed twice.
// - A batch is one usage event whose quantity is its segments. The intent
//   row and the marks on its texts commit together, before any request.
// - Every doubt is resolved in the merchant's favour: an unproven send, a
//   price that differs from the meter's, a closed cycle and a plan that
//   could not be verified for a day are all left unbilled.
import * as meter from "../plans/meter.js";

const day = 86400000;
// batch: the least time between two batches of one shop. hold: how long a
// text waits for the plan to be verified before it is left unbilled.
// size: texts per batch. Tests change these.
export const pacing = { batch: 10 * 60000, hold: day, size: 200 };
// Ten-thousandths of a dollar (plans) to millionths (this feature).
const micros = (units) => units * 100;

// The terms on which segments can be billed now, or { active:false, reason }.
export function terms(ctx, now) {
  if (ctx.env.FEATURE_PLANS !== "1") return { active: false, reason: "off" };
  try {
    return meter.usageTerms(ctx.d, ctx.env, ctx.shop, "sms", now);
  } catch {
    // The plans feature is not installed in this process.
    return { active: false, reason: "off" };
  }
}

// True when this shop's texts are being billed through Shopify right now.
const billing = (settings, t) =>
  t.active &&
  Number.isSafeInteger(settings?.bill_micros) &&
  settings.bill_micros >= micros(t.unit);

// Cost of the texts of this cycle that have no verdict yet, plus the ones
// still in flight, in millionths of a dollar.
function open(d, shop, since) {
  return (
    d.one(
      `SELECT coalesce(sum(cost_micros),0) n FROM sms_messages WHERE shop=? AND (
         (charged=1 AND bill IS NULL AND started>=?)
         OR (charged=0 AND state IN('sending','retry','uncertain')))`,
      shop,
      since,
    )?.n ?? 0
  );
}

// Why one more text costing `cost` may not be sent while texts are billed
// through Shopify: "budget" when the owner's SMS budget would be exceeded
// within the billing cycle, "cap" when their spending cap for all usage
// charges would be. null when it may be sent, or when nothing is billed (the
// calendar-month budget then applies alone, as before).
export function stop(ctx, settings, cost, now) {
  const t = terms(ctx, now);
  if (!billing(settings, t)) return null;
  const totals = meter.batchTotals(ctx.d, ctx.shop, "sms", t.period);
  const waiting = open(ctx.d, ctx.shop, t.period.start);
  if (
    micros(totals.billed.amount + totals.waiting.amount) + waiting + cost >
    settings.cap_micros
  )
    return "budget";
  if (t.cap != null && micros(t.committed) + waiting + cost > micros(t.cap))
    return "cap";
  return null;
}

// The price the owner accepts when saving the settings, from a plan read at
// that moment: millionths of a dollar per segment, null when the plan has no
// segment meter, undefined when the plan could not be read (the earlier
// acceptance then stands).
export async function offered(ctx) {
  if (ctx.env.FEATURE_PLANS !== "1") return undefined;
  try {
    const plan = await ctx.entitlement();
    if (plan?.allowed !== true) return undefined;
    return plan.sms?.unit > 0 ? Math.round(plan.sms.unit * 1e6) : null;
  } catch {
    return undefined;
  }
}

// Give every text whose segment count is final its verdict, and write at
// most one batch. Synchronous and local: the plans worker sends the batch.
export function bill(ctx, settings, now) {
  if (ctx.env.FEATURE_PLANS !== "1") return;
  const { d, shop } = ctx;
  const rows = d.all(
    `SELECT mid,segments,cost_micros,started,state,counted FROM sms_messages
     WHERE shop=? AND charged=1 AND counted IN(1,2) AND bill IS NULL
     ORDER BY started,mid LIMIT ?`,
    shop,
    pacing.size,
  );
  if (!rows.length) return;
  const mark = (mid, reason) =>
    d.run(
      "UPDATE sms_messages SET bill=? WHERE mid=? AND bill IS NULL",
      "-" + reason,
      mid,
    );
  const t = terms(ctx, now);
  if (!t.active) {
    // No meter, a trial or no monthly cycle will not change for a text that
    // is already sent. An unverified plan may: wait for it, up to a day.
    const lasting = ["no_meter", "trial", "cycle"].includes(t.reason);
    for (const row of rows)
      if (lasting || now - row.started > pacing.hold) mark(row.mid, t.reason);
    return;
  }
  const unit = micros(t.unit);
  const accepted =
    Number.isSafeInteger(settings?.bill_micros) &&
    settings.bill_micros >= unit &&
    Number.isSafeInteger(settings.bill_at);
  // What the owner's cap on all usage charges still allows.
  let room = t.cap == null ? Infinity : t.cap - t.committed;
  const batch = [];
  for (const row of rows) {
    const reason =
      !accepted || row.started < settings.bill_at
        ? "consent"
        : row.started < t.period.start || row.started >= t.period.end
          ? "period"
          : // counted 2: the provider never gave a count. Only a delivery
            // report then proves the text left.
            row.counted !== 1 &&
              !["delivered", "undelivered"].includes(row.state)
            ? "unproven"
            : !(row.segments > 0) ||
                Math.round(row.cost_micros / row.segments) !== unit
              ? "price"
              : row.segments * t.unit > room
                ? "cap"
                : null;
    if (reason) mark(row.mid, reason);
    else {
      batch.push(row);
      room -= row.segments * t.unit;
    }
  }
  if (!batch.length) return;
  // One event per batch: wait for more texts unless the batch is full or
  // the cycle is about to close (a later event would not be billed).
  const { last } = meter.batchTotals(d, shop, "sms", t.period);
  if (
    batch.length < pacing.size &&
    last != null &&
    now - last < pacing.batch &&
    t.period.end - now > 2 * pacing.batch
  )
    return;
  d.atomic(() => {
    const id = meter.recordBatch(
      d,
      shop,
      "sms",
      {
        quantity: batch.reduce((sum, row) => sum + row.segments, 0),
        unit: t.unit,
        // When the usage happened: the newest text of the batch, which is
        // inside the cycle and never in the future.
        at: Math.min(now, Math.max(...batch.map((row) => row.started))),
        period: t.period.start,
      },
      now,
    );
    for (const row of batch)
      if (
        !d.run(
          "UPDATE sms_messages SET bill=? WHERE mid=? AND bill IS NULL AND charged=1 AND segments=?",
          id,
          row.mid,
          row.segments,
        ).changes
      )
        throw Error("Batch changed");
  });
}

// What the panel shows. null with FEATURE_PLANS off: nothing about billing
// is then said at all.
export function view(ctx, settings, cheapest, now) {
  if (ctx.env.FEATURE_PLANS !== "1") return null;
  const t = terms(ctx, now);
  if (!t.active) return { active: false, reason: t.reason };
  const { d, shop } = ctx;
  const totals = meter.batchTotals(d, shop, "sms", t.period);
  const texts = d.one(
    `SELECT
     coalesce(sum(CASE WHEN bill IS NULL THEN segments END),0) ws,
     coalesce(sum(CASE WHEN bill IS NULL THEN cost_micros END),0) wm,
     coalesce(sum(CASE WHEN bill LIKE '-%' THEN segments END),0) us,
     coalesce(sum(CASE WHEN bill LIKE '-%' THEN cost_micros END),0) um
     FROM sms_messages WHERE shop=? AND charged=1 AND started>=?`,
    shop,
    t.period.start,
  );
  const usd = (value) => Math.round(value) / 1e6;
  const accepted = billing(settings, t);
  return {
    active: true,
    // Billed only once the owner saved the settings at this price.
    accepted,
    unitUsd: t.unit / 1e4,
    periodEnd: t.period.end,
    billed: {
      segments: totals.billed.quantity,
      usd: usd(micros(totals.billed.amount)),
    },
    // Batches on their way to Shopify, and texts not in a batch yet.
    pending: {
      segments: totals.waiting.quantity + (accepted ? texts.ws : 0),
      usd: usd(micros(totals.waiting.amount) + (accepted ? texts.wm : 0)),
    },
    // Sent and never charged: batches Shopify did not take, and texts left
    // out of every batch.
    unbilled: {
      segments: totals.unbilled.quantity + texts.us + (accepted ? 0 : texts.ws),
      usd: usd(
        micros(totals.unbilled.amount) + texts.um + (accepted ? 0 : texts.wm),
      ),
    },
    // What Shopify itself reports as billed on the meter in this cycle.
    reported: t.reported,
    stopped: settings?.enabled ? stop(ctx, settings, cheapest, now) : null,
  };
}
