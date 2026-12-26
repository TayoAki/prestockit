// SMS marketing consent for Klaviyo (parity row 77, the text part).
//
// The "Restock text alerts" block of the SMS feature collects a phone
// number for one restock text. With `smsMarketing` switched on for a shop,
// the same form shows a second, separate, unticked box: explicit consent to
// marketing texts from the store. This file
//
//   1. records that consent (time, wording version, wording language,
//      source) with the number sealed,
//   2. subscribes the number to SMS marketing at Klaviyo, once, and confirms
//      by reading the profile back,
//   3. mirrors an opt-out in both directions: STOP at the app's own sender
//      unsubscribes the number at Klaviyo, and an unsubscribe at Klaviyo
//      (STOP to the store's Klaviyo number, or the merchant's own action)
//      ends the record here,
//   4. hands a "Back In Stock" event to Klaviyo when the watched variant is
//      sellable again, only for a number Klaviyo reports as subscribed at
//      that moment. A Klaviyo flow sends the text.
//
// Nothing here texts anybody. Klaviyo does, from the merchant's flows and
// sending number.
//
// Write rules:
//   - The consent row is the intent. It is marked 'sending' before the
//     subscribe request and the request is sent once. An answer that was
//     lost, or a 5xx, leaves the row 'uncertain': it is settled by reading
//     the profile, never by subscribing again, because a second request
//     could send a second confirmation text. Only a 429 (a definite
//     refusal) is tried again.
//   - An unsubscribe and an event may be repeated after a lost answer:
//     unsubscribing twice changes nothing, and an event carries unique_id.
//   - A web form never overrides a STOP: the profile is read before every
//     subscribe, and a number Klaviyo reports as unsubscribed is not
//     subscribed again.
import { createHmac } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { confirmAvailability } from "../../alerts.js";
import { account } from "../_marketing/core.js";
import { parsePhone } from "../sms/phone.js";
import {
  sendEvent,
  smsConsentState,
  smsSubscribe,
  smsUnsubscribe,
} from "./api.js";
import { defaults, klaviyoDelivers, metrics } from "./events.js";

const P = "klaviyo";
const minute = 60000;
const hour = 60 * minute;
const day = 24 * hour;
// Tests move the clock.
export const smsClock = { now: () => Date.now() };

// Bump the version whenever the wording changes. The version and language a
// buyer agreed to are stored with the record. "{shop}" is the store's name.
// The block (extensions/preorder/blocks/sms-signup.liquid) must show exactly
// this wording: sms-consent.test.mjs compares them.
export const smsConsentVersion = "klaviyo-sms-marketing-v1";
export const smsConsentText = {
  en: "I also agree to receive recurring automated marketing text messages from {shop} at this number, including back-in-stock news and offers. Consent is not a condition of purchase. Message frequency varies. Message and data rates may apply. Reply STOP to unsubscribe, HELP for help.",
  fr: "J’accepte aussi de recevoir des SMS marketing automatiques et récurrents de {shop} à ce numéro, y compris des annonces de retour en stock et des offres. Ce consentement n’est pas une condition d’achat. La fréquence des messages varie. Des frais de messagerie et de données peuvent s’appliquer. Répondez STOP pour vous désabonner, HELP pour obtenir de l’aide.",
  es: "También acepto recibir mensajes de texto de marketing automáticos y recurrentes de {shop} en este número, incluidos avisos de reposición y ofertas. El consentimiento no es una condición de compra. La frecuencia de los mensajes varía. Pueden aplicarse tarifas de mensajes y datos. Responde STOP para darte de baja o HELP para obtener ayuda.",
};
export const smsSource = "restock_text_block";

// Requests per minute and shop on the storefront routes.
export const smsLimits = { config: 1200, consent: 60 };
// How long Klaviyo's answer about a number is trusted before an event.
const freshFor = 10 * minute;
const recheckEvery = day;
// A subscribe that Klaviyo never shows as subscribed (a confirmation text
// the buyer did not answer, or a request that never arrived) ends here.
const confirmWithin = 2 * day;
const watchLife = 90 * day;
const consentLife = 400 * day;
// A number that opted out is remembered as a keyed digest only.
const tombstoneLife = 730 * day;
const attemptsAllowed = 8;
const perPass = 20;

export function migrateSms(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS klaviyo_sms_consent(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      tag TEXT NOT NULL,stop_tag TEXT NOT NULL,phone TEXT,
      version TEXT NOT NULL,wording TEXT NOT NULL,locale TEXT,
      source TEXT NOT NULL,at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN(
        'new','sending','sent','uncertain','subscribed','leaving','ended')),
      reason TEXT,attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,checked INTEGER NOT NULL DEFAULT 0,
      sent_at INTEGER,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,tag));
    CREATE INDEX IF NOT EXISTS klaviyo_sms_consent_due
      ON klaviyo_sms_consent(shop,state,next_at);
    CREATE TABLE IF NOT EXISTS klaviyo_sms_watch(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      tag TEXT NOT NULL,id TEXT NOT NULL,created INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN('waiting','sending','done')),
      attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,tag,id));
    CREATE INDEX IF NOT EXISTS klaviyo_sms_watch_due
      ON klaviyo_sms_watch(shop,state,next_at);
  `);
}

const keyed = (env, parts) =>
  createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(parts))
    .digest("hex");
export const smsTag = (env, shop, e164) =>
  keyed(env, ["klaviyo-sms-v1", shop, e164]).slice(0, 40);
// The SMS feature's digest of a number that replied STOP to the app's own
// sender (stopTag in features/sms/index.js). Kept identical on purpose:
// sms-consent.test.mjs drives the SMS feature's inbound route against it.
export const smsStopTag = (env, e164) =>
  keyed(env, ["sms-optout-v1", e164]).slice(0, 40);

const settingsOf = (d, shop) => {
  const row = d.one(
    "SELECT settings,status FROM klaviyo_account WHERE shop=?",
    shop,
  );
  if (!row) return null;
  let settings = {};
  try {
    settings = JSON.parse(row.settings);
  } catch {
    // Defaults.
  }
  return { ...defaults, ...settings, status: row.status };
};
const collecting = (d, shop) => {
  const settings = settingsOf(d, shop);
  return Boolean(settings?.smsMarketing && settings.status === "connected");
};
// The SMS feature's table exists only once that feature has migrated.
const optoutsKnown = (d) =>
  Boolean(
    d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sms_optouts'",
    ),
  );
const stoppedHere = (d, stopTag) =>
  optoutsKnown(d) &&
  Boolean(d.one("SELECT 1 FROM sms_optouts WHERE tag=?", stopTag));
// Outside production only the configured test number is recorded, the rule
// the SMS feature applies to its own signups.
const allowedNumber = (env, e164) =>
  env.NODE_ENV === "production" ||
  (parsePhone(env.SMS_QA_PHONE ?? "")?.e164 ?? null) === e164;

const consentInput = z.strictObject({
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  phone: z.string().min(1).max(32),
  // The exact wording the buyer ticked. An unticked box sends nothing, and
  // a page that shows other wording cannot create a record.
  consent: z.literal(smsConsentVersion),
  // The language the wording was shown in.
  wording: z.enum(["en", "fr", "es"]),
  locale: z.string().max(35).optional(),
});

// Record one buyer's consent. Returns "recorded", "kept" (a record already
// exists and stands), or "refused" (the number opted out, or was asked too
// recently). The storefront answer is the same for all three.
export function recordSmsConsent({ d, v, env }, shop, input, e164, now) {
  const tag = smsTag(env, shop, e164);
  const stopTag = smsStopTag(env, e164);
  if (stoppedHere(d, stopTag)) return "refused";
  const existing = d.one(
    "SELECT state,reason,updated FROM klaviyo_sms_consent WHERE shop=? AND tag=?",
    shop,
    tag,
  );
  let outcome = "kept";
  if (existing?.state === "ended") {
    // An opt-out is not undone from a web form: anybody can type a number.
    // The buyer can text the store's Klaviyo number to join again. A record
    // that ended for another reason may start over once a day at most, so
    // nobody can make Klaviyo text a confirmation again and again.
    if (
      ["stop", "klaviyo"].includes(existing.reason) ||
      existing.updated > now - day
    )
      return "refused";
  }
  if (!existing || existing.state === "ended") {
    d.run(
      `INSERT INTO klaviyo_sms_consent(shop,tag,stop_tag,phone,version,wording,locale,source,at,state,updated)
       VALUES(?,?,?,?,?,?,?,?,?,'new',?)
       ON CONFLICT(shop,tag) DO UPDATE SET phone=excluded.phone,version=excluded.version,
         wording=excluded.wording,locale=excluded.locale,source=excluded.source,at=excluded.at,
         state='new',reason=NULL,attempts=0,next_at=0,checked=0,sent_at=NULL,updated=excluded.updated
       WHERE klaviyo_sms_consent.state='ended'`,
      shop,
      tag,
      stopTag,
      v.seal(shop, e164),
      smsConsentVersion,
      input.wording,
      typeof input.locale === "string" ? input.locale.slice(0, 35) : null,
      smsSource,
      now,
      now,
    );
    outcome = "recorded";
  }
  // The variant the buyer asked about, while it is sold out.
  if (
    d.one(
      "SELECT 1 FROM items WHERE shop=? AND id=? AND url IS NOT NULL AND stock<=0",
      shop,
      input.id,
    ) &&
    d.one(
      "SELECT count(*) n FROM klaviyo_sms_watch WHERE shop=? AND tag=?",
      shop,
      tag,
    ).n < 50
  )
    // A request that was already answered starts over as a new one.
    d.run(
      `INSERT INTO klaviyo_sms_watch(shop,tag,id,created,updated) VALUES(?,?,?,?,?)
       ON CONFLICT(shop,tag,id) DO UPDATE SET state='waiting',attempts=0,next_at=0,
         created=excluded.created,updated=excluded.updated
       WHERE klaviyo_sms_watch.state='done'`,
      shop,
      tag,
      input.id,
      now,
      now,
    );
  return outcome;
}

// Storefront routes, behind the app proxy checks (features/README.md).
export function smsProxy(router, ctx) {
  const perShop = (max) =>
    rateLimit({
      windowMs: minute,
      limit: max,
      keyGenerator: (req) => req.query.shop,
    });
  // Whether the form shows the marketing box. The same for every buyer of
  // the shop, so it may be cached briefly. /sms/consent checks again.
  router.get("/sms/config", perShop(smsLimits.config), (req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json({
      enabled: collecting(ctx.d, req.query.shop),
      consent: smsConsentVersion,
    });
  });
  router.post("/sms/consent", perShop(smsLimits.consent), (req, res) => {
    const shop = req.query.shop;
    res.set("Cache-Control", "no-store");
    const input = consentInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "invalid" });
    if (!collecting(ctx.d, shop))
      return res.status(503).json({ error: "unavailable" });
    const parsed = parsePhone(input.data.phone);
    if (!parsed) return res.status(400).json({ error: "invalid_phone" });
    if (
      !ctx.d.one(
        "SELECT 1 FROM items WHERE shop=? AND id=?",
        shop,
        input.data.id,
      )
    )
      return res.status(409).json({ error: "not_waiting" });
    if (!allowedNumber(ctx.env, parsed.e164))
      return res.status(403).json({ error: "test_only" });
    const now = smsClock.now();
    if (
      ctx.d.one(
        "SELECT 1 FROM klaviyo_sms_consent WHERE shop=? AND at>? LIMIT 1 OFFSET 499",
        shop,
        now - hour,
      )
    )
      return res.status(429).json({ error: "busy" });
    // From here the answer is the same whether the number is new, already
    // recorded or opted out: the form reveals nothing about a number.
    recordSmsConsent(ctx, shop, input.data, parsed.e164, now);
    res.status(202).json({ accepted: true });
  });
}

// ---- Worker ----

const backoff = (attempts, after = 0) =>
  Math.max(after, Math.min(6 * hour, minute * 2 ** attempts));

function noteError(d, shop, code, status = "connected") {
  d.run(
    "UPDATE klaviyo_account SET status=?,error=?,error_at=? WHERE shop=?",
    status,
    code,
    smsClock.now(),
    shop,
  );
}

// End a record: the number is erased, the digest and the reason stay, and
// nothing more is sent for it.
function end(d, shop, tag, reason) {
  const now = smsClock.now();
  d.run(
    `UPDATE klaviyo_sms_consent SET state='ended',reason=?,phone=NULL,next_at=0,updated=?
     WHERE shop=? AND tag=?`,
    reason,
    now,
    shop,
    tag,
  );
  d.run("DELETE FROM klaviyo_sms_watch WHERE shop=? AND tag=?", shop, tag);
}

// STOP at the app's own sender (the SMS feature records a digest of the
// number). A record Klaviyo never heard of simply ends. Otherwise the
// unsubscribe is queued for Klaviyo.
export function mirrorStops(d, shop) {
  if (!optoutsKnown(d)) return 0;
  const now = smsClock.now();
  const rows = d.all(
    `SELECT tag,state FROM klaviyo_sms_consent c
     WHERE shop=? AND state NOT IN('leaving','ended')
       AND EXISTS(SELECT 1 FROM sms_optouts o WHERE o.tag=c.stop_tag)
     LIMIT 500`,
    shop,
  );
  for (const row of rows) {
    if (row.state === "new") {
      end(d, shop, row.tag, "stop");
      continue;
    }
    d.run(
      `UPDATE klaviyo_sms_consent SET state='leaving',reason='stop',attempts=0,next_at=0,updated=?
       WHERE shop=? AND tag=?`,
      now,
      shop,
      row.tag,
    );
    d.run(
      "DELETE FROM klaviyo_sms_watch WHERE shop=? AND tag=?",
      shop,
      row.tag,
    );
  }
  return rows.length;
}

// One pass. Returns early when Klaviyo rejects the key, throttles or cannot
// be reached: the rest waits for the next pass.
export async function smsTick(ctx) {
  const { d, v, env, shop } = ctx;
  const now = () => smsClock.now();
  if (
    !d.one("SELECT 1 FROM klaviyo_sms_consent WHERE shop=? LIMIT 1", shop) &&
    !d.one("SELECT 1 FROM klaviyo_sms_watch WHERE shop=? LIMIT 1", shop)
  )
    return;
  // A process that died mid-request. The subscribe may have arrived.
  d.run(
    `UPDATE klaviyo_sms_consent SET state='uncertain',sent_at=coalesce(sent_at,updated),next_at=?,updated=?
     WHERE shop=? AND state='sending' AND updated<=?`,
    now() + minute,
    now(),
    shop,
    now() - 2 * minute,
  );
  d.run(
    "UPDATE klaviyo_sms_watch SET state='waiting',updated=? WHERE shop=? AND state='sending' AND updated<=?",
    now(),
    shop,
    now() - 2 * minute,
  );
  mirrorStops(d, shop);

  const acct = account(d, v, P, shop);
  if (!acct || acct.status === "error") return;
  const settings = { ...defaults, ...acct.settings };
  const c = acct.credentials;
  let audited = false;
  const open = (sealed) => {
    if (!audited) v.audit(shop, "klaviyo_sms");
    audited = true;
    return v.open(shop, sealed);
  };
  // A failed request that stops the pass. Returns true when it did.
  // A key without profiles:read is refused on the read only (403): that
  // must not pause the email sync, so it is shown as its own error.
  const scopeOnly = (result) => result.kind === "auth" && result.status === 403;
  const stops = (result, { read = false } = {}) => {
    if (result.kind === "auth") {
      if (read && scopeOnly(result)) noteError(d, shop, "sms_scope");
      else noteError(d, shop, "auth", "error");
      return true;
    }
    if (result.kind === "retry" || result.kind === "uncertain") {
      noteError(d, shop, result.code);
      return true;
    }
    return false;
  };
  const defer = (table, key, attempts, after) =>
    d.run(
      `UPDATE ${table} SET attempts=?,next_at=?,updated=? WHERE shop=? AND tag=?` +
        (key.id ? " AND id=?" : ""),
      attempts,
      now() + backoff(attempts, after),
      now(),
      shop,
      key.tag,
      ...(key.id ? [key.id] : []),
    );
  const due = (states) =>
    d.all(
      `SELECT tag,phone,state,attempts,sent_at,at FROM klaviyo_sms_consent
       WHERE shop=? AND state IN (${states.map(() => "?").join(",")}) AND next_at<=?
       ORDER BY updated LIMIT ?`,
      shop,
      ...states,
      now(),
      perPass,
    );

  // 1. Opt-outs go first.
  for (const row of due(["leaving"])) {
    const result = await smsUnsubscribe(c, env, { phone: open(row.phone) });
    if (result.kind === "ok") {
      end(d, shop, row.tag, "stop");
      continue;
    }
    const attempts = row.attempts + 1;
    if (result.kind === "failed" || attempts >= attemptsAllowed) {
      // Klaviyo will not take it. The record ends here all the same, and
      // the owner sees the error.
      end(d, shop, row.tag, "stop");
      noteError(d, shop, result.code);
      continue;
    }
    if (result.kind !== "auth") defer("klaviyo_sms_consent", row, attempts);
    if (stops(result)) return;
  }

  // 2. New consent: read the profile, then subscribe once.
  for (const row of due(["new"])) {
    const phone = open(row.phone);
    const before = await smsConsentState(c, env, phone);
    if (before.kind !== "ok") {
      if (before.kind !== "auth" || scopeOnly(before))
        defer("klaviyo_sms_consent", row, row.attempts + 1, before.after);
      if (stops(before, { read: true })) return;
      // The read was refused as malformed. Subscribing blind could undo a
      // STOP, so the record ends.
      end(d, shop, row.tag, "refused");
      noteError(d, shop, before.code);
      continue;
    }
    if (before.state === "unsubscribed") {
      end(d, shop, row.tag, "klaviyo");
      continue;
    }
    if (before.state === "subscribed") {
      d.run(
        `UPDATE klaviyo_sms_consent SET state='subscribed',checked=?,attempts=0,updated=?
         WHERE shop=? AND tag=?`,
        now(),
        now(),
        shop,
        row.tag,
      );
      continue;
    }
    // Intent: 'sending' is written before the request leaves.
    if (
      d.run(
        `UPDATE klaviyo_sms_consent SET state='sending',sent_at=?,updated=?
         WHERE shop=? AND tag=? AND state='new'`,
        now(),
        now(),
        shop,
        row.tag,
      ).changes !== 1
    )
      continue;
    let result;
    try {
      result = await smsSubscribe(c, env, { phone, list: acct.list_id });
    } catch {
      result = { kind: "uncertain", code: "internal" };
    }
    const set = (state, extra = {}) =>
      d.run(
        `UPDATE klaviyo_sms_consent SET state=?,attempts=?,next_at=?,updated=?
         WHERE shop=? AND tag=? AND state='sending'`,
        state,
        extra.attempts ?? 0,
        extra.next ?? 0,
        now(),
        shop,
        row.tag,
      );
    if (result.kind === "ok") {
      set("sent", { next: now() + minute });
      continue;
    }
    if (result.kind === "failed") {
      end(d, shop, row.tag, "refused");
      noteError(d, shop, result.code);
      continue;
    }
    if (result.kind === "auth") set("new", { attempts: row.attempts });
    else if (result.kind === "retry" && result.limited) {
      // A 429 is a definite refusal: nothing was accepted.
      const attempts = row.attempts + 1;
      if (attempts >= attemptsAllowed) end(d, shop, row.tag, "refused");
      else
        set("new", {
          attempts,
          next: now() + backoff(attempts, result.after),
        });
    }
    // Anything else may have arrived. It is never sent again.
    else set("uncertain", { next: now() + minute });
    if (stops(result)) return;
  }

  // 3. Confirm by reading back.
  for (const row of due(["sent", "uncertain"])) {
    const read = await smsConsentState(c, env, open(row.phone));
    if (read.kind !== "ok") {
      if (read.kind !== "auth" || scopeOnly(read))
        defer("klaviyo_sms_consent", row, row.attempts + 1, read.after);
      if (stops(read, { read: true })) return;
      noteError(d, shop, read.code);
      continue;
    }
    if (read.state === "subscribed")
      d.run(
        `UPDATE klaviyo_sms_consent SET state='subscribed',checked=?,attempts=0,next_at=0,updated=?
         WHERE shop=? AND tag=?`,
        now(),
        now(),
        shop,
        row.tag,
      );
    else if (read.state === "unsubscribed") end(d, shop, row.tag, "klaviyo");
    else if (now() - (row.sent_at ?? row.at) > confirmWithin)
      end(d, shop, row.tag, "unconfirmed");
    else defer("klaviyo_sms_consent", row, row.attempts + 1);
  }

  // 4. Once a day, ask Klaviyo about every confirmed number, oldest answer
  // first, so an unsubscribe made there (STOP to the store's Klaviyo
  // number, or the merchant's own action) ends the record here.
  for (const row of d.all(
    `SELECT tag,phone,attempts FROM klaviyo_sms_consent
     WHERE shop=? AND state='subscribed' AND checked<=? AND next_at<=?
     ORDER BY checked LIMIT ?`,
    shop,
    now() - recheckEvery,
    now(),
    perPass,
  )) {
    const read = await smsConsentState(c, env, open(row.phone));
    if (read.kind !== "ok") {
      if (read.kind !== "auth" || scopeOnly(read))
        defer("klaviyo_sms_consent", row, row.attempts + 1, read.after);
      if (stops(read, { read: true })) return;
      noteError(d, shop, read.code);
      continue;
    }
    if (read.state === "subscribed")
      d.run(
        `UPDATE klaviyo_sms_consent SET checked=?,attempts=0,next_at=0,updated=?
         WHERE shop=? AND tag=?`,
        now(),
        now(),
        shop,
        row.tag,
      );
    else end(d, shop, row.tag, "klaviyo");
  }

  // 5. Restock events, for numbers Klaviyo reports as subscribed. Under
  // Klaviyo delivery the event is the buyer's restock text, so it is sent
  // whatever the "send events" setting says.
  const delivers = klaviyoDelivers(ctx, shop);
  if (!settings.events && !delivers) return;
  const watches = d.all(
    `SELECT w.tag,w.id,w.created,w.attempts,c.phone,c.checked,
       i.title,i.url,i.product_gid,i.eta
     FROM klaviyo_sms_watch w
     JOIN klaviyo_sms_consent c ON c.shop=w.shop AND c.tag=w.tag AND c.state='subscribed'
     JOIN items i ON i.shop=w.shop AND i.id=w.id
     WHERE w.shop=? AND w.state='waiting' AND w.next_at<=? AND i.stock>0
     ORDER BY w.created LIMIT ?`,
    shop,
    now(),
    perPass,
  );
  if (!watches.length) return;
  // The cached stock only nominates candidates. Shopify decides, with the
  // query and the rule the restock email and text use.
  let live;
  try {
    const { nodes } = await ctx.g(confirmAvailability, {
      ids: [
        ...new Set(watches.map((w) => "gid://shopify/ProductVariant/" + w.id)),
      ],
    });
    live = new Set(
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
  } catch {
    // Shopify did not answer. The events wait for the next pass.
    return;
  }
  const ended = new Set();
  const fresh = new Set();
  for (const w of watches) {
    if (ended.has(w.tag)) continue;
    if (!live.has("gid://shopify/ProductVariant/" + w.id)) {
      d.run(
        "UPDATE klaviyo_sms_watch SET next_at=?,updated=? WHERE shop=? AND tag=? AND id=?",
        now() + 10 * minute,
        now(),
        shop,
        w.tag,
        w.id,
      );
      continue;
    }
    const phone = open(w.phone);
    // Consent is a condition of sending: Klaviyo's own answer, read at
    // most ten minutes ago, decides.
    if (!fresh.has(w.tag) && w.checked <= now() - freshFor) {
      const read = await smsConsentState(c, env, phone);
      if (read.kind !== "ok") {
        if (read.kind !== "auth" || scopeOnly(read))
          defer("klaviyo_sms_watch", w, w.attempts + 1, read.after);
        if (stops(read, { read: true })) return;
        noteError(d, shop, read.code);
        continue;
      }
      if (read.state !== "subscribed") {
        // Unsubscribed at Klaviyo, or the profile is gone.
        end(d, shop, w.tag, "klaviyo");
        ended.add(w.tag);
        continue;
      }
      d.run(
        "UPDATE klaviyo_sms_consent SET checked=?,updated=? WHERE shop=? AND tag=?",
        now(),
        now(),
        shop,
        w.tag,
      );
    }
    fresh.add(w.tag);
    if (
      d.run(
        `UPDATE klaviyo_sms_watch SET state='sending',updated=?
         WHERE shop=? AND tag=? AND id=? AND state='waiting'`,
        now(),
        shop,
        w.tag,
        w.id,
      ).changes !== 1
    )
      continue;
    let result;
    try {
      result = await sendEvent(
        c,
        env,
        {
          metric: metrics.restock,
          // Stable for this request, so a repeat cannot trigger a flow twice.
          uniqueId:
            "sms-restock." +
            keyed(env, [
              "klaviyo-sms-event-v1",
              shop,
              w.tag,
              w.id,
              w.created,
            ]).slice(0, 40),
          phone,
          properties: smsProperties(shop, w, delivers),
        },
        now(),
      );
    } catch {
      result = { kind: "uncertain", code: "internal" };
    }
    const drop = () =>
      d.run(
        "DELETE FROM klaviyo_sms_watch WHERE shop=? AND tag=? AND id=?",
        shop,
        w.tag,
        w.id,
      );
    if (result.kind === "ok") {
      // Kept as the mark that Klaviyo has this restock (klaviyoRestockText).
      d.run(
        `UPDATE klaviyo_sms_watch SET state='done',updated=?
         WHERE shop=? AND tag=? AND id=?`,
        now(),
        shop,
        w.tag,
        w.id,
      );
      continue;
    }
    const attempts = w.attempts + 1;
    if (result.kind === "failed" || attempts >= attemptsAllowed) {
      drop();
      noteError(d, shop, result.code);
      continue;
    }
    d.run(
      `UPDATE klaviyo_sms_watch SET state='waiting',attempts=?,next_at=?,updated=?
       WHERE shop=? AND tag=? AND id=?`,
      result.kind === "auth" ? w.attempts : attempts,
      result.kind === "auth" ? 0 : now() + backoff(attempts, result.after),
      now(),
      shop,
      w.tag,
      w.id,
    );
    if (stops(result)) return;
  }
}

// Asked by the SMS feature immediately before it sends its own restock
// text for this number and variant. Only under Klaviyo delivery
// (KLAVIYO_DELIVERY=1 and the shop's "Klaviyo sends" setting) does the
// answer differ from null:
//   "sent"  Klaviyo accepted the restock event: the app sends no text
//   "wait"  Klaviyo confirmed the number and the event is about to go:
//           ask again on a later pass
//   null    send the app's text. A request Klaviyo has not confirmed, or
//           could not be given after three tries, is withdrawn here, so
//           the buyer cannot get a second text later.
// Safe with the feature off or its tables missing.
export function klaviyoRestockText({ d, env }, shop, e164, id) {
  try {
    if (!klaviyoDelivers({ d, env }, shop)) return null;
    const tag = smsTag(env, shop, e164);
    const row = d.one(
      `SELECT w.state watch,w.attempts,c.state consent FROM klaviyo_sms_watch w
       JOIN klaviyo_sms_consent c ON c.shop=w.shop AND c.tag=w.tag
       WHERE w.shop=? AND w.tag=? AND w.id=?`,
      shop,
      tag,
      String(id),
    );
    if (!row) return null;
    if (row.watch === "done") return "sent";
    // Klaviyo is not asked to wait for ever: after three failed tries the
    // app sends its own text.
    if (row.consent === "subscribed" && row.attempts < 3) return "wait";
    d.run(
      "DELETE FROM klaviyo_sms_watch WHERE shop=? AND tag=? AND id=?",
      shop,
      tag,
      String(id),
    );
    return null;
  } catch {
    return null;
  }
}

// Properties of the SMS "Back In Stock" event. Channel tells a flow that
// this profile asked by text, so one metric serves email and SMS flows.
// SendMessage follows the email hand-off: true when Klaviyo is the sender
// of the buyer's restock message, false for a plain flow trigger.
export function smsProperties(shop, row, delivers = false) {
  let url = null;
  try {
    const link = new URL(row.url);
    if (link.protocol === "https:" && !link.username && !link.password) {
      link.searchParams.set("variant", row.id);
      url = link.href;
    }
  } catch {
    // No storefront address for this variant.
  }
  return {
    ProductName: row.title ?? null,
    VariantID: String(row.id),
    ProductID: /\/(\d+)$/.exec(row.product_gid ?? "")?.[1] ?? null,
    URL: url,
    ShopDomain: shop,
    ExpectedDate: row.eta ?? null,
    Channel: "sms",
    SendMessage: delivers,
  };
}

// ---- Retention and privacy (run with the flag off too) ----

export function expireSms(d, shop, now) {
  let more = false;
  const run = (sql, ...args) => {
    if (d.run(sql, ...args).changes === 500) more = true;
  };
  run(
    `DELETE FROM klaviyo_sms_watch WHERE rowid IN (
       SELECT rowid FROM klaviyo_sms_watch WHERE shop=? AND created<=? LIMIT 500)`,
    shop,
    now - watchLife,
  );
  // Opt-out digests outlive everything else, so a form cannot undo a STOP.
  run(
    `DELETE FROM klaviyo_sms_consent WHERE rowid IN (
       SELECT rowid FROM klaviyo_sms_consent WHERE shop=? AND state='ended' AND updated<=?
         AND (updated<=? OR reason NOT IN('stop','klaviyo')) LIMIT 500)`,
    shop,
    now - 30 * day,
    now - tombstoneLife,
  );
  // Work that never finished.
  run(
    `DELETE FROM klaviyo_sms_consent WHERE rowid IN (
       SELECT rowid FROM klaviyo_sms_consent WHERE shop=?
         AND state NOT IN('subscribed','ended') AND updated<=? LIMIT 500)`,
    shop,
    now - 30 * day,
  );
  // A confirmed record, number included, is kept for 400 days.
  run(
    `DELETE FROM klaviyo_sms_consent WHERE rowid IN (
       SELECT rowid FROM klaviyo_sms_consent WHERE shop=? AND state='subscribed' AND at<=? LIMIT 500)`,
    shop,
    now - consentLife,
  );
  run(
    `DELETE FROM klaviyo_sms_watch WHERE rowid IN (
       SELECT w.rowid FROM klaviyo_sms_watch w WHERE w.shop=? AND NOT EXISTS(
         SELECT 1 FROM klaviyo_sms_consent c WHERE c.shop=w.shop AND c.tag=w.tag AND c.state<>'ended')
       LIMIT 500)`,
    shop,
  );
  return more;
}

export function forgetSmsShop(d, shop) {
  d.run("DELETE FROM klaviyo_sms_watch WHERE shop=?", shop);
  d.run("DELETE FROM klaviyo_sms_consent WHERE shop=?", shop);
}

// customers/redact: everything held for the customer's number.
export function eraseSmsCustomer({ d, env, shop }, payload) {
  const parsed = parsePhone(payload?.customer?.phone ?? "");
  if (!parsed) return;
  const tag = smsTag(env, shop, parsed.e164);
  d.run("DELETE FROM klaviyo_sms_watch WHERE shop=? AND tag=?", shop, tag);
  d.run("DELETE FROM klaviyo_sms_consent WHERE shop=? AND tag=?", shop, tag);
}

// Counts for the owner's card. No number, no digest.
export function smsView(d, shop) {
  const count = { pending: 0, subscribed: 0, ended: 0 };
  for (const { state, n } of d.all(
    "SELECT state,count(*) n FROM klaviyo_sms_consent WHERE shop=? GROUP BY state",
    shop,
  ))
    count[state === "subscribed" || state === "ended" ? state : "pending"] += n;
  return {
    ...count,
    waiting: d.one(
      "SELECT count(*) n FROM klaviyo_sms_watch WHERE shop=? AND state<>'done'",
      shop,
    ).n,
  };
}
