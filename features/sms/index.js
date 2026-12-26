// Text messaging (parity rows 39, 65, 66, 79): restock alerts and preorder
// confirmations by SMS through Twilio, with consent, opt-out, quiet hours,
// per-segment metering and branded short links. See README.md beside this
// file for the data model and the owner's setup steps.
import express from "express";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { resolveCname } from "node:dns/promises";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { confirmAvailability } from "../../alerts.js";
import { waitlistEnabled } from "../../mail.js";
import { klaviyoRestockText } from "../klaviyo/sms.js";
import { nextSendable, parsePhone, priceTable, sendable } from "./phone.js";
import { countSegments } from "./segments.js";
import {
  confirmText,
  consentVersion,
  helpText,
  keyword,
  language,
  restockText,
} from "./messages.js";
import { twilio } from "./twilio.js";
import * as bills from "./usage.js";
import { migrateOrderTexts, orderTexts } from "./order-texts.js";
import { enabled as wideLanguages, legacyLocales } from "../i18n/t.js";
import { buyerLanguage, noticeLanguage } from "../i18n/buyer.js";
import { signupGate, storefrontCountry } from "../markets/gate.js";

const day = 86400000;
const proxyPath = "/apps/stock-options/f/sms";
const hostPattern =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const codePattern = /^[A-Za-z0-9]{8}$/;
// Requests per minute and shop on the storefront (app proxy) routes.
export const proxyLimits = { config: 1200, subscribe: 60, link: 1200 };
const midPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

const orderQuery = `query SmsOrder($id:ID!){order(id:$id){id name cancelledAt customerLocale
  customer{defaultPhoneNumber{phoneNumber marketingState}}
  lineItems(first:100){nodes{currentQuantity sellingPlan{sellingPlanId name} variant{id}}}}}`;
const shopQuery = `query SmsShop{shop{name primaryDomain{host}}}`;

const subscribeInput = z.strictObject({
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  phone: z.string().min(1).max(32),
  // The exact consent wording the buyer ticked. An unticked box, or a page
  // that shows other wording, cannot create a signup.
  consent: z.literal(consentVersion),
  locale: z.string().max(35).optional(),
});
const saveInput = z.strictObject({
  action: z.literal("smsSave"),
  enabled: z.boolean(),
  restock: z.boolean(),
  confirm: z.boolean(),
  brand: z
    .string()
    .max(30)
    .regex(/^[^\u0000-\u001f\u007f]*$/)
    .optional(),
  // Monthly spending limit in US dollars. Nothing is sent beyond it.
  capUsd: z.number().min(0).max(10000).multipleOf(0.01),
  linkMode: z.enum(["app", "storefront", "custom"]),
  linkHost: z.string().max(253).optional(),
});

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_settings(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0,
      restock INTEGER NOT NULL DEFAULT 1,
      confirm INTEGER NOT NULL DEFAULT 0,
      brand TEXT,
      cap_micros INTEGER NOT NULL DEFAULT 0,
      link_mode TEXT NOT NULL DEFAULT 'app' CHECK(link_mode IN('app','storefront','custom')),
      link_host TEXT,
      store_host TEXT,
      provider_fault INTEGER,
      updated INTEGER NOT NULL);
    -- One waiting restock signup. phone is sealed. tag is a keyed digest of
    -- the number, bound to the shop, used only to deduplicate and erase.
    CREATE TABLE IF NOT EXISTS sms_subs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,tag TEXT NOT NULL,phone TEXT NOT NULL,
      locale TEXT NOT NULL,country TEXT NOT NULL,area TEXT,
      consent TEXT NOT NULL,created INTEGER NOT NULL,
      retry INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,id,tag));
    CREATE INDEX IF NOT EXISTS sms_subs_age ON sms_subs(shop,created);
    CREATE INDEX IF NOT EXISTS sms_subs_tag ON sms_subs(shop,tag);
    -- One row per text, written before the provider request. payload is the
    -- sealed number and body.
    CREATE TABLE IF NOT EXISTS sms_messages(
      mid TEXT PRIMARY KEY,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN('restock','confirm')),
      ref TEXT NOT NULL,tag TEXT NOT NULL,payload TEXT NOT NULL,
      country TEXT NOT NULL,area TEXT,
      segments INTEGER NOT NULL,cost_micros INTEGER NOT NULL,
      period TEXT NOT NULL,charged INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK(state IN('sending','retry','uncertain','sent','delivered','undelivered','failed')),
      reason TEXT,sid TEXT,attempts INTEGER NOT NULL DEFAULT 1,
      retry INTEGER NOT NULL DEFAULT 0,started INTEGER NOT NULL,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      -- counted: 0 = billed on our own estimate so far, 1 = the provider's
      -- segment count was applied, 2 = it never became available.
      -- count_at is when to ask the provider next.
      counted INTEGER NOT NULL DEFAULT 0,count_at INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS sms_one_confirmation
      ON sms_messages(shop,ref) WHERE kind='confirm';
    CREATE INDEX IF NOT EXISTS sms_messages_state ON sms_messages(shop,state,retry);
    CREATE INDEX IF NOT EXISTS sms_messages_age ON sms_messages(shop,updated);
    CREATE INDEX IF NOT EXISTS sms_messages_tag ON sms_messages(shop,tag);
    -- Paid orders waiting for the worker. Only the order ID is kept.
    CREATE TABLE IF NOT EXISTS sms_orders(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN('queued','done')),
      queued INTEGER NOT NULL,retry INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,order_id));
    -- One short link per product variant, shared by every recipient, so a
    -- click cannot be traced to a buyer.
    CREATE TABLE IF NOT EXISTS sms_links(
      code TEXT PRIMARY KEY,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,created INTEGER NOT NULL,
      UNIQUE(shop,id));
    CREATE TABLE IF NOT EXISTS sms_clicks(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL,day TEXT NOT NULL,n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,code,day));
    -- Billing ledger: totals per month and destination country. No number,
    -- no message, no buyer.
    CREATE TABLE IF NOT EXISTS sms_ledger(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      period TEXT NOT NULL,country TEXT NOT NULL,
      messages INTEGER NOT NULL DEFAULT 0,segments INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,period,country));
    -- Numbers that replied STOP to the shared sender. Only a keyed digest
    -- is kept, for every shop, so that the opt-out outlives one install.
    -- The same table remembers each inbound START already applied, as
    -- 'start:' plus a keyed digest of the provider's message ID. A signed
    -- request carries no timestamp, so a captured START could otherwise be
    -- replayed after a later STOP and lift it. Such a row is never an
    -- opt-out: opt-outs are only ever looked up by a number's own digest.
    CREATE TABLE IF NOT EXISTS sms_optouts(
      tag TEXT PRIMARY KEY,at INTEGER NOT NULL);
  `);
  const columns = db
    .prepare("PRAGMA table_info(sms_messages)")
    .all()
    .map(({ name }) => name);
  if (!columns.includes("counted"))
    db.exec("ALTER TABLE sms_messages ADD counted INTEGER NOT NULL DEFAULT 0");
  if (!columns.includes("count_at"))
    db.exec("ALTER TABLE sms_messages ADD count_at INTEGER");
  // 1 once the other features were told about a sent text (see announce).
  if (!columns.includes("announced"))
    db.exec(
      "ALTER TABLE sms_messages ADD announced INTEGER NOT NULL DEFAULT 0",
    );
  db.exec(`CREATE INDEX IF NOT EXISTS sms_messages_count
    ON sms_messages(shop,count_at) WHERE charged=1 AND counted=0`);
  // Billing through Shopify (usage.js). bill is the text's one verdict: the
  // idempotency key of the usage batch it is in, or '-' and the reason it
  // is not billed. NULL until its segment count is final.
  if (!columns.includes("bill"))
    db.exec("ALTER TABLE sms_messages ADD bill TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS sms_messages_bill
    ON sms_messages(shop,started) WHERE charged=1 AND bill IS NULL`);
  // The price per segment the owner accepted for billing through Shopify,
  // in millionths of a dollar, and when. Nothing sent earlier is billed.
  const settings = db
    .prepare("PRAGMA table_info(sms_settings)")
    .all()
    .map(({ name }) => name);
  if (!settings.includes("bill_micros"))
    db.exec("ALTER TABLE sms_settings ADD bill_micros INTEGER");
  if (!settings.includes("bill_at"))
    db.exec("ALTER TABLE sms_settings ADD bill_at INTEGER");
  migrateOrderTexts(db);
}

// transport replaces fetch for Twilio, clock replaces Date.now, resolve
// replaces the CNAME lookup and manage the lookup of a buyer's cancel link
// (order-texts.js). Tests inject them.
export function createSms({
  transport = (...input) => fetch(...input),
  clock = Date.now,
  resolve = resolveCname,
  manage,
} = {}) {
  const digest = (env, parts) =>
    createHmac("sha256", env.DATA_KEY)
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 40);
  const shopTag = (env, shop, e164) =>
    digest(env, ["sms-phone-v1", shop, e164]);
  const stopTag = (env, e164) => digest(env, ["sms-optout-v1", e164]);
  const period = (at) => new Date(at).toISOString().slice(0, 7);
  const settingsOf = (d, shop) =>
    d.one("SELECT * FROM sms_settings WHERE shop=?", shop);
  const stopped = (ctx, e164) =>
    !!ctx.d.one(
      "SELECT 1 FROM sms_optouts WHERE tag=?",
      stopTag(ctx.env, e164),
    );
  // Outside production only the configured test number can be texted, the
  // same rule the mail paths apply with QA_INBOX.
  const allowedNumber = (env, e164) =>
    env.NODE_ENV === "production" ||
    (parsePhone(env.SMS_QA_PHONE ?? "")?.e164 ?? null) === e164;

  function spent(d, shop, at) {
    const billed =
      d.one(
        "SELECT coalesce(sum(cost_micros),0) n FROM sms_ledger WHERE shop=? AND period=?",
        shop,
        period(at),
      )?.n ?? 0;
    // Texts in flight count too, so a burst cannot overrun the limit.
    const open =
      d.one(
        "SELECT coalesce(sum(cost_micros),0) n FROM sms_messages WHERE shop=? AND charged=0 AND state IN('sending','retry','uncertain')",
        shop,
      )?.n ?? 0;
    return billed + open;
  }
  function charge(d, row, sign = 1, segments = row.segments) {
    const cost = Math.round((row.cost_micros / row.segments) * segments);
    d.run(
      `INSERT INTO sms_ledger(shop,period,country,messages,segments,cost_micros)
       VALUES(?,?,?,?,?,?) ON CONFLICT(shop,period,country) DO UPDATE SET
       messages=messages+excluded.messages,segments=segments+excluded.segments,
       cost_micros=cost_micros+excluded.cost_micros`,
      row.shop,
      row.period,
      row.country,
      sign,
      sign * segments,
      sign * cost,
    );
  }

  // "ok", or why a text may not be sent now. Checked before the first
  // attempt and again before every retry.
  function gate(ctx, settings, { e164, country, area, cost }, at) {
    if (stopped(ctx, e164)) return { no: "opted_out" };
    if (!allowedNumber(ctx.env, e164)) return { no: "blocked" };
    if (!country || !priceTable(ctx.env)[country])
      return { no: "unsupported_country" };
    if (!sendable(country, area, at)) {
      const wait = nextSendable(country, area, at);
      return wait ? { wait } : { no: "unsupported_country" };
    }
    if (spent(ctx.d, ctx.shop, at) + cost > settings.cap_micros)
      return { wait: at + 3600000, budget: true };
    // While texts are billed through Shopify: the same budget within the
    // billing cycle, and the owner's cap on all usage charges.
    const held = bills.stop(ctx, settings, cost, at);
    if (held) return { wait: at + 3600000, [held]: true };
    return { ok: true };
  }

  function link(ctx, settings, id) {
    let row = ctx.d.one(
      "SELECT code FROM sms_links WHERE shop=? AND id=?",
      ctx.shop,
      id,
    );
    if (!row) {
      // 8 characters from a 62 letter alphabet, without modulo bias.
      const letters =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      let code = "";
      while (code.length < 8) {
        const byte = randomBytes(1)[0];
        if (byte < 248) code += letters[byte % 62];
      }
      ctx.d.run(
        "INSERT OR IGNORE INTO sms_links(code,shop,id,created) VALUES(?,?,?,?)",
        code,
        ctx.shop,
        id,
        clock(),
      );
      row = ctx.d.one(
        "SELECT code FROM sms_links WHERE shop=? AND id=?",
        ctx.shop,
        id,
      );
    }
    if (settings.link_mode === "custom" && settings.link_host)
      return "https://" + settings.link_host + "/f/sms/l/" + row.code;
    if (settings.link_mode === "storefront" && settings.link_host)
      return "https://" + settings.link_host + proxyPath + "/l/" + row.code;
    return ctx.env.APP_URL + "/f/sms/l/" + row.code;
  }

  // Call inside a transaction.
  function accept(d, mid, sid, segments, at) {
    const row = d.one("SELECT * FROM sms_messages WHERE mid=?", mid);
    if (!row || row.charged || !["sending", "uncertain"].includes(row.state))
      return;
    const billed = segments ?? row.segments;
    d.run(
      "UPDATE sms_messages SET state='sent',sid=?,charged=1,segments=?,cost_micros=?,reason=NULL,updated=?,count_at=? WHERE mid=?",
      sid,
      billed,
      Math.round((row.cost_micros / row.segments) * billed),
      at,
      // Also without any status callback the count is asked for.
      at + 60000,
      mid,
    );
    charge(d, row, 1, billed);
    d.run("UPDATE sms_settings SET provider_fault=NULL WHERE shop=?", row.shop);
  }
  const accepted = (d, ...rest) => d.atomic(() => accept(d, ...rest));
  const fail = (d, mid, reason, at) =>
    d.run(
      "UPDATE sms_messages SET state='failed',reason=?,updated=? WHERE mid=? AND state IN('sending','retry','uncertain')",
      reason,
      at,
      mid,
    );

  // One provider request for a row already recorded as 'sending'.
  async function attempt(ctx, api, row) {
    const { phone, body } = ctx.v.open(ctx.shop, row.payload);
    const result = await api.send({
      to: phone,
      body,
      callback: ctx.env.APP_URL + "/f/sms/status/" + row.mid,
    });
    const at = clock();
    if (result.sid)
      return accepted(ctx.d, row.mid, result.sid, result.segments, at);
    if (result.uncertain)
      return ctx.d.run(
        "UPDATE sms_messages SET state='uncertain',updated=? WHERE mid=? AND state='sending'",
        at,
        row.mid,
      );
    if (result.throttled || result.refused === "auth") {
      if (result.refused)
        ctx.d.run(
          "UPDATE sms_settings SET provider_fault=? WHERE shop=?",
          at,
          ctx.shop,
        );
      if (row.attempts >= 5)
        return fail(
          ctx.d,
          row.mid,
          result.refused ? "provider" : "throttled",
          at,
        );
      return ctx.d.run(
        "UPDATE sms_messages SET state='retry',retry=?,updated=? WHERE mid=? AND state='sending'",
        at + (result.refused ? 900000 : 60000 * 2 ** row.attempts),
        at,
        row.mid,
      );
    }
    if (result.refused === "opted_out")
      ctx.d.run(
        "INSERT OR IGNORE INTO sms_optouts(tag,at) VALUES(?,?)",
        stopTag(ctx.env, phone),
        at,
      );
    return fail(ctx.d, row.mid, result.refused, at);
  }

  function record(ctx, { kind, ref, tag, phone, body, country, area }, at) {
    const segments = countSegments(body);
    const mid = randomUUID();
    const result = ctx.d.run(
      `INSERT OR IGNORE INTO sms_messages(mid,shop,kind,ref,tag,payload,country,area,segments,cost_micros,period,state,started,created,updated)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,'sending',?,?,?)`,
      mid,
      ctx.shop,
      kind,
      ref,
      tag,
      ctx.v.seal(ctx.shop, { phone, body }),
      country,
      area,
      segments,
      segments * priceTable(ctx.env)[country],
      period(at),
      at,
      at,
      at,
    );
    return result.changes
      ? ctx.d.one("SELECT * FROM sms_messages WHERE mid=?", mid)
      : null;
  }

  // Order texts with FEATURE_ORDER_MAIL on as well (order-texts.js).
  const texts = orderTexts(
    { clock, gate, record, attempt, shopTag, orderQuery },
    manage,
  );

  // Restock: a waiting signup whose variant is confirmed sellable again.
  async function restocks(ctx, api, settings) {
    const now = clock();
    const rows = ctx.d.all(
      `SELECT s.id,s.tag,s.phone,s.locale,s.country,s.area,i.title FROM sms_subs s
       JOIN items i ON i.shop=s.shop AND i.id=s.id
       WHERE s.shop=? AND s.retry<=? AND i.stock>0 AND i.planonly=0 AND i.url IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM pending_plans p WHERE p.shop=s.shop AND p.id=s.id)
       ORDER BY s.created LIMIT 20`,
      ctx.shop,
      now,
    );
    if (!rows.length) return;
    // The cached stock only nominates candidates. Shopify decides.
    const ids = [
      ...new Set(rows.map((r) => "gid://shopify/ProductVariant/" + r.id)),
    ];
    const { nodes } = await ctx.g(confirmAvailability, { ids });
    const live = new Set(
      (nodes ?? [])
        .filter(
          (n) =>
            n?.inventoryItem?.tracked &&
            Number.isSafeInteger(n.sellableOnlineQuantity) &&
            n.sellableOnlineQuantity > 0 &&
            n.product?.status === "ACTIVE" &&
            n.product.requiresSellingPlan === false &&
            (n.product.onlineStoreUrl || n.product.publishedAt),
        )
        .map((n) => n.id),
    );
    const defer = (row, retry) =>
      ctx.d.run(
        "UPDATE sms_subs SET retry=? WHERE shop=? AND id=? AND tag=?",
        retry,
        ctx.shop,
        row.id,
        row.tag,
      );
    const drop = (row) =>
      ctx.d.run(
        "DELETE FROM sms_subs WHERE shop=? AND id=? AND tag=?",
        ctx.shop,
        row.id,
        row.tag,
      );
    let audited = false;
    for (const row of rows) {
      if (
        !live.has("gid://shopify/ProductVariant/" + row.id) ||
        !waitlistEnabled(ctx.d, ctx.shop, row.id)
      ) {
        defer(row, now + 300000);
        continue;
      }
      if (!audited) {
        ctx.v.audit(ctx.shop, "sms_restock_send");
        audited = true;
      }
      const phone = ctx.v.open(ctx.shop, row.phone);
      // Under Klaviyo delivery a number with SMS marketing consent gets its
      // restock text from the store's Klaviyo flow, not a second one here.
      const handed = klaviyoRestockText(ctx, ctx.shop, phone, row.id);
      if (handed) {
        if (handed === "sent") drop(row);
        else defer(row, now + 300000);
        continue;
      }
      const body = restockText(row.locale, {
        brand: settings.brand,
        title: row.title,
        link: link(ctx, settings, row.id),
      });
      const cost =
        countSegments(body) * (priceTable(ctx.env)[row.country] ?? 0);
      const verdict = gate(
        ctx,
        settings,
        { e164: phone, country: row.country, area: row.area, cost },
        now,
      );
      if (verdict.no) {
        // Blocked outside production: keep waiting. Otherwise the signup
        // can never be served and is removed.
        if (verdict.no === "blocked") defer(row, now + 3600000);
        else drop(row);
        continue;
      }
      if (verdict.wait) {
        defer(row, verdict.wait);
        continue;
      }
      // Intent and the end of the signup commit together: one signup can
      // never produce two texts.
      let message;
      ctx.d.atomic(() => {
        if (!drop(row).changes) return;
        message = record(
          ctx,
          {
            kind: "restock",
            ref: row.id,
            tag: row.tag,
            phone,
            body,
            country: row.country,
            area: row.area,
          },
          now,
        );
      });
      if (message) await attempt(ctx, api, message);
    }
  }

  // Preorder confirmations: the webhook only queued the order ID.
  async function confirmations(ctx, api, settings) {
    const now = clock();
    const rows = ctx.d.all(
      "SELECT order_id,queued FROM sms_orders WHERE shop=? AND state='queued' AND retry<=? ORDER BY queued LIMIT 5",
      ctx.shop,
      now,
    );
    const done = (id) =>
      ctx.d.run(
        "UPDATE sms_orders SET state='done' WHERE shop=? AND order_id=?",
        ctx.shop,
        id,
      );
    let audited = false;
    for (const { order_id: id, queued } of rows) {
      // A confirmation that could not go out within a day is not sent late.
      if (!settings.confirm || now - queued > day) {
        done(id);
        continue;
      }
      const { order } = await ctx.g(orderQuery, {
        id: "gid://shopify/Order/" + id,
      });
      const lines = (order?.lineItems?.nodes ?? []).filter((line) => {
        const plan = /^gid:\/\/shopify\/SellingPlan\/([1-9]\d*)$/.exec(
          line?.sellingPlan?.sellingPlanId ?? "",
        )?.[1];
        return (
          plan &&
          line.currentQuantity > 0 &&
          ctx.d.one(
            "SELECT 1 FROM plans WHERE shop=? AND plan=?",
            ctx.shop,
            plan,
          )
        );
      });
      // Only a buyer who gave Shopify SMS consent for this number is
      // texted. A restock signup does not cover order messages.
      const contact = order?.customer?.defaultPhoneNumber;
      const parsed =
        contact?.marketingState === "SUBSCRIBED"
          ? parsePhone(contact.phoneNumber)
          : null;
      if (!order || order.cancelledAt || !lines.length || !parsed) {
        done(id);
        continue;
      }
      if (!audited) {
        ctx.v.audit(ctx.shop, "sms_confirmation_send");
        audited = true;
      }
      const etas = new Set(
        lines.map(
          (line) =>
            ctx.d.one(
              "SELECT eta FROM items WHERE shop=? AND id=?",
              ctx.shop,
              /(\d+)$/.exec(line.variant?.id ?? "")?.[1] ?? "",
            )?.eta ?? null,
        ),
      );
      // Texts exist in English, French and Spanish. With FEATURE_I18N the
      // order's language, the customer's and the shop's primary language
      // are tried in that order before English.
      const spoken = wideLanguages(ctx.env)
        ? await noticeLanguage(ctx.d, ctx.env, ctx.shop, {
            orderLocale: order.customerLocale ?? null,
            g: ctx.g,
            orderId: id,
            allowed: legacyLocales,
          })
        : order.customerLocale;
      const body = texts.on(ctx.env)
        ? await texts.confirmBody(ctx, settings, order, lines, id)
        : confirmText(spoken, {
            brand: settings.brand,
            name: order.name,
            eta: etas.size === 1 ? [...etas][0] : null,
          });
      const cost =
        countSegments(body) * (priceTable(ctx.env)[parsed.country] ?? 0);
      const verdict = gate(
        ctx,
        settings,
        { e164: parsed.e164, country: parsed.country, area: parsed.area, cost },
        now,
      );
      if (verdict.no) {
        done(id);
        continue;
      }
      if (verdict.wait) {
        ctx.d.run(
          "UPDATE sms_orders SET retry=? WHERE shop=? AND order_id=?",
          verdict.wait,
          ctx.shop,
          id,
        );
        continue;
      }
      let message;
      ctx.d.atomic(() => {
        done(id);
        message = record(
          ctx,
          {
            kind: "confirm",
            ref: id,
            tag: shopTag(ctx.env, ctx.shop, parsed.e164),
            phone: parsed.e164,
            body,
            country: parsed.country,
            area: parsed.area,
          },
          now,
        );
      });
      if (message) await attempt(ctx, api, message);
    }
  }

  // The bill follows the provider's segment count, not our estimate. The
  // create response has no count for a Messaging Service (num_segments is
  // 0 until the text is sent) and status callbacks do not carry one, so
  // the message is read once the carrier has it. Call inside a transaction.
  function recount(d, mid, segments) {
    const row = d.one("SELECT * FROM sms_messages WHERE mid=?", mid);
    if (!row?.charged || row.counted) return;
    if (segments !== row.segments) {
      charge(d, row, -1);
      const cost = Math.round((row.cost_micros / row.segments) * segments);
      d.run(
        "UPDATE sms_messages SET segments=?,cost_micros=? WHERE mid=?",
        segments,
        cost,
        mid,
      );
      charge(d, { ...row, segments, cost_micros: cost }, 1);
    }
    d.run("UPDATE sms_messages SET counted=1,count_at=NULL WHERE mid=?", mid);
  }
  // Tell the other features about each text the provider accepted, once,
  // when its segment count is final (registry "events"): the plans feature
  // meters a restock text as one alert per segment, and Shopify Flow starts
  // "Restock alert sent". The row is marked first, so nothing is announced
  // twice. The event carries no number and no message text.
  function announce(ctx) {
    if (typeof ctx.emit !== "function") return;
    for (const row of ctx.d.all(
      `SELECT mid,kind,ref,segments,started FROM sms_messages
       WHERE shop=? AND charged=1 AND counted IN(1,2) AND announced=0
       ORDER BY started LIMIT 100`,
      ctx.shop,
    )) {
      if (
        !ctx.d.run(
          "UPDATE sms_messages SET announced=1 WHERE mid=? AND announced=0",
          row.mid,
        ).changes
      )
        continue;
      ctx.emit(
        ctx.shop,
        row.kind === "restock" ? "alert.sent" : "confirmation.sent",
        {
          channel: "sms",
          key: row.mid,
          variantId: row.kind === "restock" ? String(row.ref) : null,
          segments: row.segments,
          at: row.started,
        },
      );
    }
  }
  async function reconcile(ctx, api) {
    const now = clock();
    for (const row of ctx.d.all(
      `SELECT mid,sid,created FROM sms_messages WHERE shop=? AND charged=1
       AND counted=0 AND count_at<=? ORDER BY count_at LIMIT 10`,
      ctx.shop,
      now,
    )) {
      const found = await api.fetch(row.sid);
      if (
        found.segments &&
        ["sent", "delivered", "undelivered", "read"].includes(found.status)
      )
        ctx.d.atomic(() => recount(ctx.d, row.mid, found.segments));
      else if (
        ["failed", "canceled"].includes(found.status) ||
        now - row.created > day
      )
        // Never sent (the status callback reverses that charge), or the
        // provider never produced a count: the estimate stands.
        ctx.d.run(
          "UPDATE sms_messages SET counted=2,count_at=NULL WHERE mid=? AND counted=0",
          row.mid,
        );
      else
        ctx.d.run(
          "UPDATE sms_messages SET count_at=? WHERE mid=? AND counted=0",
          now + 300000,
          row.mid,
        );
    }
  }

  // Lost responses and definite throttles. An unconfirmed text is never
  // sent again until the provider's own list shows it is absent.
  async function recover(ctx, api, settings) {
    const now = clock();
    // A crash between the intent row and the response leaves 'sending'.
    ctx.d.run(
      "UPDATE sms_messages SET state='uncertain',updated=? WHERE shop=? AND state='sending' AND started<=?",
      now,
      ctx.shop,
      now - 60000,
    );
    for (const row of ctx.d.all(
      "SELECT * FROM sms_messages WHERE shop=? AND state='uncertain' AND started<=? ORDER BY started LIMIT 10",
      ctx.shop,
      now - 120000,
    )) {
      const { phone, body } = ctx.v.open(ctx.shop, row.payload);
      const found = await api.find({ to: phone, body, since: row.started });
      if (found.sid) accepted(ctx.d, row.mid, found.sid, found.segments, now);
      else if (found.unknown) {
        if (now - row.started > day) fail(ctx.d, row.mid, "unconfirmed", now);
      } else if (row.attempts >= 3 || now - row.started > 6 * 3600000)
        fail(ctx.d, row.mid, "unconfirmed", now);
      else
        ctx.d.run(
          "UPDATE sms_messages SET state='retry',retry=?,updated=? WHERE mid=? AND state='uncertain'",
          now,
          now,
          row.mid,
        );
    }
    for (const row of ctx.d.all(
      "SELECT * FROM sms_messages WHERE shop=? AND state='retry' AND retry<=? ORDER BY retry LIMIT 10",
      ctx.shop,
      now,
    )) {
      if (now - row.created > 6 * 3600000) {
        fail(ctx.d, row.mid, "expired", now);
        continue;
      }
      const { phone } = ctx.v.open(ctx.shop, row.payload);
      // Its own cost is already counted as in flight.
      const verdict = gate(
        ctx,
        settings,
        { e164: phone, country: row.country, area: row.area, cost: 0 },
        now,
      );
      if (verdict.no) {
        fail(ctx.d, row.mid, verdict.no, now);
        continue;
      }
      if (verdict.wait) {
        ctx.d.run(
          "UPDATE sms_messages SET retry=?,updated=? WHERE mid=?",
          verdict.wait,
          now,
          row.mid,
        );
        continue;
      }
      const claimed = ctx.d.run(
        "UPDATE sms_messages SET state='sending',attempts=attempts+1,started=?,updated=? WHERE mid=? AND state='retry'",
        now,
        now,
        row.mid,
      );
      if (claimed.changes)
        await attempt(ctx, api, { ...row, attempts: row.attempts + 1 });
    }
  }

  function redirect(ctx, shopOf) {
    return (req, res) => {
      res.set({
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      });
      const code = req.params.code;
      const row = codePattern.test(code)
        ? ctx.d.one(
            `SELECT l.shop,l.id,i.url,s.store_host FROM sms_links l
             LEFT JOIN items i ON i.shop=l.shop AND i.id=l.id
             LEFT JOIN sms_settings s ON s.shop=l.shop WHERE l.code=?`,
            code,
          )
        : null;
      const shop = shopOf(req);
      if (
        !row ||
        (shop && row.shop !== shop) ||
        !ctx.permitted(row.shop) ||
        !ctx.accepted(row.shop)
      )
        return res.sendStatus(404);
      // Count the visit. No address, agent, cookie or recipient is read or
      // stored: every buyer of this variant shares the link. Prefetchers
      // are not visits.
      if (
        !/prefetch|preview/i.test(
          req.get("Sec-Purpose") ?? req.get("Purpose") ?? "",
        )
      )
        ctx.d.run(
          `INSERT INTO sms_clicks(shop,code,day,n) VALUES(?,?,?,1)
           ON CONFLICT(shop,code,day) DO UPDATE SET n=n+1`,
          row.shop,
          code,
          new Date(clock()).toISOString().slice(0, 10),
        );
      // Only a destination Shopify gave us, never one from the request.
      const target = /^https:\/\/[^\s]+$/.test(row.url ?? "")
        ? row.url
        : "https://" + (row.store_host ?? row.shop);
      res.redirect(302, target);
    };
  }

  return {
    name: "sms",
    flag: "FEATURE_SMS",
    migrate,
    panel: "panel.html",

    actions: {
      smsSave: {
        owner: true,
        async handler(ctx) {
          const input = saveInput.parse(ctx.body);
          const api = twilio(ctx.env, transport);
          if (input.enabled && !api.configured)
            return { ok: false, reason: "provider_missing" };
          if (input.enabled && input.capUsd <= 0)
            return { ok: false, reason: "budget_required" };
          const { shop } = await ctx.g(shopQuery);
          const storeHost = hostPattern.test(shop?.primaryDomain?.host ?? "")
            ? shop.primaryDomain.host
            : ctx.shop;
          let linkHost = null;
          if (input.linkMode === "storefront") linkHost = storeHost;
          if (input.linkMode === "custom") {
            linkHost = (input.linkHost ?? "").trim().toLowerCase();
            const target = new URL(ctx.env.APP_URL).hostname.toLowerCase();
            if (!hostPattern.test(linkHost))
              return { ok: false, reason: "domain_invalid" };
            // The domain must already point at this app. Nothing is
            // requested from it: only its DNS record is read.
            const names = await resolve(linkHost).catch(() => []);
            if (
              !names.some(
                (name) =>
                  String(name).toLowerCase().replace(/\.$/, "") === target,
              )
            )
              return { ok: false, reason: "domain_unverified", target };
          }
          const brand =
            (input.brand ?? "").trim() ||
            String(shop?.name ?? "")
              .slice(0, 30)
              .trim() ||
            ctx.shop.replace(".myshopify.com", "");
          // Saving with text messages on accepts the price per segment the
          // plan bills through Shopify, as read now. A plan that could not
          // be read leaves the earlier acceptance as it is.
          const offer = input.enabled ? await bills.offered(ctx) : undefined;
          // Consent is only taken from a session that is still valid.
          if (offer !== undefined && ctx.expires <= Date.now())
            ctx.fail("session", 401);
          const before = settingsOf(ctx.d, ctx.shop);
          const now = clock();
          ctx.d.run(
            `INSERT INTO sms_settings(shop,enabled,restock,confirm,brand,cap_micros,link_mode,link_host,store_host,updated)
             VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(shop) DO UPDATE SET
             enabled=excluded.enabled,restock=excluded.restock,confirm=excluded.confirm,
             brand=excluded.brand,cap_micros=excluded.cap_micros,link_mode=excluded.link_mode,
             link_host=excluded.link_host,store_host=excluded.store_host,updated=excluded.updated`,
            ctx.shop,
            +input.enabled,
            +input.restock,
            +input.confirm,
            brand,
            Math.round(input.capUsd * 1e6),
            input.linkMode,
            linkHost,
            storeHost,
            now,
          );
          if (offer !== undefined)
            ctx.d.run(
              "UPDATE sms_settings SET bill_micros=?,bill_at=? WHERE shop=?",
              offer,
              // An acceptance that already covers this price keeps its date.
              offer == null
                ? null
                : before?.bill_micros >= offer && before.bill_at != null
                  ? before.bill_at
                  : now,
              ctx.shop,
            );
          return { ok: true };
        },
      },
    },

    load(ctx) {
      const now = clock();
      const s = settingsOf(ctx.d, ctx.shop);
      const usage = ctx.d
        .all(
          "SELECT country,messages,segments,cost_micros FROM sms_ledger WHERE shop=? AND period=? ORDER BY country",
          ctx.shop,
          period(now),
        )
        .map((row) => ({
          country: row.country,
          messages: row.messages,
          segments: row.segments,
          costUsd: row.cost_micros / 1e6,
        }));
      const total = usage.reduce((sum, row) => sum + row.costUsd, 0);
      const cap = (s?.cap_micros ?? 0) / 1e6;
      const states = Object.fromEntries(
        ctx.d
          .all(
            "SELECT state,count(*) n FROM sms_messages WHERE shop=? GROUP BY state",
            ctx.shop,
          )
          .map((row) => [row.state, row.n]),
      );
      return {
        owner: Boolean(ctx.staff.owner),
        configured: twilio(ctx.env, transport).configured,
        enabled: Boolean(s?.enabled),
        restock: s ? Boolean(s.restock) : true,
        confirm: Boolean(s?.confirm),
        // The confirmation carries the cancel link and delays are texted.
        orderTexts: texts.on(ctx.env),
        brand: s?.brand ?? "",
        capUsd: cap,
        linkMode: s?.link_mode ?? "app",
        linkHost: s?.link_mode === "custom" ? (s.link_host ?? "") : "",
        appHost: new URL(ctx.env.APP_URL).hostname,
        // Shown before anything is configured: what a text costs, where.
        prices: Object.entries(priceTable(ctx.env)).map(
          ([country, micros]) => ({ country, usd: micros / 1e6 }),
        ),
        period: period(now),
        usage,
        spentUsd: Math.round(total * 1e6) / 1e6,
        // Warn at 80% and stop at 100%. The plan is never changed.
        warning: !cap
          ? null
          : total >= cap
            ? "limit"
            : total >= cap * 0.8
              ? "near"
              : null,
        providerFault: Boolean(s?.provider_fault),
        // Billing of segments through Shopify: what is billed, waiting and
        // not billed in this billing cycle, and whether a limit stopped
        // sending. null unless plans are on.
        billing: bills.view(
          ctx,
          s,
          // The cheapest text: below that much room, nothing more is sent.
          Object.values(priceTable(ctx.env)).reduce(
            (least, micros) => Math.min(least, micros),
            Infinity,
          ),
          now,
        ),
        waiting:
          ctx.d.one("SELECT count(*) n FROM sms_subs WHERE shop=?", ctx.shop)
            ?.n ?? 0,
        // Counts for the last 30 days (older texts are deleted).
        sent:
          (states.sent ?? 0) +
          (states.delivered ?? 0) +
          (states.undelivered ?? 0),
        delivered: states.delivered ?? 0,
        // Not named "failed": the shell reads view.failed as a failed load.
        undelivered: (states.failed ?? 0) + (states.undelivered ?? 0),
        clicks:
          ctx.d.one(
            "SELECT coalesce(sum(n),0) n FROM sms_clicks WHERE shop=? AND day>=?",
            ctx.shop,
            new Date(now - 30 * day).toISOString().slice(0, 10),
          )?.n ?? 0,
      };
    },

    proxy(router, ctx) {
      // One budget per route and shop. A product page view (/config) or a
      // burst of link taps after a restock must never use up the signup
      // budget, or each other's.
      const perShop = (max) =>
        rateLimit({
          windowMs: 60000,
          limit: max,
          keyGenerator: (req) => req.query.shop,
        });
      // What the signup block needs to decide whether to show itself. It is
      // the same for every buyer of the shop and is read on every view of
      // a sold-out product, so it may be cached briefly. /subscribe checks
      // the settings again.
      router.get("/config", perShop(proxyLimits.config), (req, res) => {
        const s = settingsOf(ctx.d, req.query.shop);
        res.set("Cache-Control", "public, max-age=60");
        const on = Boolean(
          s?.enabled && s.restock && twilio(ctx.env, transport).configured,
        );
        res.json({
          enabled: on,
          consent: consentVersion,
          countries: on ? Object.keys(priceTable(ctx.env)).sort() : [],
        });
      });
      router.post("/subscribe", perShop(proxyLimits.subscribe), (req, res) => {
        const shop = req.query.shop;
        res.set("Cache-Control", "no-store");
        const input = subscribeInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: "invalid" });
        const s = settingsOf(ctx.d, shop);
        if (!s?.enabled || !s.restock || !twilio(ctx.env, transport).configured)
          return res.status(503).json({ error: "unavailable" });
        const parsed = parsePhone(input.data.phone);
        if (!parsed) return res.status(400).json({ error: "invalid_phone" });
        if (!parsed.country || !priceTable(ctx.env)[parsed.country])
          return res.status(422).json({ error: "unsupported_country" });
        // Market signup rule (features/markets). Both the country of the
        // number, which the server derives itself, and the storefront
        // country of the market path, when there is one, must take signups.
        if (
          !signupGate(ctx.d, ctx.env, shop, [
            parsed.country,
            storefrontCountry(req),
          ]).ok
        )
          return res.status(422).json({ error: "unsupported_country" });
        const { id } = input.data;
        if (
          !ctx.d.one(
            "SELECT 1 FROM items WHERE shop=? AND id=? AND url IS NOT NULL AND stock<=0",
            shop,
            id,
          ) ||
          !waitlistEnabled(ctx.d, shop, id) ||
          // New signups pause at the plan limit, as for email alerts.
          !ctx.withinPlan(shop, "alerts")
        )
          return res.status(409).json({ error: "not_waiting" });
        if (!allowedNumber(ctx.env, parsed.e164))
          return res.status(403).json({ error: "test_only" });
        const now = clock();
        if (
          ctx.d.one(
            "SELECT 1 FROM sms_subs WHERE shop=? AND created>? LIMIT 1 OFFSET 499",
            shop,
            now - 3600000,
          )
        )
          return res.status(429).json({ error: "busy" });
        const tag = shopTag(ctx.env, shop, parsed.e164);
        // From here the answer is the same whether or not the number is
        // new, already waiting or opted out: the form reveals nothing
        // about a number someone else typed.
        const recent = ctx.d.one(
          "SELECT count(*) n FROM sms_subs WHERE shop=? AND tag=? AND created>?",
          shop,
          tag,
          now - day,
        ).n;
        if (!stopped(ctx, parsed.e164) && recent < 5)
          ctx.d.run(
            `INSERT INTO sms_subs(shop,id,tag,phone,locale,country,area,consent,created)
             VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(shop,id,tag) DO NOTHING`,
            shop,
            id,
            tag,
            ctx.v.seal(shop, parsed.e164),
            wideLanguages(ctx.env)
              ? buyerLanguage(
                  ctx.d,
                  shop,
                  { recorded: input.data.locale },
                  legacyLocales,
                )
              : language(input.data.locale),
            parsed.country,
            parsed.area,
            consentVersion,
            now,
          );
        res.status(202).json({ accepted: true });
      });
      // The merchant's own storefront domain in the link.
      router.get(
        "/l/:code",
        perShop(proxyLimits.link),
        redirect(ctx, (req) => req.query.shop),
      );
      texts.mount(
        router,
        ctx,
        perShop(proxyLimits.link),
        (req) => req.query.shop,
      );
    },

    routes(router, ctx) {
      // One shared budget per route. No client address is used as a key.
      const shared = (max) =>
        rateLimit({ windowMs: 60000, limit: max, keyGenerator: () => "all" });
      router.get(
        "/l/:code",
        shared(1200),
        redirect(ctx, () => null),
      );
      texts.mount(router, ctx, shared(1200), () => null);

      const form = express.urlencoded({ extended: false, limit: "16kb" });
      const signed = (req, res, next) => {
        res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
        const api = twilio(ctx.env, transport);
        if (
          !api.valid(
            ctx.env.APP_URL + req.originalUrl,
            req.body,
            req.get("X-Twilio-Signature"),
          ) ||
          req.body?.AccountSid !== ctx.env.TWILIO_ACCOUNT_SID
        )
          return res.sendStatus(403);
        next();
      };

      // STOP, START and HELP from a buyer's phone.
      router.post("/inbound", shared(1200), form, signed, (req, res) => {
        const now = clock();
        const parsed = parsePhone(req.body.From ?? "");
        const advanced = String(req.body.OptOutType ?? "").toLowerCase();
        const word = ["stop", "start", "help"].includes(advanced)
          ? advanced
          : keyword(req.body.Body);
        let reply = "";
        if (parsed && word === "stop") {
          ctx.d.atomic(() => {
            ctx.d.run(
              "INSERT OR IGNORE INTO sms_optouts(tag,at) VALUES(?,?)",
              stopTag(ctx.env, parsed.e164),
              now,
            );
            // Withdraw every waiting signup and queued text for the number.
            for (const { shop } of ctx.d.all(
              "SELECT shop FROM sms_subs UNION SELECT shop FROM sms_messages WHERE state='retry'",
            )) {
              const tag = shopTag(ctx.env, shop, parsed.e164);
              ctx.d.run(
                "DELETE FROM sms_subs WHERE shop=? AND tag=?",
                shop,
                tag,
              );
              ctx.d.run(
                "UPDATE sms_messages SET state='failed',reason='opted_out',updated=? WHERE shop=? AND tag=? AND state='retry'",
                now,
                shop,
                tag,
              );
            }
          });
        } else if (parsed && word === "start") {
          // START lifts the opt-out once per inbound message. The message
          // ID is part of the signed body, so a replayed copy of an old
          // START (same ID) changes nothing, and one without an ID is not
          // trusted to undo a STOP.
          const sid = req.body.MessageSid ?? req.body.SmsSid;
          if (/^(SM|MM)[0-9a-f]{32}$/i.test(sid ?? ""))
            ctx.d.atomic(() => {
              const fresh = ctx.d.run(
                "INSERT OR IGNORE INTO sms_optouts(tag,at) VALUES(?,?)",
                "start:" + digest(ctx.env, ["sms-inbound-v1", sid]),
                now,
              ).changes;
              if (fresh)
                ctx.d.run(
                  "DELETE FROM sms_optouts WHERE tag=?",
                  stopTag(ctx.env, parsed.e164),
                );
            });
        }
        if (word === "help" && ctx.env.SMS_HELP_REPLY !== "0") {
          const body = String(req.body.Body ?? "").toLowerCase();
          reply = helpText(
            /aide/.test(body) ? "fr" : /ayuda/.test(body) ? "es" : "en",
            ctx.env.SMS_HELP_CONTACT,
          );
        }
        // Twilio sends its own STOP and START confirmations. A reply of
        // ours to a number that just stopped would be refused.
        const escaped = reply.replace(
          /[<>&'"]/g,
          (c) =>
            ({
              "<": "&lt;",
              ">": "&gt;",
              "&": "&amp;",
              "'": "&apos;",
              '"': "&quot;",
            })[c],
        );
        res
          .type("text/xml")
          .send(
            '<?xml version="1.0" encoding="UTF-8"?><Response>' +
              (escaped ? "<Message>" + escaped + "</Message>" : "") +
              "</Response>",
          );
      });

      // Delivery status callbacks. The message ID is in the signed URL, so
      // a callback can also confirm a send whose response was lost.
      router.post("/status/:mid", shared(6000), form, signed, (req, res) => {
        const now = clock();
        const sid = req.body.MessageSid;
        const status = String(req.body.MessageStatus ?? "").toLowerCase();
        const row = midPattern.test(req.params.mid)
          ? ctx.d.one("SELECT * FROM sms_messages WHERE mid=?", req.params.mid)
          : null;
        if (
          !row ||
          !/^(SM|MM)[0-9a-f]{32}$/i.test(sid ?? "") ||
          (row.sid && row.sid !== sid)
        )
          return res.sendStatus(204);
        // The callback carries no segment count (Twilio documents
        // MessageSid, MessageStatus, ErrorCode and the sender fields only).
        // It only says when the provider's record is worth reading: tick
        // then fetches the message and corrects the bill.
        const final = ["sent", "delivered", "undelivered"].includes(status);
        ctx.d.atomic(() => {
          let current = row;
          if (
            ["sending", "uncertain"].includes(row.state) &&
            (final || ["queued", "accepted", "sending"].includes(status))
          ) {
            accept(ctx.d, row.mid, sid, null, now);
            current = ctx.d.one(
              "SELECT * FROM sms_messages WHERE mid=?",
              row.mid,
            );
          }
          if (final)
            ctx.d.run(
              "UPDATE sms_messages SET count_at=? WHERE mid=? AND charged=1 AND counted=0",
              now,
              row.mid,
            );
          const code = /^\d{1,6}$/.test(req.body.ErrorCode ?? "")
            ? req.body.ErrorCode
            : null;
          if (status === "delivered" && current.state === "sent")
            ctx.d.run(
              "UPDATE sms_messages SET state='delivered',updated=? WHERE mid=?",
              now,
              row.mid,
            );
          else if (status === "undelivered" && current.state === "sent")
            ctx.d.run(
              "UPDATE sms_messages SET state='undelivered',reason=?,updated=? WHERE mid=?",
              code ? "carrier_" + code : "carrier",
              now,
              row.mid,
            );
          else if (
            status === "failed" &&
            ["sent", "sending", "uncertain"].includes(current.state)
          ) {
            // A failed text was never sent, so it is not billed.
            if (current.charged) charge(ctx.d, current, -1);
            ctx.d.run(
              "UPDATE sms_messages SET state='failed',charged=0,sid=coalesce(sid,?),reason=?,updated=? WHERE mid=?",
              sid,
              code ? "carrier_" + code : "carrier",
              now,
              row.mid,
            );
          }
          if (code === "21610") {
            const { phone } = ctx.v.open(row.shop, row.payload);
            ctx.d.run(
              "INSERT OR IGNORE INTO sms_optouts(tag,at) VALUES(?,?)",
              stopTag(ctx.env, phone),
              now,
            );
          }
        });
        res.sendStatus(204);
      });
    },

    webhooks: {
      // Record the order ID and return. The worker reads the order.
      "orders/paid"(ctx, payload) {
        const id = /^gid:\/\/shopify\/Order\/([1-9]\d*)$/.exec(
          payload?.admin_graphql_api_id ?? "",
        )?.[1];
        if (!id) return;
        const s = settingsOf(ctx.d, ctx.shop);
        if (!s?.enabled || !s.confirm) return;
        ctx.d.run(
          "INSERT OR IGNORE INTO sms_orders(shop,order_id,queued) VALUES(?,?,?)",
          ctx.shop,
          id,
          clock(),
        );
        texts.paid(ctx, id);
      },
      // Only with FEATURE_ORDER_MAIL: an order not paid at checkout.
      "orders/create": (ctx, payload) => texts.created(ctx, payload),
    },

    async tick(ctx) {
      const settings = settingsOf(ctx.d, ctx.shop);
      const api = twilio(ctx.env, transport);
      if (!settings || !api.configured) return;
      // Reconciliation runs even when the merchant has switched SMS off.
      await recover(ctx, api, settings);
      await reconcile(ctx, api);
      announce(ctx);
      // Also for a store that switched SMS off: what was sent is billed.
      bills.bill(ctx, settingsOf(ctx.d, ctx.shop), clock());
      if (!settings.enabled) return;
      await confirmations(ctx, api, settings);
      if (settings.restock) await restocks(ctx, api, settings);
      await texts.delayNotices(ctx, api, settings);
    },

    erase: {
      // Every table cascades from stores. This covers a store row that
      // was removed without the cascade.
      shop(ctx) {
        for (const table of [
          "sms_subs",
          "sms_messages",
          "sms_orders",
          "sms_clicks",
          "sms_links",
          "sms_ledger",
          "sms_settings",
          ...texts.tables.map(([table]) => table),
        ])
          ctx.d.run("DELETE FROM " + table + " WHERE shop=?", ctx.shop);
      },
      customer(ctx, payload) {
        const parsed = parsePhone(String(payload?.customer?.phone ?? ""));
        if (!parsed) return;
        const tag = shopTag(ctx.env, ctx.shop, parsed.e164);
        ctx.d.run("DELETE FROM sms_subs WHERE shop=? AND tag=?", ctx.shop, tag);
        ctx.d.run(
          "DELETE FROM sms_messages WHERE shop=? AND tag=?",
          ctx.shop,
          tag,
        );
      },
      order(ctx, orderId) {
        ctx.d.run(
          "DELETE FROM sms_messages WHERE shop=? AND kind='confirm' AND ref=?",
          ctx.shop,
          orderId,
        );
        ctx.d.run(
          "DELETE FROM sms_orders WHERE shop=? AND order_id=?",
          ctx.shop,
          orderId,
        );
        texts.eraseOrder(ctx, orderId);
      },
    },

    // Retention: waiting signups 90 days, texts and order markers 30 days,
    // click counts 400 days, the billing ledger 25 months.
    expire(ctx) {
      const now = clock();
      let more = false;
      for (const [table, column, limit] of [
        ["sms_subs", "created", now - 90 * day],
        ["sms_messages", "updated", now - 30 * day],
        ["sms_orders", "queued", now - 30 * day],
        [
          "sms_clicks",
          "day",
          new Date(now - 400 * day).toISOString().slice(0, 10),
        ],
        ["sms_ledger", "period", period(now - 760 * day)],
        ...texts.tables.map(([table, column, age]) => [
          table,
          column,
          now - age,
        ]),
      ])
        if (
          ctx.d.run(
            `DELETE FROM ${table} WHERE shop=? AND rowid IN (
               SELECT rowid FROM ${table} WHERE shop=? AND ${column}<=? LIMIT 500)`,
            ctx.shop,
            ctx.shop,
            limit,
          ).changes === 500
        )
          more = true;
      // A link whose variant is gone and that no waiting signup needs.
      ctx.d.run(
        `DELETE FROM sms_links WHERE shop=? AND created<=? AND rowid IN (
           SELECT l.rowid FROM sms_links l WHERE l.shop=? AND NOT EXISTS(
             SELECT 1 FROM items i WHERE i.shop=l.shop AND i.id=l.id) LIMIT 500)`,
        ctx.shop,
        now - 30 * day,
        ctx.shop,
      );
      return more;
    },
  };
}

export default createSms();
