// Shared helpers for feature modules in features/<name>/. See features/README.md.
// Nothing here changes the built-in restock or delay mail paths.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { providerTag, retryWindow, submissionError } from "./mail.js";
import { resolveSender } from "./features/sender/resolve.js";

// A deliberate, typed refusal. The admin action runner answers with
// { error: code } and this status instead of the generic 502.
export class FeatureError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

function tag(env, kind, parts) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  return createHmac("sha256", env.DATA_KEY).update(
    JSON.stringify([kind, ...parts]),
  );
}

// HMAC link tokens in the style of alert-link.js. Bind every value that the
// link authorizes (shop, record, expiry) into parts. The purpose separates
// one feature's links from another's, so a token is never reusable elsewhere.
export function signLink(env, purpose, parts) {
  if (typeof purpose !== "string" || !purpose || !Array.isArray(parts))
    throw Error("Invalid link token input");
  return tag(env, "feature-link-v1", [purpose, ...parts]).digest("base64url");
}
export function verifyLink(env, purpose, parts, signature) {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(signature))
    return false;
  return timingSafeEqual(
    Buffer.from(signLink(env, purpose, parts)),
    Buffer.from(signature),
  );
}

// One row per logical message. It holds no address, subject or body, only a
// keyed digest of the exact payload, so it survives customer erasure safely.
export function migrateKit(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feature_mail(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      feature TEXT NOT NULL,key TEXT NOT NULL,body_tag TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('processing','accepted','retry','failed','uncertain')),
      attempts INTEGER NOT NULL DEFAULT 1,started INTEGER NOT NULL,updated INTEGER NOT NULL,
      provider_tag TEXT,
      PRIMARY KEY(shop,feature,key));
    CREATE INDEX IF NOT EXISTS feature_mail_age ON feature_mail(shop,updated);
  `);
}
export function cleanKit(d, shop, now = Date.now()) {
  return (
    d.run(
      `DELETE FROM feature_mail WHERE shop=? AND rowid IN (
        SELECT rowid FROM feature_mail WHERE shop=? AND updated<=? LIMIT 500)`,
      shop,
      shop,
      now - 30 * 86400000,
    ).changes === 500
  );
}

const input = z.strictObject({
  // Chosen by the feature. It must not contain buyer data: use an internal
  // record ID or a keyed digest. The same key never sends a second message.
  key: z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/),
  to: z.email().max(254),
  subject: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  text: z.string().min(1).max(100000),
  html: z.string().min(1).max(400000).optional(),
  // One address a reply should go to, in place of the sender's own. For mail
  // to the merchant or the operator (a support ticket answers its author).
  // Never for a buyer message: the registry refuses it there. It is part of
  // the recorded payload, so a retry with another address is "changed".
  replyTo: z.email().max(254).optional(),
});

// Send one transactional email through Resend with the same guarantees as
// the built-in paths: intent is recorded before the request, the provider
// idempotency key is stable, an identical payload is required for a retry,
// and outside production only the configured QA inbox can receive mail.
//
// Returns one of:
//   "accepted"     Resend accepted it (now or on an earlier call).
//   "retry"        A definite throttle. Call again later with the same input.
//   "uncertain"    No proof either way. Call again with the same input inside
//                  the provider's idempotency window, never with a new key.
//   "failed"       A permanent refusal or the retry budget is spent.
//   "changed"      The payload differs from the recorded attempt. Not sent.
//   "blocked"      Not production and the recipient is not the QA inbox.
//   "unavailable"  Mail is not configured for this environment.
export async function sendMail(
  d,
  env,
  shop,
  feature,
  message,
  send = fetch,
  now = Date.now(),
) {
  const { key, to, subject, text, html, replyTo } = input.parse(message);
  if (!env.RESEND_API_KEY || !env.MAIL_FROM || env.localInbox)
    return "unavailable";
  if (
    env.NODE_ENV !== "production" &&
    (!z.email().safeParse(env.QA_INBOX).success || to !== env.QA_INBOX)
  )
    return "blocked";
  const prior = d.one(
    "SELECT state,body_tag,attempts,started FROM feature_mail WHERE shop=? AND feature=? AND key=?",
    shop,
    feature,
    key,
  );
  const body = JSON.stringify({
    // A retry resolves the sender as it stood at the first attempt.
    ...resolveSender(d, env, shop, prior?.started ?? now),
    ...(replyTo ? { reply_to: replyTo } : {}),
    to: [to],
    subject,
    text,
    ...(html ? { html } : {}),
  });
  const digest = tag(env, "feature-mail-body-v1", [
    shop,
    feature,
    key,
    body,
  ]).digest("hex");
  const finish = (state, provider = null) => {
    d.run(
      "UPDATE feature_mail SET state=?,updated=?,provider_tag=coalesce(?,provider_tag) WHERE shop=? AND feature=? AND key=?",
      state,
      Date.now(),
      provider,
      shop,
      feature,
      key,
    );
    return state;
  };
  if (prior) {
    if (prior.state === "accepted" || prior.state === "failed")
      return prior.state;
    if (prior.body_tag !== digest) return "changed";
    // The provider forgets an idempotency key after about a day. Beyond that
    // a repeat could deliver twice, so the outcome stays unknown for good.
    if (now - prior.started >= retryWindow) return finish("uncertain");
    if (prior.attempts >= 6) return finish("failed");
    d.run(
      "UPDATE feature_mail SET state='processing',attempts=attempts+1,updated=? WHERE shop=? AND feature=? AND key=?",
      now,
      shop,
      feature,
      key,
    );
  } else if (
    d.run(
      `INSERT INTO feature_mail(shop,feature,key,body_tag,state,started,updated)
       SELECT shop,?,?,?,'processing',?,? FROM stores WHERE shop=?`,
      feature,
      key,
      digest,
      now,
      now,
      shop,
    ).changes !== 1
  )
    return "unavailable";
  let result;
  try {
    result = await send("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      body,
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
        "Idempotency-Key":
          "feature-" +
          tag(env, "feature-mail-key-v1", [shop, feature, key]).digest("hex"),
      },
    });
    if (result.ok) {
      const provider = (await result.json()).id;
      if (
        typeof provider !== "string" ||
        !provider.trim() ||
        provider.length > 256
      )
        throw Error("Missing receipt");
      return finish("accepted", providerTag(env, "message", provider));
    }
  } catch {
    return finish("uncertain");
  }
  return finish(submissionError(result.status));
}
