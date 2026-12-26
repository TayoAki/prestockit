// Shopify Flow integration (parity rows 76 and 96). See README.md beside
// this file for the contract other features use: emit(ctx, shop, topic, payload).
//
// Triggers leave through flow_outbox. A row is written first, sent once from
// tick with flowTriggerReceive, and never sent again automatically when the
// outcome is unknown: Shopify offers no idempotency key and no way to read a
// trigger receipt back.
// A restock alert handed to Flow for delivery stays open, with its address,
// until Shopify confirms the hand-over. If the hand-over provably did not
// happen the alert goes back to email. If the outcome is unknown it waits
// for the merchant's decision and is kept for as long as the alert itself.
// Actions arrive on POST /f/flow/action, signed by Shopify with the app's
// client secret, and are idempotent on Flow's action_run_id.
import { createHmac, timingSafeEqual } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import {
  confirmAvailability,
  notifications,
  recipientDigest,
} from "../../alerts.js";
import { privateAlertLink } from "../../alert-link.js";
import { signLink } from "../../feature-kit.js";
import { rememberMarket, signupGate } from "../markets/gate.js";
import {
  checkGroup,
  domain,
  pause,
  planContents,
  verifyExclusive,
} from "../../shop.js";
import {
  actions,
  messages,
  topicByName,
  topics,
  triggers,
} from "./definitions.js";

const flag = "FEATURE_FLOW";
const minute = 60000;
const day = 86400000;
// A payload is kept only while a person could still decide to send it again.
const payloadLifetime = 7 * day;
const rowLifetime = 30 * day;
const runLifetime = 7 * day;
const maxAttempts = 8;
// "Preorder placed" is deduplicated by rows that live for rowLifetime. An
// order older than this is past that protection (a deposit order's
// orders/paid can arrive months after checkout), so it no longer starts the
// trigger. The margin covers a late webhook and clock differences.
const placedWindow = rowLifetime - 2 * day;
// How long a held alert stays out of the built-in email sender. Refreshed on
// every worker pass, so email resumes by itself soon after the mode or the
// flag is switched off.
const holdFor = 10 * minute;

export const receive = `mutation FlowTrigger($handle:String,$payload:JSON){flowTriggerReceive(handle:$handle,payload:$payload){userErrors{field message}}}`;
export const orderLines = `query FlowOrder($id:ID!,$after:String){order(id:$id){id createdAt updatedAt cancelledAt cancelReason lineItems(first:100,after:$after){nodes{quantity sellingPlan{sellingPlanId}} pageInfo{hasNextPage endCursor}}}}`;
const variantProduct = `query FlowVariant($id:ID!){productVariant(id:$id){product{id}}}`;

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS flow_settings(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      delivery TEXT NOT NULL DEFAULT 'email' CHECK(delivery IN('email','flow')),
      locale TEXT NOT NULL DEFAULT 'en' CHECK(locale IN('en','fr','es')),
      updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS flow_triggers(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      topic TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
      stamped INTEGER NOT NULL,PRIMARY KEY(shop,topic));
    CREATE TABLE IF NOT EXISTS flow_outbox(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      topic TEXT NOT NULL,dedupe TEXT NOT NULL,payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('queued','sending','retry','sent','failed','uncertain')),
      reason TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      order_ref TEXT,recipient TEXT,alert TEXT,UNIQUE(shop,dedupe));
    CREATE INDEX IF NOT EXISTS flow_outbox_due ON flow_outbox(shop,state,next_at);
    CREATE INDEX IF NOT EXISTS flow_outbox_age ON flow_outbox(shop,created);
    CREATE TABLE IF NOT EXISTS flow_orders(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('placed','cancelled')),
      queued INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,done INTEGER,
      PRIMARY KEY(shop,order_id,kind));
    CREATE INDEX IF NOT EXISTS flow_orders_age ON flow_orders(shop,queued);
    CREATE TABLE IF NOT EXISTS flow_offers(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,eta TEXT NOT NULL,PRIMARY KEY(shop,id));
    CREATE TABLE IF NOT EXISTS flow_cursors(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      name TEXT NOT NULL,at INTEGER NOT NULL,code TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(shop,name));
    CREATE TABLE IF NOT EXISTS flow_runs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      run_id TEXT NOT NULL,handle TEXT NOT NULL,variant TEXT,groupid TEXT,
      state TEXT NOT NULL CHECK(state IN('started','writing','done','refused','uncertain')),
      outcome TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,run_id));
    CREATE INDEX IF NOT EXISTS flow_runs_age ON flow_runs(shop,created);
  `);
  // The alert a delivery event belongs to (alerts.code, as in mail_jobs).
  if (
    !db
      .prepare("PRAGMA table_info(flow_outbox)")
      .all()
      .some((column) => column.name === "alert")
  )
    db.exec("ALTER TABLE flow_outbox ADD COLUMN alert TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS flow_outbox_alert ON flow_outbox(shop,alert)",
  );
}

// The alert behind a delivery event is still waiting to be delivered.
// Written against the table name, so it works in any statement on
// flow_outbox without an alias.
const alertOpen = `EXISTS(SELECT 1 FROM alerts a WHERE a.shop=flow_outbox.shop
  AND a.code=flow_outbox.alert AND a.sent IS NULL AND a.attempt<7)`;
// A delivery whose outcome is unknown and whose alert is still open: kept,
// with its payload, until the merchant decides or the alert itself ends.
const undecided = `(alert IS NOT NULL AND state IN('uncertain','sending') AND ${alertOpen})`;

// True once Shopify has told us (lifecycle callback) that the store has an
// enabled workflow starting from this trigger. Until then nothing is queued
// for it, so no event data is stored for a store that does not use Flow.
function listening(d, shop, topic) {
  return (
    d.one(
      "SELECT enabled FROM flow_triggers WHERE shop=? AND topic=?",
      shop,
      topic,
    )?.enabled === 1
  );
}

const keyInput = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);

// The one function other features call. It never throws and never sends:
// it only records the event for the worker. Returns
//   "queued"     recorded, the worker will hand it to Flow
//   "duplicate"  the same key (or, with no key, the same payload) is recorded
//   "unused"     no enabled workflow in this store starts from this trigger
//   "off"        FEATURE_FLOW is not on
//   "invalid"    unknown topic or a payload that does not match its schema
//   "error"      the event could not be recorded
// ctx is any registry context (it needs d, v and env). The shop must come
// from the caller's own authorization, never from a request body.
// options.key identifies one occurrence. Pass a record ID or a webhook event
// ID, never buyer data. Without it the payload itself is the identity, so an
// identical payload within 30 days counts as the same event.
export function emit(ctx, shop, topic, payload, options = {}) {
  try {
    if (ctx?.env?.[flag] !== "1") return "off";
    const definition = Object.hasOwn(triggers, topic) ? triggers[topic] : null;
    const parsed = definition?.schema.safeParse(payload);
    if (!parsed?.success || typeof shop !== "string" || !domain.test(shop))
      return "invalid";
    let key = options?.key;
    if (key === undefined) key = "payload:" + JSON.stringify(parsed.data);
    else if (!keyInput.safeParse(key).success) return "invalid";
    const { d, v, env } = ctx;
    if (!listening(d, shop, topic)) return "unused";
    const dedupe = eventTag(env, shop, topic, key);
    if (
      d.one("SELECT 1 FROM flow_outbox WHERE shop=? AND dedupe=?", shop, dedupe)
    )
      return "duplicate";
    const now = Date.now();
    const data = parsed.data;
    const stored = d.run(
      `INSERT OR IGNORE INTO flow_outbox(shop,topic,dedupe,payload,state,created,updated,order_ref,recipient)
       SELECT shop,?,?,?,'queued',?,?,?,? FROM stores WHERE shop=?`,
      topic,
      dedupe,
      v.seal(shop, data),
      now,
      now,
      data.orderId ?? null,
      data.email ? recipientDigest(env.DATA_KEY, shop, data.email) : null,
      shop,
    );
    return stored.changes === 1 ? "queued" : "error";
  } catch {
    return "error";
  }
}
function eventTag(env, shop, topic, key) {
  return signLink(env, "flow-event", [shop, topic, key]);
}

function settings(d, shop) {
  return (
    d.one("SELECT delivery,locale FROM flow_settings WHERE shop=?", shop) ?? {
      delivery: "email",
      locale: "en",
    }
  );
}
// Flow delivery is in effect only while a workflow is there to receive the
// alert. Otherwise the built-in email keeps working.
function flowDelivery(d, shop) {
  return (
    settings(d, shop).delivery === "flow" &&
    listening(d, shop, "restock_alert_delivery")
  );
}

// Keep waiting alerts out of the built-in email sender. That sender only
// mails an alert it has seen on two consecutive passes with a due retry
// time; this runs between those passes (and when the mode is saved), so a
// held alert is never a candidate. An alert that email already started on
// (it has a mail job) is left to email, and so is one whose hand-over to
// Flow provably did not happen or that the merchant sent back to email
// (its delivery event is 'failed').
function hold(d, shop, now) {
  d.run(
    `UPDATE alerts SET retry=? WHERE shop=? AND sent IS NULL AND attempt<7 AND retry<?
     AND NOT EXISTS(SELECT 1 FROM mail_jobs j WHERE j.shop=alerts.shop AND j.alert_code=alerts.code)
     AND NOT EXISTS(SELECT 1 FROM flow_outbox o WHERE o.shop=alerts.shop AND o.alert=alerts.code AND o.state='failed')`,
    now + holdFor,
    shop,
    now + holdFor / 2,
  );
}

async function productOf(ctx, row) {
  const known = /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(
    row.product_gid ?? "",
  )?.[1];
  if (known) return known;
  const { productVariant } = await ctx.g(variantProduct, {
    id: "gid://shopify/ProductVariant/" + row.id,
  });
  return /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(
    productVariant?.product?.id ?? "",
  )?.[1];
}
const titleOf = (row) =>
  String(row.title ?? "")
    .trim()
    .slice(0, 255) || "Variant " + row.id;

// Hand each alert whose variant is back to Flow instead of mailing it. The
// event is queued once per alert (its key is the alert) and the alert stays
// open and held until the worker knows what became of it: see settle().
// Per-variant "alerts on" and the minimum stock threshold apply. Email
// pacing and stock-limited sending do not.
async function handOff(ctx) {
  const { d, v, env, shop, now } = ctx;
  if (
    d.one("SELECT dirty FROM stores WHERE shop=?", shop)?.dirty !== 0 ||
    d.one(
      "SELECT 1 FROM inventory_events WHERE shop=? AND processed IS NULL LIMIT 1",
      shop,
    )
  )
    return;
  const rows = d.all(
    `SELECT a.code,a.id,a.email,i.title,i.url,i.product_gid,coalesce(p.minimum,1) minimum
     FROM alerts a JOIN items i USING(shop,id)
     LEFT JOIN alert_preferences p USING(shop,id)
     LEFT JOIN alert_pacing h USING(shop,id)
     WHERE a.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.created>?
       AND a.email IS NOT NULL AND a.email<>''
       AND coalesce(p.enabled,1)=1 AND coalesce(h.email_enabled,1)=1
       AND i.stock>=coalesce(p.minimum,1) AND i.planonly=0 AND i.url IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM pending_plans q WHERE q.shop=a.shop AND q.id=a.id)
       AND NOT EXISTS(SELECT 1 FROM mail_jobs j WHERE j.shop=a.shop AND j.alert_code=a.code)
       AND NOT EXISTS(SELECT 1 FROM flow_outbox o WHERE o.shop=a.shop AND o.alert=a.code)
     ORDER BY a.created,a.code LIMIT 20`,
    shop,
    now - 90 * day,
  );
  if (!rows.length) return;
  // Read Shopify again before telling anyone the item is back.
  const { nodes } = await ctx.g(confirmAvailability, {
    ids: [...new Set(rows.map((r) => "gid://shopify/ProductVariant/" + r.id))],
  });
  const fresh = new Map(
    (nodes ?? [])
      .filter(
        (n) =>
          n?.inventoryItem?.tracked &&
          Number.isSafeInteger(n.sellableOnlineQuantity) &&
          n.product?.status === "ACTIVE" &&
          n.product.requiresSellingPlan === false &&
          (n.product.onlineStoreUrl || n.product.publishedAt),
      )
      .map((n) => [n.id, n.sellableOnlineQuantity]),
  );
  v.audit(shop, "flow_delivery");
  for (const row of rows) {
    if (
      !(
        fresh.get("gid://shopify/ProductVariant/" + row.id) >=
        Math.max(1, row.minimum)
      )
    )
      continue;
    let payload;
    try {
      const productUrl = new URL(row.url);
      if (productUrl.protocol !== "https:" || productUrl.username) continue;
      productUrl.searchParams.set("variant", row.id);
      payload = triggers.restock_alert_delivery.schema.parse({
        productId: await productOf(ctx, row),
        variantId: row.id,
        variantTitle: titleOf(row),
        email: v.open(shop, row.email),
        productUrl: productUrl.href,
        removeUrl: privateAlertLink(env, shop, row.code),
        language:
          d.one(
            "SELECT locale FROM mail_languages WHERE shop=? AND code=?",
            shop,
            row.code,
          )?.locale ?? "en",
      });
    } catch {
      // Unusable data for this one alert. Leave it for email or the merchant.
      continue;
    }
    d.atomic(() => {
      const key = "alert:" + row.code;
      if (
        emit(ctx, shop, "restock_alert_delivery", payload, { key }) !== "queued"
      )
        return;
      const linked = d.run(
        "UPDATE flow_outbox SET alert=? WHERE shop=? AND dedupe=?",
        row.code,
        shop,
        eventTag(env, shop, "restock_alert_delivery", key),
      );
      if (linked.changes !== 1) throw Error("Event changed");
    });
  }
}

function cursor(d, shop, name, now) {
  const row = d.one(
    "SELECT at,code FROM flow_cursors WHERE shop=? AND name=?",
    shop,
    name,
  );
  if (row) return row;
  // Start from now. History is never replayed into a new workflow.
  d.run(
    "INSERT INTO flow_cursors(shop,name,at) VALUES(?,?,?)",
    shop,
    name,
    now,
  );
  return null;
}
function advance(d, shop, name, at, code = "") {
  d.run(
    "UPDATE flow_cursors SET at=?,code=? WHERE shop=? AND name=?",
    at,
    code,
    shop,
    name,
  );
}

// Signups and sent alerts are read from the built-in alerts table. Only rows
// strictly older than this pass are read, so a later row can never sort
// before the cursor.
async function scanAlerts(ctx, column, topic) {
  const { d, shop, now } = ctx;
  const from = cursor(d, shop, topic, now);
  if (!from) return;
  // Nobody is listening: skip ahead, so that enabling a workflow later does
  // not replay old signups into it.
  if (!listening(d, shop, topic)) {
    if (now - 1 > from.at) advance(d, shop, topic, now - 1);
    return;
  }
  const rows = d.all(
    `SELECT a.code,a.id,a.${column} at,i.title,i.product_gid,
       (SELECT count(*) FROM alerts w WHERE w.shop=a.shop AND w.id=a.id
          AND w.sent IS NULL AND w.attempt<7) waiting
     FROM alerts a JOIN items i USING(shop,id)
     WHERE a.shop=? AND a.${column}<? AND (a.${column}>? OR (a.${column}=? AND a.code>?))
     ORDER BY a.${column},a.code LIMIT 50`,
    shop,
    now,
    from.at,
    from.at,
    from.code,
  );
  for (const row of rows) {
    // An alert Flow delivered was not "sent" by this app. One that went
    // back to email was.
    const handed =
      column === "sent" &&
      d.one(
        "SELECT 1 FROM flow_outbox WHERE shop=? AND alert=? AND state='sent'",
        shop,
        row.code,
      );
    const productId = handed ? null : await productOf(ctx, row);
    if (productId)
      emit(
        ctx,
        shop,
        topic,
        {
          productId,
          variantId: row.id,
          variantTitle: titleOf(row),
          ...(column === "created" ? { waiting: row.waiting } : {}),
        },
        { key: column + ":" + row.code + ":" + row.at },
      );
    advance(d, shop, topic, row.at, row.code);
  }
  if (!rows.length && now - 1 > from.at) advance(d, shop, topic, now - 1);
}

// A ship date change is the difference between the catalog and the last
// date this feature saw for the same active offer.
async function scanShipDates(ctx) {
  const { d, shop, now } = ctx;
  d.run(
    `DELETE FROM flow_offers WHERE shop=? AND NOT EXISTS(
       SELECT 1 FROM items i WHERE i.shop=flow_offers.shop AND i.id=flow_offers.id
         AND i.plan IS NOT NULL AND i.eta IS NOT NULL)`,
    shop,
  );
  const rows = d.all(
    `SELECT i.id,i.eta,i.title,i.product_gid,s.eta previous
     FROM items i LEFT JOIN flow_offers s ON s.shop=i.shop AND s.id=i.id
     WHERE i.shop=? AND i.plan IS NOT NULL AND i.eta IS NOT NULL
       AND (s.id IS NULL OR s.eta<>i.eta)
       AND NOT EXISTS(SELECT 1 FROM pending_plans q WHERE q.shop=i.shop AND q.id=i.id)
     LIMIT 100`,
    shop,
  );
  for (const row of rows) {
    const productId =
      row.previous && listening(d, shop, "preorder_ship_date_changed")
        ? await productOf(ctx, row)
        : null;
    d.atomic(() => {
      if (productId)
        emit(
          ctx,
          shop,
          "preorder_ship_date_changed",
          {
            productId,
            variantId: row.id,
            variantTitle: titleOf(row),
            previousDate: row.previous,
            newDate: row.eta,
          },
          { key: ["date", row.id, row.previous, row.eta, now].join(":") },
        );
      d.run(
        `INSERT INTO flow_offers(shop,id,eta) VALUES(?,?,?)
         ON CONFLICT(shop,id) DO UPDATE SET eta=excluded.eta`,
        shop,
        row.id,
        row.eta,
      );
    });
  }
}

// A trigger must never publish a count from just the first page. Keep
// reads bounded and retry the whole snapshot if the order changes between
// pages or the connection is incomplete.
async function readOrder(ctx, id) {
  const seen = new Set();
  const lines = [];
  let after = null,
    snapshot;
  for (let page = 0; page < 25; page++) {
    const { order } = await ctx.g(orderLines, { id, after });
    const { nodes, pageInfo } = order?.lineItems ?? {};
    if (
      order?.id !== id ||
      (snapshot && snapshot.updatedAt !== order.updatedAt) ||
      !Array.isArray(nodes) ||
      typeof pageInfo?.hasNextPage !== "boolean"
    )
      throw Error("Incomplete Flow order");
    snapshot ??= order;
    lines.push(...nodes);
    if (!pageInfo.hasNextPage) return { order: snapshot, lines };
    after = pageInfo.endCursor;
    if (!nodes.length || typeof after !== "string" || !after || seen.has(after))
      throw Error("Incomplete Flow order connection");
    seen.add(after);
  }
  throw Error("Flow order page limit");
}

// Order webhooks only leave an order ID. The order is read here, so the
// event reflects what Shopify holds now and which lines are this app's.
async function scanOrders(ctx) {
  const { d, shop, now } = ctx;
  const rows = d.all(
    "SELECT order_id,kind FROM flow_orders WHERE shop=? AND done IS NULL ORDER BY queued LIMIT 10",
    shop,
  );
  for (const row of rows) {
    const finish = () =>
      d.run(
        "UPDATE flow_orders SET done=? WHERE shop=? AND order_id=? AND kind=?",
        now,
        shop,
        row.order_id,
        row.kind,
      );
    const topic =
      row.kind === "placed" ? "preorder_placed" : "preorder_cancelled_by_buyer";
    if (!listening(d, shop, topic)) {
      finish();
      continue;
    }
    let order, lines;
    try {
      ({ order, lines } = await readOrder(
        ctx,
        "gid://shopify/Order/" + row.order_id,
      ));
    } catch (error) {
      // Five passes, then give up on this order rather than block the queue.
      d.run(
        `UPDATE flow_orders SET attempts=attempts+1,
           done=CASE WHEN attempts>=4 THEN ? ELSE NULL END
         WHERE shop=? AND order_id=? AND kind=?`,
        now,
        shop,
        row.order_id,
        row.kind,
      );
      throw error;
    }
    let units = 0;
    for (const line of lines) {
      const plan = /^gid:\/\/shopify\/SellingPlan\/([1-9]\d*)$/.exec(
        line?.sellingPlan?.sellingPlanId ?? "",
      )?.[1];
      if (
        plan &&
        Number.isSafeInteger(line.quantity) &&
        line.quantity > 0 &&
        d.one("SELECT 1 FROM plans WHERE shop=? AND plan=?", shop, plan)
      )
        units += line.quantity;
    }
    const cancelled =
      Boolean(order?.cancelledAt) && order.cancelReason === "CUSTOMER";
    // Only a recent order is "placed". Either webhook topic can lead here
    // and orders/paid may come long after checkout, when the records that
    // keep this trigger single are gone. An unreadable date counts as old.
    const recent = now - Date.parse(order?.createdAt) < placedWindow;
    if (units > 0 && row.kind === "placed" && !order.cancelledAt && recent)
      emit(
        ctx,
        shop,
        topic,
        { orderId: row.order_id, units },
        { key: "placed:" + row.order_id },
      );
    if (units > 0 && row.kind === "cancelled" && cancelled)
      emit(
        ctx,
        shop,
        topic,
        { orderId: row.order_id, units, wholeOrder: true },
        { key: "cancelled:" + row.order_id },
      );
    finish();
  }
}

// What Shopify's answer proves about one flowTriggerReceive call.
function outcomeOf(error) {
  const name = String(error?.name ?? "");
  // Rejected before the mutation ran. Safe to send again later.
  if (name === "ShopifyThrottled" || name === "ShopifyHttp429")
    return "throttled";
  if (
    name === "ShopifyHttp401" ||
    name === "ShopifyHttp403" ||
    name === "ShopifyScopeDenied"
  )
    return "rejected";
  // A timeout, a dropped connection or a server error proves nothing.
  return "uncertain";
}

async function drain(ctx) {
  const { d, v, shop, now } = ctx;
  // The process stopped between recording the attempt and the answer.
  d.run(
    "UPDATE flow_outbox SET state='uncertain',reason='interrupted',updated=? WHERE shop=? AND state='sending' AND updated<=?",
    now,
    shop,
    now - 2 * minute,
  );
  const rows = d.all(
    `SELECT id,topic,payload,attempts,alert FROM flow_outbox
     WHERE shop=? AND state IN('queued','retry') AND next_at<=? ORDER BY id LIMIT 25`,
    shop,
    now,
  );
  const close = (id, state, reason, next = 0, keep = true) =>
    d.run(
      `UPDATE flow_outbox SET state=?,reason=?,next_at=?,updated=?,
         payload=CASE WHEN ? THEN payload ELSE '' END WHERE shop=? AND id=?`,
      state,
      reason,
      next,
      Date.now(),
      keep ? 1 : 0,
      shop,
      id,
    );
  // The final word on a delivery event and its alert, in one transaction.
  // 'sent': the alert is closed like an accepted email and the address is
  // dropped. 'failed': the hand-over provably did not happen, so the payload
  // goes and hold() stops holding the alert: the built-in email takes it.
  const settle = (row, state, reason) =>
    d.atomic(() => {
      close(row.id, state, reason, 0, false);
      if (state === "sent")
        d.run(
          "UPDATE alerts SET sent=?,email='',delivery=NULL WHERE shop=? AND code=? AND sent IS NULL",
          Date.now(),
          shop,
          row.alert,
        );
    });
  const delivers = (row) => row.topic === "restock_alert_delivery";
  for (const row of rows) {
    const definition = triggers[row.topic];
    if (delivers(row)) {
      // Deliver only an alert that is still waiting and still Flow's to
      // deliver. This also covers "send again" on an old event.
      const open =
        row.alert &&
        d.one(
          `SELECT 1 FROM alerts a WHERE a.shop=? AND a.code=? AND a.sent IS NULL AND a.attempt<7
             AND NOT EXISTS(SELECT 1 FROM mail_jobs j WHERE j.shop=a.shop AND j.alert_code=a.code)`,
          shop,
          row.alert,
        );
      if (!open) {
        settle(row, "failed", "superseded");
        continue;
      }
      if (!flowDelivery(d, shop)) {
        settle(row, "failed", "unused");
        continue;
      }
    } else if (!definition || !listening(d, shop, row.topic)) {
      close(row.id, "failed", "unused");
      continue;
    }
    let fields;
    try {
      if (definition.personal) v.audit(shop, "flow_delivery");
      fields = definition.fields(
        definition.schema.parse(v.open(shop, row.payload)),
      );
    } catch {
      if (delivers(row)) settle(row, "failed", "unreadable");
      else close(row.id, "failed", "unreadable", 0, false);
      continue;
    }
    // Intent first. A row that is 'sending' is never picked up again.
    if (
      d.run(
        "UPDATE flow_outbox SET state='sending',attempts=attempts+1,updated=? WHERE shop=? AND id=? AND state IN('queued','retry')",
        Date.now(),
        shop,
        row.id,
      ).changes !== 1
    )
      continue;
    let result;
    try {
      const data = await ctx.g(receive, {
        handle: definition.handle,
        payload: fields,
      });
      const errors = data?.flowTriggerReceive?.userErrors;
      result = !Array.isArray(errors)
        ? "uncertain"
        : errors.length
          ? "refused"
          : "sent";
    } catch (error) {
      result = outcomeOf(error);
    }
    const spent = row.attempts + 1 >= maxAttempts;
    if (result === "sent" && delivers(row)) settle(row, "sent", null);
    else if (result === "sent") close(row.id, "sent", null, 0, false);
    // Refused, or turned away before running on every attempt: Flow does
    // not have this alert, so email may send it.
    else if (
      delivers(row) &&
      (result === "refused" || (spent && result !== "uncertain"))
    )
      settle(row, "failed", result === "refused" ? "refused" : "attempts");
    else if (result === "refused") close(row.id, "failed", "refused");
    else if (result === "uncertain") close(row.id, "uncertain", "no_answer");
    else if (spent) close(row.id, "failed", "attempts");
    else {
      close(
        row.id,
        "retry",
        result,
        Date.now() + Math.min(60 * minute, 30000 * 2 ** row.attempts),
      );
      // Shopify asked us to slow down. Leave the rest for a later pass.
      if (result === "throttled") break;
    }
  }
}

// A pause whose answer was lost is settled by reading the selling plan
// group. The delete is never sent a second time.
async function settlePause(ctx, run, g = ctx.g) {
  const { d, shop } = ctx;
  const finish = (state, outcome = null) =>
    d.run(
      "UPDATE flow_runs SET state=?,outcome=?,updated=? WHERE shop=? AND run_id=?",
      state,
      outcome,
      Date.now(),
      shop,
      run.run_id,
    );
  let group;
  try {
    ({ sellingPlanGroup: group } = await g(checkGroup, { id: run.groupid }));
  } catch {
    finish("uncertain");
    return "uncertain";
  }
  if (group !== null) {
    finish("refused", "pause_unconfirmed");
    return "refused";
  }
  d.atomic(() => {
    d.run(
      "UPDATE items SET plan=NULL,groupid=NULL,eta=NULL,has_group=NULL WHERE shop=? AND id=? AND groupid=?",
      shop,
      run.variant,
      run.groupid,
    );
    d.run("UPDATE stores SET dirty=dirty+1 WHERE shop=?", shop);
    finish("done");
  });
  return "done";
}
async function settleRuns(ctx) {
  const rows = ctx.d.all(
    `SELECT run_id,variant,groupid FROM flow_runs
     WHERE shop=? AND handle='pause-preorder-offer' AND groupid IS NOT NULL
       AND (state='uncertain' OR (state='writing' AND updated<=?)) LIMIT 10`,
    ctx.shop,
    ctx.now - 2 * minute,
  );
  for (const run of rows) await settlePause(ctx, run);
}

async function tick(ctx) {
  const { d, shop, now } = ctx;
  const viaFlow = flowDelivery(d, shop);
  // First, and on its own: nothing below may let a held alert reach email.
  if (viaFlow) hold(d, shop, now);
  let failure;
  for (const step of [
    () => settleRuns(ctx),
    () => scanAlerts(ctx, "created", "restock_signup_created"),
    () => scanAlerts(ctx, "sent", "restock_alert_sent"),
    () => scanShipDates(ctx),
    () => scanOrders(ctx),
    () => (viaFlow ? handOff(ctx) : undefined),
    () => drain(ctx),
  ]) {
    try {
      await step();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

// Bounded deletes only. No Shopify and no mail here.
function expire(ctx) {
  const { d, shop, now } = ctx;
  let more = false;
  d.atomic(() => {
    // A delivery that never left in a week is withdrawn. Its alert is still
    // open, so it is handed over again after a fresh stock reading.
    const withdrawn = d.run(
      `DELETE FROM flow_outbox WHERE id IN(SELECT id FROM flow_outbox WHERE shop=? AND created<=?
         AND alert IS NOT NULL AND state IN('queued','retry') LIMIT 500)`,
      shop,
      now - payloadLifetime,
    );
    // Drop the sealed payload once nobody could reasonably resend it, and
    // stop anything still waiting: a week-old event would mislead a workflow.
    // An undecided delivery is the exception: it is the only record that a
    // buyer may not have been alerted, so it lasts as long as the alert.
    const stale = d.run(
      `UPDATE flow_outbox SET payload='',reason=coalesce(reason,'expired'),
         state=CASE WHEN state IN('sent','failed','uncertain') THEN state ELSE 'failed' END
       WHERE id IN(SELECT id FROM flow_outbox WHERE shop=? AND created<=?
         AND (payload<>'' OR state NOT IN('sent','failed','uncertain'))
         AND NOT ${undecided} LIMIT 500)`,
      shop,
      now - payloadLifetime,
    );
    const outbox = d.run(
      `DELETE FROM flow_outbox WHERE id IN(SELECT id FROM flow_outbox WHERE shop=? AND created<=?
         AND NOT ${undecided} LIMIT 500)`,
      shop,
      now - rowLifetime,
    );
    const orders = d.run(
      `DELETE FROM flow_orders WHERE shop=? AND rowid IN(
         SELECT rowid FROM flow_orders WHERE shop=? AND queued<=? LIMIT 500)`,
      shop,
      shop,
      now - rowLifetime,
    );
    const runs = d.run(
      `DELETE FROM flow_runs WHERE shop=? AND rowid IN(
         SELECT rowid FROM flow_runs WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - runLifetime,
    );
    more = [withdrawn, stale, outbox, orders, runs].some(
      (r) => r.changes === 500,
    );
  });
  return more;
}

// The signature covers the exact bytes Shopify sent. server.js keeps them
// as req.rawBody for feature routes. Should a caller ever arrive without
// them, the check runs over the canonical re-serialization instead: that
// can only refuse a genuine request whose bytes differ from it (for
// example escaped characters). It can never accept a forged one.
// During a client-secret rotation Shopify may still sign with the previous
// secret. Shopify's guidance is to check the current one, then the old one.
// SHOPIFY_API_SECRET_PREVIOUS is optional and only ever adds a second
// accepted key: it is ignored when empty.
export function signedByApp(env, req) {
  return (
    signedBy(env.SHOPIFY_API_SECRET, req) ||
    (typeof env.SHOPIFY_API_SECRET_PREVIOUS === "string" &&
      env.SHOPIFY_API_SECRET_PREVIOUS.length >= 8 &&
      signedBy(env.SHOPIFY_API_SECRET_PREVIOUS, req))
  );
}
export function signedBy(secret, req) {
  const header = req.get("x-shopify-hmac-sha256");
  const body = req.body;
  if (
    typeof secret !== "string" ||
    !secret ||
    typeof header !== "string" ||
    header.length > 128 ||
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body)
  )
    return false;
  const raw =
    Buffer.isBuffer(req.rawBody) || typeof req.rawBody === "string"
      ? req.rawBody
      : JSON.stringify(body);
  // Shopify requires the signed body to be a top-level JSON object.
  if (String(raw.subarray ? raw.subarray(0, 1) : raw[0]) !== "{") return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const given = Buffer.from(header, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const waitlists = new WeakMap();
function waitlist(ctx) {
  if (!waitlists.has(ctx.d))
    waitlists.set(ctx.d, notifications(ctx.d, ctx.v, ctx.env));
  return waitlists.get(ctx.d);
}

const envelope = z.object({
  shopify_domain: z.string().regex(domain),
  action_run_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  // Requests without a handle are the retired format. This app never
  // published an action under it, so they are refused.
  handle: z.enum(Object.keys(actions)),
  properties: z.record(z.string(), z.unknown()),
});
const lifecycle = z.object({
  flow_trigger_definition_id: z.string().max(200),
  has_enabled_flow: z.boolean(),
  shopify_domain: z.string().regex(domain),
  timestamp: z.iso.datetime({ offset: true }),
});

// Runs inside the shop's lock. Returns [state, outcome].
async function perform(ctx, shop, run, handle, input) {
  const { d } = ctx;
  const set = (state, outcome = null, extra = {}) => {
    d.run(
      `UPDATE flow_runs SET state=?,outcome=?,updated=?,
         variant=coalesce(?,variant),groupid=coalesce(?,groupid) WHERE shop=? AND run_id=?`,
      state,
      outcome,
      Date.now(),
      extra.variant ?? null,
      extra.groupid ?? null,
      shop,
      run,
    );
    return [state, outcome];
  };
  const item = d.one(
    "SELECT * FROM items WHERE shop=? AND id=?",
    shop,
    input.variant,
  );
  if (!item) return set("refused", "unknown_variant");

  if (handle === "send-restock-alert") {
    // Release the variant's pacing gap and ask for a fresh stock reading.
    // The next worker pass then alerts everyone waiting, by email or
    // through Flow, if Shopify confirms the variant can be bought.
    d.atomic(() => {
      d.run(
        "UPDATE alert_pacing SET last_claim=NULL WHERE shop=? AND id=?",
        shop,
        item.id,
      );
      d.run("UPDATE stores SET dirty=dirty+1 WHERE shop=?", shop);
    });
    return set("done");
  }

  if (handle === "add-restock-subscriber") {
    if (!item.url || !(item.stock <= 0)) return set("refused", "not_sold_out");
    // New signups pause at the plan limit, as on the storefront.
    if (!ctx.withinPlan(shop, "alerts")) return set("refused", "not_accepted");
    ctx.v.audit(shop, "flow_signup", "flow");
    // The built-in signup rules apply unchanged. A repeat is harmless. With
    // double opt-in on (features/signup) the address is not enrolled: the
    // request waits until the buyer confirms from the emailed link.
    // The store's market signup rule (features/markets). The country is
    // the action's own optional field, filled in by the merchant's
    // workflow. A store that restricts signups by market refuses a run
    // without it.
    const market = signupGate(d, ctx.env, shop, input.country || undefined);
    if (!market.ok) return set("refused", "market_closed");
    const started = Date.now();
    const result = waitlist(ctx).subscribeOnBehalf(
      shop,
      item.id,
      input.email,
      market.market,
    );
    if (result === false) return set("refused", "not_accepted");
    if (market.market)
      rememberMarket(d, ctx.env, shop, {
        id: item.id,
        email: input.email,
        market: market.market,
        since: started,
      });
    return set("done");
  }

  // pause-preorder-offer
  if (!item.plan || !item.groupid) return set("refused", "no_offer");
  if (d.one("SELECT 1 FROM pending_plans WHERE shop=? AND id=?", shop, item.id))
    return set("refused", "offer_busy");
  const g = await ctx.offline(shop);
  // A failed read changes nothing: let it throw so Flow tries again.
  const current = await g(planContents, { id: item.groupid });
  try {
    await verifyExclusive(async () => current, item);
  } catch {
    return set("refused", "offer_mismatch");
  }
  // Intent, with what is needed to settle it by reading.
  set("writing", null, { variant: item.id, groupid: item.groupid });
  try {
    await pause(d, shop, g, item);
  } catch {
    const state = await settlePause(
      { ...ctx, shop },
      { run_id: run, variant: item.id, groupid: item.groupid },
      g,
    );
    return [state, state === "refused" ? "pause_unconfirmed" : null];
  }
  d.run("UPDATE stores SET dirty=dirty+1 WHERE shop=?", shop);
  return set("done");
}

function routes(router, ctx) {
  const { d, env } = ctx;
  router.use(
    rateLimit({
      windowMs: minute,
      limit: 1200,
      keyGenerator: () => "flow",
      standardHeaders: false,
      legacyHeaders: false,
    }),
  );
  // Authenticate, then resolve the store from the signed body.
  const verified = (schema) => (req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'",
    });
    // Never verify against a missing secret.
    if (!env.SHOPIFY_API_SECRET) return res.sendStatus(500);
    if (!signedByApp(env, req)) return res.sendStatus(401);
    const parsed = schema.safeParse(req.body);
    if (!parsed.success)
      return res.status(422).json({ message: messages.en.invalid_input });
    const shop = parsed.data.shopify_domain;
    if (
      !ctx.permitted(shop) ||
      !d.one("SELECT 1 FROM stores WHERE shop=?", shop) ||
      !ctx.accepted(shop)
    )
      return res.status(403).json({ message: messages.en.unavailable });
    req.flow = parsed.data;
    next();
  };

  // Shopify tells us when a store starts or stops using a trigger. It
  // expects a 2xx within five seconds or the merchant cannot enable the
  // workflow.
  router.post("/lifecycle", verified(lifecycle), (req, res) => {
    const event = req.flow;
    const topic = topicByName.get(event.flow_trigger_definition_id);
    if (!topic) return res.sendStatus(204);
    const stamped = Date.parse(event.timestamp);
    // Notifications can arrive out of order. Only a newer one counts.
    d.run(
      `INSERT INTO flow_triggers(shop,topic,enabled,stamped) VALUES(?,?,?,?)
       ON CONFLICT(shop,topic) DO UPDATE SET enabled=excluded.enabled,stamped=excluded.stamped
       WHERE excluded.stamped>flow_triggers.stamped`,
      event.shopify_domain,
      topic,
      event.has_enabled_flow ? 1 : 0,
      stamped,
    );
    res.sendStatus(204);
  });

  router.post("/action", verified(envelope), async (req, res) => {
    const { shopify_domain: shop, action_run_id: run, handle } = req.flow;
    const refuse = (outcome) =>
      res.status(422).json({
        message: (messages[settings(d, shop).locale] ?? messages.en)[outcome],
      });
    const input = actions[handle].safeParse(req.flow.properties);
    if (!input.success) return refuse("invalid_input");
    const [state, outcome] = await ctx.serial(shop, async () => {
      const now = Date.now();
      const started = d.run(
        `INSERT OR IGNORE INTO flow_runs(shop,run_id,handle,state,created,updated)
         VALUES(?,?,?,'started',?,?)`,
        shop,
        run,
        handle,
        now,
        now,
      ).changes;
      const prior = d.one(
        "SELECT handle,state,outcome FROM flow_runs WHERE shop=? AND run_id=?",
        shop,
        run,
      );
      // Flow repeats a run until it gets a final answer. Give the same one.
      if (prior.handle !== handle) return ["refused", "invalid_input"];
      if (!started && prior.state !== "started")
        return [prior.state, prior.outcome];
      try {
        return await perform(ctx, shop, run, handle, input.data);
      } catch (error) {
        // Nothing was written to Shopify. Forget the run so a repeat starts
        // clean, and answer 5xx so that Flow repeats it.
        d.run(
          "DELETE FROM flow_runs WHERE shop=? AND run_id=? AND state='started'",
          shop,
          run,
        );
        throw error;
      }
    });
    if (state === "done") return res.json({});
    if (state === "refused") return refuse(outcome);
    // Still being settled by the worker. Flow asks again later.
    res.status(202).json({});
  });

  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    console.error("Flow request failed", error?.name ?? "Error");
    res.sendStatus(503);
  });
}

const orderId = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(z.string().regex(/^[1-9]\d{0,23}$/));
// Record the order and return. The worker reads it from Shopify.
function orderHook(kind, topic) {
  return (ctx, payload) => {
    const parsed = orderId.safeParse(payload?.id);
    if (!parsed.success || !listening(ctx.d, ctx.shop, topic)) return;
    if (kind === "cancelled" && payload.cancel_reason !== "customer") return;
    ctx.d.run(
      `INSERT OR IGNORE INTO flow_orders(shop,order_id,kind,queued)
       SELECT shop,?,?,? FROM stores WHERE shop=?`,
      parsed.data,
      kind,
      Date.now(),
      ctx.shop,
    );
  };
}

const save = z.strictObject({
  action: z.literal("flowSave"),
  delivery: z.enum(["email", "flow"]),
  locale: z.enum(["en", "fr", "es"]),
});
const resend = z.strictObject({
  action: z.literal("flowResend"),
  id: z.int().positive(),
});
const decide = z.strictObject({
  action: z.literal("flowDecide"),
  choice: z.enum(["flow", "email"]),
});

function load(ctx) {
  const { d, shop, now } = ctx;
  const chosen = settings(d, shop);
  const active = new Set(
    d
      .all("SELECT topic FROM flow_triggers WHERE shop=? AND enabled=1", shop)
      .map((row) => row.topic),
  );
  const counts = Object.fromEntries(
    d
      .all(
        `SELECT CASE WHEN state IN('queued','retry','sending') THEN 'waiting' ELSE state END status,
           count(*) n FROM flow_outbox WHERE shop=? AND created>? GROUP BY 1`,
        shop,
        now - 7 * day,
      )
      .map((row) => [row.status, row.n]),
  );
  return {
    delivery: chosen.delivery,
    viaFlow: flowDelivery(d, shop),
    triggers: topics.map((topic) => ({ topic, active: active.has(topic) })),
    counts: {
      waiting: counts.waiting ?? 0,
      sent: counts.sent ?? 0,
      failed: counts.failed ?? 0,
      uncertain: counts.uncertain ?? 0,
    },
    // Restock alerts held because Shopify never confirmed the hand-over.
    // Nobody is alerted until the merchant decides (flowDecide).
    undelivered: d.one(
      `SELECT count(*) n FROM flow_outbox WHERE shop=? AND state='uncertain'
         AND alert IS NOT NULL AND ${alertOpen}`,
      shop,
    ).n,
    // Alerts email took back in the last 7 days after a failed hand-over.
    emailed: d.one(
      "SELECT count(*) n FROM flow_outbox WHERE shop=? AND state='failed' AND alert IS NOT NULL AND updated>?",
      shop,
      now - 7 * day,
    ).n,
    // Topic, state and time only. Never the payload. A delivery that went
    // back to email needs no decision and is not listed.
    attention: d.all(
      `SELECT id,topic,state,reason,created,payload<>'' resendable FROM flow_outbox
       WHERE shop=? AND ((state IN('failed','uncertain') AND created>? AND alert IS NULL)
         OR (state='uncertain' AND alert IS NOT NULL AND ${alertOpen}))
       ORDER BY id DESC LIMIT 20`,
      shop,
      now - payloadLifetime,
    ),
  };
}

// Events from other features (registry "events"). Each is turned into the
// trigger a merchant's workflow starts from. emit() records and returns.
const productOfItem = (d, shop, variant) => {
  const row = d.one(
    "SELECT id,title,product_gid FROM items WHERE shop=? AND id=?",
    shop,
    String(variant ?? ""),
  );
  const productId = /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(
    row?.product_gid ?? "",
  )?.[1];
  return productId
    ? { productId, variantId: row.id, variantTitle: titleOf(row) }
    : null;
};
const events = {
  // The cancellation feature finished a buyer's cancellation. The key is
  // the one this feature uses for Shopify's own orders/cancelled webhook,
  // so a whole-order cancellation that both report starts one workflow run.
  "preorder.cancelled"(ctx, event) {
    if (!(event?.units > 0)) return;
    emit(
      ctx,
      ctx.shop,
      "preorder_cancelled_by_buyer",
      {
        orderId: String(event.orderId),
        units: event.units,
        wholeOrder: event.whole === true,
      },
      { key: "cancelled:" + event.orderId },
    );
  },
  // The quantity-caps feature decided to pause an offer at its cap.
  "cap.reached"(ctx, event) {
    const variant = productOfItem(ctx.d, ctx.shop, event?.variantId);
    if (!variant || !(event.cap >= 1)) return;
    emit(
      ctx,
      ctx.shop,
      "preorder_cap_reached",
      { ...variant, cap: event.cap, units: Math.max(0, event.units ?? 0) },
      { key: ["cap", variant.variantId, ctx.now].join(":") },
    );
  },
  // A restock alert left through a channel other than the built-in email,
  // which this feature already reads from the alerts table.
  "alert.sent"(ctx, event) {
    if (event?.channel === "email") return;
    const variant = productOfItem(ctx.d, ctx.shop, event?.variantId);
    if (!variant || !/^[A-Za-z0-9_-]{1,60}$/.test(String(event.key ?? "")))
      return;
    emit(ctx, ctx.shop, "restock_alert_sent", variant, {
      key: ["sent", event.channel, event.key].join(":"),
    });
  },
};

export default {
  name: "flow",
  events,
  flag,
  migrate,
  routes,
  tick,
  expire,
  load,
  panel: "panel.html",
  webhooks: {
    // Either topic may announce a new order. The outbox key keeps it single
    // while it is on record, and scanOrders ignores an order older than that.
    "orders/create": orderHook("placed", "preorder_placed"),
    "orders/paid": orderHook("placed", "preorder_placed"),
    "orders/cancelled": orderHook("cancelled", "preorder_cancelled_by_buyer"),
  },
  actions: {
    flowSave: {
      handler(ctx) {
        const { delivery, locale } = save.parse(ctx.body);
        ctx.d.run(
          `INSERT INTO flow_settings(shop,delivery,locale,updated) VALUES(?,?,?,?)
           ON CONFLICT(shop) DO UPDATE SET delivery=excluded.delivery,
             locale=excluded.locale,updated=excluded.updated`,
          ctx.shop,
          delivery,
          locale,
          ctx.now,
        );
        // Close the gap before the next worker pass.
        const viaFlow = flowDelivery(ctx.d, ctx.shop);
        if (viaFlow) hold(ctx.d, ctx.shop, ctx.now);
        return { ok: true, delivery, viaFlow };
      },
    },
    // A person decides to repeat an event whose outcome is unknown or that
    // Shopify refused. The worker never does this by itself.
    flowResend: {
      handler(ctx) {
        const { id } = resend.parse(ctx.body);
        const queued = ctx.d.run(
          `UPDATE flow_outbox SET state='queued',reason=NULL,attempts=0,next_at=0,updated=?
           WHERE shop=? AND id=? AND state IN('failed','uncertain') AND payload<>''`,
          ctx.now,
          ctx.shop,
          id,
        ).changes;
        return queued ? { ok: true } : { ok: false, reason: "not_resendable" };
      },
    },
    // One decision for every restock alert whose hand-over to Flow was never
    // confirmed: hand them all to Flow again (a workflow may then run twice)
    // or let the built-in email send them (a buyer may then hear twice).
    flowDecide: {
      handler(ctx) {
        const { choice } = decide.parse(ctx.body);
        const scope = `shop=? AND state='uncertain' AND alert IS NOT NULL AND ${alertOpen}`;
        const changed = ctx.d.run(
          choice === "flow"
            ? `UPDATE flow_outbox SET state='queued',reason=NULL,attempts=0,next_at=0,updated=?
               WHERE ${scope} AND payload<>''`
            : `UPDATE flow_outbox SET state='failed',reason='emailed',payload='',updated=?
               WHERE ${scope}`,
          ctx.now,
          ctx.shop,
        ).changes;
        return { ok: true, changed };
      },
    },
  },
  erase: {
    // Every table cascades from stores, so a shop purge needs no hook.
    customer(ctx, payload) {
      const email = payload?.customer?.email;
      if (typeof email !== "string" || !email) return;
      ctx.d.run(
        "DELETE FROM flow_outbox WHERE shop=? AND recipient=?",
        ctx.shop,
        recipientDigest(ctx.env.DATA_KEY, ctx.shop, email),
      );
    },
    order(ctx, id) {
      ctx.d.run(
        "DELETE FROM flow_outbox WHERE shop=? AND order_ref=?",
        ctx.shop,
        id,
      );
      ctx.d.run(
        "DELETE FROM flow_orders WHERE shop=? AND order_id=?",
        ctx.shop,
        id,
      );
    },
  },
};
