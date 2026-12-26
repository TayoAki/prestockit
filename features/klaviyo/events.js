// Klaviyo events and message handoff.
//
// Other features may import from this file:
//   queueEvent(deps, shop, event)     put one flow-trigger event in the outbox
//   klaviyoSend(deps, shop, message)  hand one buyer message to Klaviyo now
//   klaviyoChannel(deps, shop, kind)  the same, shaped like the Resend fetch
// deps is { d, v, env } (a feature ctx works).
import { createHash } from "node:crypto";
import { z } from "zod";
import { privateAlertLink } from "../../alert-link.js";
import { digest, enqueue, recipientOf } from "../_marketing/core.js";
import { marketingConsent } from "../_marketing/consent.js";
import { sendEvent } from "./api.js";

const P = "klaviyo";
export const metrics = {
  signup: "Restock Signup",
  restock: "Back In Stock",
  placed: "Preorder Placed",
  delayed: "Preorder Delayed",
  cancelled: "Preorder Cancelled",
};
export const defaults = { events: true, scope: "consented", delivery: "app" };

// Settings without opening the stored key.
export function settingsFor(d, shop) {
  const row = d.one(
    "SELECT settings,status FROM klaviyo_account WHERE shop=?",
    shop,
  );
  if (!row) return null;
  try {
    return { ...defaults, ...JSON.parse(row.settings), status: row.status };
  } catch {
    return { ...defaults, status: row.status };
  }
}

const eventInput = z.strictObject({
  metric: z.enum(Object.values(metrics)),
  // An internal identifier (alert code, order ID). Never an address.
  uniqueId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),
  email: z.email().max(254),
  phone: z
    .string()
    .regex(/^\+[1-9]\d{7,14}$/)
    .optional(),
  time: z.number().int().positive().optional(),
  value: z.number().finite().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  properties: z.record(z.string(), z.json()).default({}),
  orderId: z.string().regex(/^\d+$/).optional(),
  alertCode: z.string().max(80).optional(),
  // A held event waits in the outbox until tick releases it.
  held: z.boolean().optional(),
});

// Queue one event for the shop's Klaviyo account. Returns:
//   "queued"      a new outbox row
//   "duplicate"   this metric and uniqueId is already recorded
//   "off"         Klaviyo is not connected, or events are switched off
//   "no_consent"  the shop sends events for consenting buyers only, and this
//                 buyer has no marketing consent record
export function queueEvent({ d, v, env }, shop, event) {
  const e = eventInput.parse(event);
  const settings = settingsFor(d, shop);
  if (!settings?.events) return "off";
  const recipient = recipientOf(env, shop, e.email);
  if (settings.scope !== "all" && !marketingConsent(d, shop, recipient))
    return "no_consent";
  return enqueue(d, v, P, shop, {
    kind: "event",
    dedupe: digest(["event", e.metric, e.uniqueId]),
    recipient,
    orderId: e.orderId,
    alertCode: e.alertCode,
    held: e.held,
    at: e.time,
    payload: {
      metric: e.metric,
      uniqueId: e.uniqueId,
      email: e.email,
      phone: e.phone,
      value: e.value,
      currency: e.currency,
      properties: e.properties,
    },
  })
    ? "queued"
    : "duplicate";
}

// Product properties shared by the two restock metrics, so one flow
// template works for both.
export function productProperties(env, shop, row) {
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
    // The buyer's one-click "remove my details" page for this request.
    RemoveURL: privateAlertLink(env, shop, row.code),
  };
}

// Called for every open restock signup the scanner visits. Queues "Restock
// Signup" now and parks "Back In Stock" for the same request. The address is
// erased from the alert when it is sent, so the event must be staged first.
export function signupEvents(ctx, acct, row) {
  const { d, v, env, shop } = ctx;
  const settings = { ...defaults, ...acct.settings };
  if (!settings.events) return false;
  if (settings.scope !== "all" && !marketingConsent(d, shop, row.recipient))
    return false;
  const key = (metric) => digest(["event", metric, row.code]);
  const known = d.all(
    "SELECT dedupe FROM klaviyo_outbox WHERE shop=? AND dedupe IN (?,?)",
    shop,
    key(metrics.signup),
    key(metrics.restock),
  );
  if (known.length === 2) return false;
  const email = v.open(shop, row.email);
  const properties = productProperties(env, shop, row);
  for (const [metric, extra] of [
    [metrics.signup, { time: row.created }],
    [metrics.restock, { held: true }],
  ])
    queueEvent(ctx, shop, {
      metric,
      uniqueId: row.code,
      email,
      alertCode: row.code,
      properties: { ...properties, SendMessage: false },
      ...extra,
    });
  return true;
}

// Release "Back In Stock" for every request whose alert has gone out, and
// drop the ones whose request is gone (withdrawn, expired or failed).
export function releaseRestock(d, shop) {
  const now = Date.now();
  d.run(
    `UPDATE klaviyo_outbox SET state='pending',updated=?,
       at=(SELECT a.sent FROM alerts a WHERE a.shop=klaviyo_outbox.shop AND a.code=alert_code)
     WHERE shop=? AND state='held' AND alert_code IN (
       SELECT code FROM alerts WHERE shop=? AND sent IS NOT NULL)`,
    now,
    shop,
    shop,
  );
  d.run(
    `DELETE FROM klaviyo_outbox WHERE shop=? AND state='held' AND NOT EXISTS(
       SELECT 1 FROM alerts a WHERE a.shop=klaviyo_outbox.shop AND a.code=alert_code
         AND (a.sent IS NOT NULL OR a.attempt<7))`,
    shop,
  );
}

// ---- Delivery mode: Klaviyo sends the buyer message, not our mailer ----

// True when this shop's buyer messages are handed to Klaviyo. Both the
// feature flag and KLAVIYO_DELIVERY=1 are required, because the built-in
// mailer has to be wired to klaviyoChannel() for the mode to be real.
export function klaviyoDelivers({ d, env }, shop) {
  if (env.FEATURE_KLAVIYO !== "1" || env.KLAVIYO_DELIVERY !== "1") return false;
  const settings = settingsFor(d, shop);
  return settings?.delivery === "klaviyo" && settings.status === "connected";
}

const messageInput = z.strictObject({
  kind: z.enum(["restock", "placed", "delayed", "cancelled"]),
  channel: z.enum(["email", "sms"]),
  to: z.string().min(3).max(254),
  // Stable per logical message, the same value on every retry.
  uniqueId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),
  subject: z.string().max(200).optional(),
  text: z.string().min(1).max(90000),
  html: z.string().max(90000).optional(),
  properties: z.record(z.string(), z.json()).default({}),
});

// Hand one transactional message to Klaviyo as an event with
// SendMessage: true. A Klaviyo flow triggered by the metric and filtered on
// SendMessage sends it, by email or SMS. Nothing is stored here: the caller
// keeps its own intent record and retries with the same uniqueId, and
// Klaviyo keeps only the first copy.
//
// Resolves to the vocabulary of ctx.mail.send: "accepted", "retry",
// "uncertain", "failed" or "unavailable".
export async function klaviyoSend(deps, shop, message) {
  const m = messageInput.parse(message);
  const { d, v, env } = deps;
  if (!klaviyoDelivers(deps, shop)) return "unavailable";
  const sms = m.channel === "sms";
  if (
    sms ? !/^\+[1-9]\d{7,14}$/.test(m.to) : !z.email().safeParse(m.to).success
  )
    return "failed";
  const row = d.one("SELECT secret FROM klaviyo_account WHERE shop=?", shop);
  v.audit(shop, "klaviyo_delivery");
  const result = await sendEvent(
    v.open(shop, row.secret),
    env,
    {
      metric: metrics[m.kind],
      uniqueId: m.uniqueId,
      ...(sms ? { phone: m.to } : { email: m.to }),
      properties: {
        ...m.properties,
        ShopDomain: shop,
        SendMessage: true,
        Channel: m.channel,
        Subject: m.subject ?? null,
        Text: m.text,
        Html: m.html ?? null,
      },
    },
    Date.now(),
  );
  if (result.kind === "ok") return "accepted";
  const stamp = (status) =>
    d.run(
      "UPDATE klaviyo_account SET status=?,error=?,error_at=? WHERE shop=?",
      status,
      result.code,
      Date.now(),
      shop,
    );
  if (result.kind === "auth") {
    // The key was revoked. The owner sees it, and the caller retries later.
    stamp("error");
    return "retry";
  }
  stamp("connected");
  return result.kind === "failed" ? "failed" : result.kind;
}

// The same handoff behind the interface the built-in mailer already uses:
// a function called like fetch("https://api.resend.com/emails", init) that
// answers like Resend. Returns null when this shop does not deliver through
// Klaviyo, so the caller falls back to its normal transport:
//
//   const send = klaviyoChannel({ d, v, env }, shop, "restock") ?? deliver;
//
// The mailer's own guarantees are untouched: it has already recorded intent,
// its Idempotency-Key becomes the Klaviyo unique_id, a 429 is a definite
// refusal, and a lost answer throws so the mailer records it as uncertain.
export function klaviyoChannel(deps, shop, kind) {
  if (!klaviyoDelivers(deps, shop)) return null;
  const { d, env } = deps;
  return async (url, init) => {
    const answer = (status, body = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    let mail, key;
    try {
      mail = JSON.parse(init.body);
      key = new Headers(init.headers).get("Idempotency-Key");
    } catch {
      return answer(422);
    }
    const to = Array.isArray(mail?.to) ? mail.to[0] : mail?.to;
    if (!key || typeof to !== "string" || typeof mail.text !== "string")
      return answer(422);
    const uniqueId = /^[A-Za-z0-9_.:-]{1,160}$/.test(key)
      ? key
      : createHash("sha256").update(key).digest("hex");
    let properties = {};
    if (kind === "restock") {
      const row = d.one(
        `SELECT a.id,a.code,i.title,i.url,i.product_gid,i.eta FROM alerts a
         JOIN items i USING(shop,id) WHERE a.shop=? AND a.code=?`,
        shop,
        key,
      );
      if (row) properties = productProperties(env, shop, row);
    }
    let state;
    try {
      state = await klaviyoSend(deps, shop, {
        kind,
        channel: "email",
        to,
        uniqueId,
        subject: typeof mail.subject === "string" ? mail.subject : undefined,
        text: mail.text,
        html: typeof mail.html === "string" ? mail.html : undefined,
        properties,
      });
    } catch {
      return answer(422);
    }
    if (state === "accepted") {
      // The parked flow-trigger copy would be a duplicate of this event.
      if (kind === "restock")
        d.run(
          "DELETE FROM klaviyo_outbox WHERE shop=? AND state='held' AND alert_code=?",
          shop,
          key,
        );
      return answer(200, {
        id: "klaviyo-" + digest([shop, uniqueId]).slice(0, 32),
      });
    }
    if (state === "uncertain") throw Error("Klaviyo did not answer");
    // "unavailable" means the owner disconnected mid-pass. Nothing was
    // sent, so answer with the definite refusal and let the mailer retry.
    return answer(state === "failed" ? 422 : 429);
  };
}
