// Monthly metering of preorder orders and alerts sent, the limit gate and the
// overage ledger. Everything here is local SQLite: no network, no Shopify.
//
// Rules this file enforces:
// - A plan is never changed here or anywhere else in the app.
// - At a limit only NEW preorders or NEW alert signups pause (planGate).
//   Recorded orders and alerts that are already queued are never touched.
// - A unit above the included amount is billed only when the store owner
//   chose overage, at a unit price no higher than the one they accepted,
//   inside an active billing cycle and under their own spending cap.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fromUnits, toUnits } from "./tiers.js";

const day = 86400000;
export const KINDS = Object.freeze(["orders", "alerts"]);
// Units another feature meters itself and bills in batches through the same
// charge ledger and transport: text message segments (features/sms). They
// have no included amount and no limit gate here.
export const BATCH_KINDS = Object.freeze(["sms"]);
// Usage rows are kept for three periods, then deleted by expire().
export const RETENTION = 90 * day;
// A snapshot older than this no longer authorizes a charge.
export const FRESH = day;

// Pausing at a limit only happens where the storefront routes in server.js
// consult planGate(). This feature may not edit server.js, so it reads once
// whether those calls exist and words everything accordingly: nothing is
// called "paused" while nothing can pause. Tests set `enforced` directly.
export const wiring = {
  enforced: (() => {
    try {
      return /\bplanGate\s*\(/.test(
        readFileSync(new URL("../../server.js", import.meta.url), "utf8"),
      );
    } catch {
      return false;
    }
  })(),
};

const kitTable =
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='feature_mail'";

export function migrate(db, { enabled = false } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plans_usage(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN('orders','alerts')),
      key TEXT NOT NULL,at INTEGER NOT NULL,recorded INTEGER NOT NULL,
      PRIMARY KEY(shop,kind,key));
    CREATE INDEX IF NOT EXISTS plans_usage_period ON plans_usage(shop,kind,at);
    CREATE TABLE IF NOT EXISTS plans_state(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      orders_mode TEXT NOT NULL DEFAULT 'pause' CHECK(orders_mode IN('pause','overage')),
      alerts_mode TEXT NOT NULL DEFAULT 'pause' CHECK(alerts_mode IN('pause','overage')),
      cap REAL,consent TEXT,language TEXT,
      snapshot TEXT,checked INTEGER,shop_gid TEXT,
      mail_updated INTEGER NOT NULL DEFAULT 0,mail_job TEXT NOT NULL DEFAULT '',
      sweep_since INTEGER,sweep_cursor TEXT,sweep_started INTEGER,swept INTEGER,
      orders_failed INTEGER NOT NULL DEFAULT 0,warned TEXT);
    CREATE TABLE IF NOT EXISTS plans_events(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,received INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,order_id));
  `);
  // One usage event to Shopify. unit is the price of one unit and quantity
  // how many the event carries: always 1 for an order or an alert, the
  // number of segments for a batch of text messages (kind 'sms').
  const charges = (name) => `CREATE TABLE IF NOT EXISTS ${name}(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('orders','alerts','sms')),
      key TEXT NOT NULL,at INTEGER NOT NULL,unit INTEGER NOT NULL,
      period INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','sending','retry','accepted','failed','expired')),
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity>0),
      PRIMARY KEY(shop,id),UNIQUE(shop,kind,key))`;
  db.exec(charges("plans_charges"));
  // A table created before text messages were billed allows two kinds only
  // and has no quantity. SQLite cannot widen a CHECK, so the rows are copied
  // into the current shape, in one transaction.
  if (
    !db
      .prepare("PRAGMA table_info(plans_charges)")
      .all()
      .some((column) => column.name === "quantity")
  ) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DROP TABLE IF EXISTS plans_charges_next");
      db.exec(charges("plans_charges_next"));
      db.exec(`INSERT INTO plans_charges_next(shop,id,kind,key,at,unit,period,state,attempts,created,updated)
        SELECT shop,id,kind,key,at,unit,period,state,attempts,created,updated FROM plans_charges`);
      db.exec("DROP TABLE plans_charges");
      db.exec("ALTER TABLE plans_charges_next RENAME TO plans_charges");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS plans_charges_open ON plans_charges(shop,state,created);
    CREATE INDEX IF NOT EXISTS plans_charges_period ON plans_charges(shop,period,kind);
  `);
  const columns = db.prepare("PRAGMA table_info(plans_state)").all();
  if (!columns.some((column) => column.name === "sweep_done"))
    db.exec("ALTER TABLE plans_state ADD COLUMN sweep_done INTEGER");
  if (!columns.some((column) => column.name === "waitlist_from"))
    db.exec("ALTER TABLE plans_state ADD COLUMN waitlist_from INTEGER");
  if (!columns.some((column) => column.name === "waitlist_updated"))
    db.exec(
      "ALTER TABLE plans_state ADD COLUMN waitlist_updated INTEGER DEFAULT 0",
    );
  if (!columns.some((column) => column.name === "waitlist_row"))
    db.exec(
      "ALTER TABLE plans_state ADD COLUMN waitlist_row INTEGER DEFAULT 0",
    );

  // Never backfill receipts from before this coverage existed or from an
  // interval with plans off. Preserve the boundary across ordinary restarts.
  if (!enabled || !db.prepare(kitTable).get()) {
    db.exec(`
      DROP TRIGGER IF EXISTS plans_waitlist_start;
      UPDATE plans_state SET waitlist_from=NULL WHERE waitlist_from IS NOT NULL;
    `);
    return;
  }
  db.exec(`INSERT OR IGNORE INTO plans_state(shop)
    SELECT DISTINCT shop FROM feature_mail
    WHERE feature='alert-triggers' AND key GLOB 'wl.*'`);
  db.prepare(
    "UPDATE plans_state SET waitlist_from=? WHERE waitlist_from IS NULL",
  ).run(Date.now() + 1);
  // Mark a new shop's first attempt even if it precedes the first plan
  // check and the process restarts before the next worker pass.
  db.exec(`CREATE TRIGGER IF NOT EXISTS plans_waitlist_start
    AFTER INSERT ON feature_mail
    WHEN NEW.feature='alert-triggers' AND NEW.key GLOB 'wl.*' BEGIN
      INSERT OR IGNORE INTO plans_state(shop,waitlist_from) VALUES(NEW.shop,0);
    END;`);
}

export function state(d, shop) {
  const row = d.one("SELECT * FROM plans_state WHERE shop=?", shop);
  if (!row) return null;
  const parse = (value) => {
    try {
      return value ? JSON.parse(value) : null;
    } catch {
      return null;
    }
  };
  return {
    ...row,
    snapshot: parse(row.snapshot),
    consent: parse(row.consent),
    warned: parse(row.warned),
  };
}
export function ensure(d, shop) {
  d.run(
    "INSERT OR IGNORE INTO plans_state(shop,waitlist_from) VALUES(?,0)",
    shop,
  );
  return state(d, shop);
}

// Keep only what the gate and the usage card need from entitlement().
export function saveSnapshot(d, shop, billing, now) {
  ensure(d, shop);
  const snapshot =
    billing?.allowed === true && billing.tier && billing.limits
      ? {
          tier: billing.tier,
          limits: {
            orders: billing.limits.orders ?? null,
            alerts: billing.limits.alerts ?? null,
          },
          price: billing.price ?? 0,
          cycle: billing.cycle ?? null,
          trial: billing.trial ?? null,
          ending: billing.ending === true,
          pending: billing.pending ?? null,
          overage: billing.overage ?? null,
          reported: billing.reported ?? null,
          // The flat price per text message segment, when the subscription
          // carries that meter.
          ...(billing.sms?.unit > 0
            ? {
                sms: {
                  unit: billing.sms.unit,
                  reported: billing.sms.reported ?? null,
                },
              }
            : {}),
          billingPeriod: billing.billingPeriod ?? null,
          // The plan part of the next charge as billing.js verified it.
          charge:
            billing.charge && typeof billing.charge === "object"
              ? {
                  plan:
                    typeof billing.charge.plan === "number"
                      ? billing.charge.plan
                      : null,
                  reason: billing.charge.reason ?? null,
                  discounted: billing.charge.discounted === true,
                }
              : null,
        }
      : null;
  d.run(
    "UPDATE plans_state SET snapshot=?,checked=? WHERE shop=?",
    snapshot && JSON.stringify(snapshot),
    now,
    shop,
  );
  return snapshot;
}

function utcMonth(now) {
  const date = new Date(now);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return {
    start,
    end: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
    cycle: false,
  };
}
// A monthly Shopify billing cycle is 30 days. Anything longer (a yearly
// plan) cannot be the metering period: the included amounts are monthly, and
// Shopify does not combine usage charges with yearly billing.
const CYCLE_MAX = 32 * day;
// The metering period that contains `now`.
// - Inside a monthly Shopify billing cycle: that cycle (cycle: true). Only
//   such a period can carry overage charges.
// - After the snapshot's monthly cycle ended and before the next plan check
//   succeeds: the period that follows it, of the same length, and unbillable
//   (cycle: false). The count therefore resets exactly once, at the cycle
//   end, whether or not Shopify can be reached at that moment, and the
//   refreshed snapshot (whose cycle starts where the old one ended) continues
//   the same period.
// - Otherwise (free plans without a cycle, trials, yearly billing): the UTC
//   calendar month, unbillable.
export function periodOf(snapshot, now) {
  const cycle = snapshot?.cycle;
  if (
    cycle &&
    Number.isSafeInteger(cycle.start) &&
    Number.isSafeInteger(cycle.end) &&
    cycle.end > cycle.start &&
    cycle.end - cycle.start <= CYCLE_MAX &&
    cycle.start <= now
  ) {
    if (now < cycle.end)
      return { start: cycle.start, end: cycle.end, cycle: true };
    const length = cycle.end - cycle.start;
    const start = cycle.end + Math.floor((now - cycle.end) / length) * length;
    return { start, end: start + length, cycle: false };
  }
  return utcMonth(now);
}

export function used(d, shop, kind, period) {
  return d.one(
    "SELECT count(*) n FROM plans_usage WHERE shop=? AND kind=? AND at>=? AND at<?",
    shop,
    kind,
    period.start,
    period.end,
  ).n;
}

// Usage already committed in a period, in ten-thousandths of a dollar.
// Pending and retrying charges count: they will be billed. Without a kind it
// is everything the store will be charged for usage, text messages included,
// which is what the owner's spending cap is compared with.
export function committed(d, shop, period, kind) {
  return (
    d.one(
      `SELECT coalesce(sum(unit*quantity),0) n FROM plans_charges WHERE shop=? AND period=?
       AND state IN('pending','sending','retry','accepted')` +
        (kind ? " AND kind=?" : ""),
      ...[shop, period.start, ...(kind ? [kind] : [])],
    ).n ?? 0
  );
}

// Existing choices have a single acceptance time. New choices keep the
// start of each meter's uninterrupted consent, so editing one choice does
// not move the other one's start. A pause or a higher rate needs a new start.
function consentStart(row, kind) {
  const consent = row?.consent;
  return consent?.since ? consent.since[kind] : consent?.at;
}
export function nextConsent(row, input, rates, now) {
  const consent = { at: now, since: {} };
  for (const kind of KINDS) {
    const rate = input[kind] === "overage" ? rates[kind] : null;
    consent[kind] = rate;
    if (rate == null) continue;
    const prior = consentStart(row, kind);
    consent.since[kind] =
      row[kind + "_mode"] === "overage" &&
      row.consent?.[kind] >= rate &&
      Number.isSafeInteger(prior)
        ? prior
        : now;
  }
  return consent;
}

// The gate checks prospective usage. The ledger checks when the order was
// placed or alert sent, which can precede its webhook or sweep by hours.
function billable(d, shop, row, kind, period, now, at = now) {
  const snapshot = row?.snapshot;
  const unit = snapshot?.overage?.[kind];
  const since = consentStart(row, kind);
  if (
    !snapshot ||
    row[kind + "_mode"] !== "overage" ||
    !Number.isSafeInteger(since) ||
    at < since ||
    !(unit > 0) ||
    !period.cycle ||
    snapshot.trial ||
    !(now - row.checked < FRESH) ||
    // The owner accepted a unit price. A higher one needs a new choice.
    !(row.consent?.[kind] >= unit)
  )
    return false;
  if (row.cap == null) return true;
  return committed(d, shop, period) + toUnits(unit) <= toUnits(row.cap);
}

// The limit gate. Synchronous and local, so the storefront paths can call it
// on every request:
//   planGate(d, env, shop, "orders")  before offering a NEW preorder
//   planGate(d, env, shop, "alerts")  before accepting a NEW alert signup
// Pausing is fail-open: it never blocks on missing evidence. With the flag
// off, no verified plan, no limit, or a plan that could not be verified for a
// day (FRESH), the answer is allowed. Charging is the opposite (billable()):
// without fresh proof no charge is written, so a unit counted on stale
// evidence is not billed. reason is one of "off", "unverified", "unlimited",
// "within", "stale", "overage", "limit".
export function planGate(d, env, shop, kind, now = Date.now()) {
  if (!KINDS.includes(kind)) throw TypeError("Unknown usage kind");
  if (env?.FEATURE_PLANS !== "1") return { allowed: true, reason: "off" };
  const row = state(d, shop);
  const snapshot = row?.snapshot;
  if (!snapshot) return { allowed: true, reason: "unverified" };
  const limit = snapshot.limits[kind];
  if (limit == null) return { allowed: true, reason: "unlimited" };
  const period = periodOf(snapshot, now);
  if (used(d, shop, kind, period) < limit)
    return { allowed: true, reason: "within" };
  // The plan may have been upgraded since it was last verified. A store is
  // not paused on evidence that old.
  if (!(now - row.checked < FRESH)) return { allowed: true, reason: "stale" };
  if (billable(d, shop, row, kind, period, now))
    return { allowed: true, reason: "overage" };
  return { allowed: false, reason: "limit" };
}

// The terms on which a batch kind (text message segments) can be billed
// right now, or why it cannot. Fail-closed like billable(): without a meter
// on the subscription, fresh proof, an open monthly cycle and no trial,
// nothing is billed. unit, cap and committed are ten-thousandths of a dollar.
export function usageTerms(d, env, shop, kind, now = Date.now()) {
  if (!BATCH_KINDS.includes(kind)) throw TypeError("Unknown usage kind");
  const no = (reason) => ({ active: false, reason });
  if (env?.FEATURE_PLANS !== "1") return no("off");
  const row = state(d, shop);
  const snapshot = row?.snapshot;
  if (!snapshot) return no("unverified");
  const unit = snapshot[kind]?.unit;
  if (!(unit > 0)) return no("no_meter");
  if (!(now - row.checked < FRESH)) return no("stale");
  if (snapshot.trial) return no("trial");
  const period = periodOf(snapshot, now);
  if (!period.cycle) return no("cycle");
  return {
    active: true,
    unit: toUnits(unit),
    period,
    cap: row.cap == null ? null : toUnits(row.cap),
    committed: committed(d, shop, period),
    reported: snapshot[kind].reported ?? null,
  };
}

// Record the intent to bill `quantity` units of a batch kind as ONE usage
// event, before any request to Shopify. Call it inside the transaction that
// marks the batched units, so a unit is in exactly one batch. Returns the
// idempotency key of the batch, which is also the handle the units keep.
export function recordBatch(
  d,
  shop,
  kind,
  { quantity, unit, at, period },
  now = Date.now(),
) {
  if (!BATCH_KINDS.includes(kind)) throw TypeError("Unknown usage kind");
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000000)
    throw TypeError("Invalid batch quantity");
  if (!Number.isSafeInteger(unit) || unit < 1)
    throw TypeError("Invalid unit price");
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(period))
    throw TypeError("Invalid usage time");
  const id = chargeId();
  d.run(
    `INSERT INTO plans_charges(shop,id,kind,key,at,unit,period,state,created,updated,quantity)
     VALUES(?,?,?,?,?,?,?,'pending',?,?,?)`,
    shop,
    id,
    kind,
    "batch:" + id,
    at,
    unit,
    period,
    now,
    now,
    quantity,
  );
  return id;
}

// What became of the batches of one kind in a period: units and money (in
// ten-thousandths of a dollar) accepted by Shopify, still on their way, and
// ended without being billed. `last` is when the newest batch was written.
export function batchTotals(d, shop, kind, period) {
  if (!BATCH_KINDS.includes(kind)) throw TypeError("Unknown usage kind");
  const row = d.one(
    `SELECT
     coalesce(sum(CASE WHEN state='accepted' THEN quantity END),0) bq,
     coalesce(sum(CASE WHEN state='accepted' THEN unit*quantity END),0) bm,
     coalesce(sum(CASE WHEN state IN('pending','sending','retry') THEN quantity END),0) wq,
     coalesce(sum(CASE WHEN state IN('pending','sending','retry') THEN unit*quantity END),0) wm,
     coalesce(sum(CASE WHEN state IN('failed','expired') THEN quantity END),0) uq,
     coalesce(sum(CASE WHEN state IN('failed','expired') THEN unit*quantity END),0) um,
     max(created) last
     FROM plans_charges WHERE shop=? AND kind=? AND period=?`,
    shop,
    kind,
    period.start,
  );
  return {
    billed: { quantity: row.bq, amount: row.bm },
    waiting: { quantity: row.wq, amount: row.wm },
    unbilled: { quantity: row.uq, amount: row.um },
    last: row.last ?? null,
  };
}

// The idempotency key of one usage charge. Random, so it reveals nothing
// about the order or message it bills. It is stored with the intent and
// reused on every retry.
export function chargeId() {
  return "ps_" + randomBytes(24).toString("hex");
}

// Count one unit, once. `key` identifies the unit (a numeric order ID or a
// mail job ID), so a webhook replay, a sweep and a retry all land on the same
// row. When the unit is above the included amount and the owner chose
// overage, the charge intent is written in the same transaction, before any
// request to Shopify. Returns "duplicate", "counted" or "billable".
export function recordUsage(d, shop, kind, key, at, now = Date.now()) {
  if (!KINDS.includes(kind)) throw TypeError("Unknown usage kind");
  if (typeof key !== "string" || !/^[A-Za-z0-9:_-]{1,80}$/.test(key))
    throw TypeError("Invalid usage key");
  if (!Number.isSafeInteger(at)) throw TypeError("Invalid usage time");
  let result;
  d.atomic(() => {
    result = (() => {
      const inserted = d.run(
        "INSERT OR IGNORE INTO plans_usage(shop,kind,key,at,recorded) VALUES(?,?,?,?,?)",
        shop,
        kind,
        key,
        at,
        now,
      ).changes;
      if (!inserted) return "duplicate";
      const row = state(d, shop);
      const snapshot = row?.snapshot;
      const limit = snapshot?.limits?.[kind];
      if (limit == null) return "counted";
      const period = periodOf(snapshot, now);
      // A unit from a closed period is counted there and never billed.
      if (at < period.start || at >= period.end) return "counted";
      if (used(d, shop, kind, period) <= limit) return "counted";
      if (!billable(d, shop, row, kind, period, now, at)) return "counted";
      d.run(
        `INSERT OR IGNORE INTO plans_charges(shop,id,kind,key,at,unit,period,state,created,updated)
       VALUES(?,?,?,?,?,?,?,'pending',?,?)`,
        shop,
        chargeId(),
        kind,
        key,
        at,
        toUnits(snapshot.overage[kind]),
        period.start,
        now,
        now,
      );
      return "billable";
    })();
  });
  return result;
}

// The two initial waitlist alerts use feature-kit, never mail_jobs. Only
// wl.<positive sequence> is an initial notification. wc. confirmations,
// fu. reminders and every other feature are deliberately outside the meter.
// Read the acceptance receipt, not a buyer record that can be withdrawn.
export function readWaitlistAlerts(ctx, row) {
  const { env, d, shop, now } = ctx;
  if (
    env?.FEATURE_PLANS !== "1" ||
    !Number.isSafeInteger(row?.waitlist_from) ||
    !d.one(kitTable)
  )
    return;
  const accepted = d.all(
    `SELECT rowid,key,started,updated FROM feature_mail
     WHERE shop=? AND feature='alert-triggers' AND state='accepted'
       AND key GLOB 'wl.[1-9]*' AND substr(key,4) NOT GLOB '*[^0-9]*'
       AND length(key)<=22 AND length(provider_tag)=64
       AND provider_tag NOT GLOB '*[^a-f0-9]*'
       AND updated>? AND started>=? AND started<=updated AND updated<?
       AND (updated,rowid)>(?,?)
     ORDER BY updated,rowid LIMIT 200`,
    shop,
    now - 30 * day,
    row.waitlist_from,
    now,
    row.waitlist_updated,
    row.waitlist_row,
  );
  // Only advance once the entire batch is durable. A crash replays a batch
  // with the same opaque usage IDs. Leave the open millisecond for next time.
  for (const receipt of accepted) {
    const key = createHash("sha256")
      .update(JSON.stringify([shop, receipt.key]))
      .digest("hex");
    recordUsage(d, shop, "alerts", "wl:" + key, receipt.started, now);
  }
  const last = accepted.at(-1);
  if (last)
    d.run(
      "UPDATE plans_state SET waitlist_updated=?,waitlist_row=? WHERE shop=?",
      last.updated,
      last.rowid,
      shop,
    );
}

const level = (count, limit) =>
  limit == null
    ? "ok"
    : count >= limit
      ? "limit"
      : count >= limit * 0.8
        ? "near"
        : "ok";

// Everything the usage card shows, from local rows only.
export function summary(d, env, shop, now = Date.now()) {
  const row = state(d, shop);
  const snapshot = row?.snapshot;
  if (!snapshot) return { verified: false };
  const period = periodOf(snapshot, now);
  const usage = {};
  let overage = 0;
  for (const kind of KINDS) {
    const limit = snapshot.limits[kind];
    const count = used(d, shop, kind, period);
    const billed = committed(d, shop, period, kind);
    overage += billed;
    const gate = planGate(d, { FEATURE_PLANS: "1" }, shop, kind, now);
    usage[kind] = {
      used: count,
      limit,
      level: level(count, limit),
      mode: row[kind + "_mode"],
      // "Paused" is only said where the storefront really consults the gate.
      paused: wiring.enforced && !gate.allowed,
      atLimit: !gate.allowed,
      // Units above the included amount that were not billed stay free.
      extra: limit == null ? 0 : Math.max(0, count - limit),
      billedUnits: d.one(
        `SELECT count(*) n FROM plans_charges WHERE shop=? AND period=? AND kind=?
         AND state IN('pending','sending','retry','accepted')`,
        shop,
        period.start,
        kind,
      ).n,
      billed: fromUnits(billed),
      unit: snapshot.overage?.[kind] ?? null,
      accepted: row.consent?.[kind] ?? null,
    };
  }
  // Text message segments billed in this cycle are part of the same charge.
  const texts = committed(d, shop, period, "sms");
  overage += texts;
  const sms = texts ? { sms: fromUnits(texts) } : {};
  // The next charge. Shopify bills the plan in advance and usage in arrears,
  // so the charge at the end of this cycle is the next cycle's plan price
  // (after any discount or scheduled plan change) plus this cycle's overage.
  // When billing.js could not prove the plan amount, no amount is shown.
  const charge = snapshot.charge;
  const known = typeof charge?.plan === "number";
  const doubt = { unknown: charge?.reason ?? "unverified" };
  const flags = {
    ...(known && charge.discounted ? { discounted: true } : {}),
    ...(snapshot.pending ? { pending: snapshot.pending } : {}),
  };
  let next;
  if (snapshot.tier === "free" && !snapshot.price && !snapshot.pending)
    next = { amount: 0, date: null, plan: 0, overage: 0 };
  else if (snapshot.trial)
    next = {
      amount: known ? charge.plan : null,
      date: snapshot.trial.ends,
      plan: known ? charge.plan : null,
      overage: 0,
      trial: true,
      ...(known ? {} : doubt),
      ...flags,
    };
  else if (period.cycle) {
    if (snapshot.ending)
      next = {
        amount: fromUnits(overage),
        date: period.end,
        plan: 0,
        overage: fromUnits(overage),
        ending: true,
        ...sms,
      };
    else
      next = {
        amount: known ? fromUnits(toUnits(charge.plan) + overage) : null,
        date: period.end,
        plan: known ? charge.plan : null,
        overage: fromUnits(overage),
        ...(known ? {} : doubt),
        ...flags,
        ...sms,
      };
  } else next = null;
  const open = d.one(
    `SELECT count(CASE WHEN state IN('pending','sending','retry') THEN 1 END) waiting,
     count(CASE WHEN state IN('failed','expired') THEN 1 END) unbilled
     FROM plans_charges WHERE shop=? AND period=? AND kind IN('orders','alerts')`,
    shop,
    period.start,
  );
  return {
    verified: true,
    tier: snapshot.tier,
    price: snapshot.price,
    monthly: snapshot.billingPeriod === "EVERY_30_DAYS",
    enforced: wiring.enforced,
    trial: snapshot.trial,
    ending: snapshot.ending,
    pending: snapshot.pending,
    period,
    usage,
    cap: row.cap,
    next,
    reported: snapshot.reported,
    charges: { waiting: open.waiting, unbilled: open.unbilled },
    checked: row.checked,
    // The plan could not be verified for a day: nothing pauses, nothing is
    // billed, and the card says so instead of "paused" or "billed".
    stale: !(now - row.checked < FRESH),
    ordersUnavailable: row.orders_failed >= 3,
  };
}

// Privacy: forget which order a counted unit was. The count stays, the
// identifier does not. Idempotent.
export function forgetOrder(d, shop, orderId) {
  const key = String(orderId);
  if (!/^\d+$/.test(key)) return;
  d.atomic(() => {
    const blank = "redacted:" + randomBytes(12).toString("hex");
    d.run(
      "UPDATE plans_usage SET key=? WHERE shop=? AND kind='orders' AND key=?",
      blank,
      shop,
      key,
    );
    d.run(
      "UPDATE plans_charges SET key=? WHERE shop=? AND kind='orders' AND key=?",
      blank,
      shop,
      key,
    );
    d.run("DELETE FROM plans_events WHERE shop=? AND order_id=?", shop, key);
  });
}

// Retention. Bounded like the built-in purge. Returns true when rows remain.
export function expire(d, shop, now) {
  let more = false;
  for (const [table, column, age] of [
    ["plans_usage", "at", RETENTION],
    ["plans_charges", "created", RETENTION],
    ["plans_events", "received", 7 * day],
  ]) {
    const { changes } = d.run(
      `DELETE FROM ${table} WHERE shop=? AND rowid IN (
        SELECT rowid FROM ${table} WHERE shop=? AND ${column}<? LIMIT 500)`,
      shop,
      shop,
      now - age,
    );
    if (changes === 500) more = true;
  }
  return more;
}
