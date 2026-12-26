import { merchantSender, resolveSender } from "./features/sender/resolve.js";
import { applyHtmlTemplate } from "./features/html-templates/render.js";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import express from "express";
import { z } from "zod";
import {
  activeFor,
  enabled as wideLanguages,
  legacyLocales,
  locales,
  resolveLocale,
  t,
  tText,
} from "./features/i18n/t.js";
import { pick, shopLanguage } from "./features/i18n/buyer.js";

const day = 86400000,
  lifetime = 90 * day;
export const retryWindow = 23 * 3600000;
const hash = (s) => createHash("sha256").update(s).digest("hex");
const testShop = "themelizard.myshopify.com";

// The language list comes from features/i18n. The database accepts all of
// them. Which ones a merchant may use is decided per request (languageFor).
const localeCheck =
  "CHECK(locale IN (" + locales.map((l) => "'" + l + "'").join(",") + "))";
const designColumns = `(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('restock','delay')),
      locale TEXT NOT NULL ${localeCheck},revision INTEGER NOT NULL,
      draft TEXT,live TEXT,is_default INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,kind,locale))`;
const fallbackIndex =
  "CREATE UNIQUE INDEX IF NOT EXISTS mail_fallback ON mail_designs(shop,kind) WHERE is_default=1";

// SQLite cannot alter a CHECK. A table created with an older language list
// is copied into one with the current list, in one transaction. It runs
// only when the stored definition differs, so a normal start does nothing.
function widenDesignLocales(db) {
  const stored = db
    .prepare(
      "select sql from sqlite_master where type='table' and name='mail_designs'",
    )
    .get()?.sql;
  if (!stored || stored.includes(localeCheck)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      DROP TABLE IF EXISTS mail_designs_wide;
      CREATE TABLE mail_designs_wide${designColumns};
      INSERT INTO mail_designs_wide(shop,kind,locale,revision,draft,live,is_default)
        SELECT shop,kind,locale,revision,draft,live,is_default FROM mail_designs;
      DROP TABLE mail_designs;
      ALTER TABLE mail_designs_wide RENAME TO mail_designs;
      ${fallbackIndex};
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function migrateMail(db) {
  widenDesignLocales(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_designs${designColumns};
    ${fallbackIndex};
    CREATE TABLE IF NOT EXISTS mail_translations(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('restock','delay')),
      locale TEXT NOT NULL,source TEXT NOT NULL,
      subject TEXT NOT NULL,body TEXT NOT NULL,fetched INTEGER NOT NULL,
      PRIMARY KEY(shop,kind,locale));
    CREATE TABLE IF NOT EXISTS mail_languages(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL REFERENCES alerts(code) ON DELETE CASCADE ON UPDATE CASCADE,
      locale TEXT NOT NULL, PRIMARY KEY(shop,code));
    CREATE TRIGGER IF NOT EXISTS rotate_alert_language BEFORE UPDATE OF code ON alerts
       WHEN old.code IS NOT new.code BEGIN
       DELETE FROM mail_languages WHERE shop=old.shop AND code=old.code;
    END;
    CREATE TABLE IF NOT EXISTS alert_preferences (
      shop TEXT NOT NULL,id TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
      revision INTEGER NOT NULL, minimum INTEGER NOT NULL DEFAULT 1 CHECK(minimum BETWEEN 1 AND 1000000),
      PRIMARY KEY(shop,id), FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS alert_pacing(
      shop TEXT NOT NULL, id TEXT NOT NULL,
      email_enabled INTEGER NOT NULL DEFAULT 1 CHECK(email_enabled IN(0,1)),
      gap_minutes INTEGER NOT NULL DEFAULT 0 CHECK(gap_minutes IN (0,1,5,15,30,60)),
      last_claim INTEGER, PRIMARY KEY(shop,id),
      FOREIGN KEY(shop,id) REFERENCES alert_preferences(shop,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS signup_notices(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE REFERENCES alerts(code) ON DELETE CASCADE ON UPDATE CASCADE,
      cursor TEXT NOT NULL UNIQUE);
    CREATE INDEX IF NOT EXISTS signup_queue ON signup_notices(shop,seq DESC);
    CREATE TRIGGER IF NOT EXISTS close_signup_notice AFTER UPDATE OF sent,attempt ON alerts
    WHEN new.sent IS NOT NULL OR new.attempt>=7 BEGIN
      DELETE FROM signup_notices WHERE shop=new.shop AND code=new.code;
    END;
    CREATE TABLE IF NOT EXISTS alert_receipts(
      receipt TEXT PRIMARY KEY,code TEXT NOT NULL UNIQUE REFERENCES alerts(code) ON DELETE CASCADE ON UPDATE CASCADE);
    CREATE TABLE IF NOT EXISTS mail_jobs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      job TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('restock','delay','test')),
      alert_code TEXT REFERENCES alerts(code) ON DELETE CASCADE,
      delay_key TEXT,provider_tag TEXT UNIQUE,state TEXT NOT NULL,started INTEGER NOT NULL,updated INTEGER NOT NULL,
      retryable INTEGER NOT NULL DEFAULT 0, attempts INTEGER,
      PRIMARY KEY(shop,job), UNIQUE(alert_code), UNIQUE(shop,delay_key),
      FOREIGN KEY(shop,delay_key) REFERENCES delays(shop,key) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS pending_inventory_mail ON inventory_events(shop) WHERE processed IS NULL;
    CREATE INDEX IF NOT EXISTS alert_matching ON alerts(shop,recipient,sent);
    CREATE INDEX IF NOT EXISTS recent_mail ON mail_jobs(shop,updated DESC,job);
    CREATE INDEX IF NOT EXISTS pending_mail ON mail_jobs(shop,started)
      WHERE provider_tag IS NULL AND kind='restock' AND state IN ('queued','retry','processing','uncertain');
    CREATE INDEX IF NOT EXISTS pending_notices ON delays(shop,created) WHERE state='pending';
    CREATE TABLE IF NOT EXISTS mail_events(
      shop TEXT NOT NULL,job TEXT NOT NULL,event_tag TEXT NOT NULL UNIQUE,
      outcome TEXT NOT NULL,observed INTEGER NOT NULL,
      FOREIGN KEY(shop,job) REFERENCES mail_jobs(shop,job) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS mail_job_events ON mail_events(shop,job,observed);
    CREATE TABLE IF NOT EXISTS delay_context(
      shop TEXT NOT NULL,key TEXT NOT NULL,group_tag TEXT NOT NULL,revision_ms INTEGER NOT NULL,
      order_tag TEXT,order_ref TEXT,prior TEXT,original TEXT,reason TEXT,body_tag TEXT,
      PRIMARY KEY(shop,key),FOREIGN KEY(shop,key) REFERENCES delays(shop,key) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS delay_group ON delay_context(shop,group_tag);
    CREATE INDEX IF NOT EXISTS delay_order ON delay_context(shop,order_tag);
    CREATE TABLE IF NOT EXISTS delay_erasures(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_tag TEXT NOT NULL, until_ms INTEGER NOT NULL,
      PRIMARY KEY(shop,order_tag));
    CREATE TABLE IF NOT EXISTS waitlist_withdrawals(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      day INTEGER NOT NULL,total INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(shop,day));
    CREATE TRIGGER IF NOT EXISTS rotate_alert_generation BEFORE UPDATE OF code ON alerts
    WHEN old.code IS NOT new.code BEGIN
      DELETE FROM alert_receipts WHERE code=old.code;
      DELETE FROM mail_jobs WHERE shop=old.shop AND alert_code=old.code;
    END;
  `);
  // Only a synced, tracked, sold-out observation starts the next allowance.
  // Unpublishing, a missing quantity, retries and restarts cannot refill it.
  // A ticket is a per-variant cycle number, never a buyer or delivery ID.
  if (
    !db
      .prepare("pragma table_info(alerts)")
      .all()
      .some((c) => c.name === "stock_ticket")
  )
    db.exec("ALTER TABLE alerts ADD COLUMN stock_ticket INTEGER");
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_stock_limits(
      shop TEXT NOT NULL,id TEXT NOT NULL,
      limited INTEGER NOT NULL CHECK(limited IN(0,1)),
      used INTEGER NOT NULL DEFAULT 0 CHECK(used>=0),
      last_full_check INTEGER NOT NULL DEFAULT 0,
      cycle INTEGER NOT NULL DEFAULT 1 CHECK(cycle>0),
      PRIMARY KEY(shop,id),FOREIGN KEY(shop,id) REFERENCES alert_preferences(shop,id) ON DELETE CASCADE);
    CREATE TRIGGER IF NOT EXISTS advance_alert_stock_cycle AFTER UPDATE OF stock ON items
    WHEN new.url IS NOT NULL AND typeof(new.stock)='integer' AND new.stock<=0 BEGIN
      UPDATE alert_stock_limits SET used=0,last_full_check=0,cycle=cycle+1
      WHERE shop=new.shop AND id=new.id AND used>0;
    END;
    CREATE TRIGGER IF NOT EXISTS clear_stock_tickets AFTER DELETE ON alert_stock_limits BEGIN
      UPDATE alerts SET stock_ticket=null WHERE shop=old.shop AND id=old.id AND stock_ticket IS NOT NULL;
    END;
  `);
  // Old alerts use seven as a permanent-failure sentinel. It is not always
  // the real attempt count, so leave unrecoverable legacy counts unknown.
  if (
    !db
      .prepare("pragma table_info(mail_jobs)")
      .all()
      .some((c) => c.name === "attempts")
  )
    db.exec("ALTER TABLE mail_jobs ADD COLUMN attempts INTEGER");
}
// A reschedule notification carries a fulfillment ID, not the owning order.
// Suppress unresolved, pre-existing jobs until Shopify returns the order ID.
// Only a purpose-bound lookup digest is retained during this short window.
export function delayOrderTag(key, shop, gid) {
  return providerTag({ DATA_KEY: key }, "order", [shop, gid]);
}
export function trimErasures(d, shop, now = Date.now()) {
  d.run(
    `DELETE FROM delay_erasures WHERE shop=? AND (until_ms<=? OR NOT EXISTS(
      SELECT 1 FROM delays d LEFT JOIN delay_context c USING(shop,key)
      WHERE d.shop=delay_erasures.shop AND d.state='pending' AND c.order_tag IS NULL
      AND d.created+?<=delay_erasures.until_ms))`,
    shop,
    now,
    retryWindow,
  );
}
// Legacy workers could commit a terminal job before clearing the queue.
// Resume only work that never left Shopify or was explicitly retryable.
export function closedDelay(prior) {
  if (prior?.provider_tag) return "accepted";
  if (prior?.state === "processing") return prior.body_tag ? "uncertain" : null;
  return prior?.state && !["queued", "retry"].includes(prior.state)
    ? prior.state
    : null;
}
export function cleanMail(d, shop, now = Date.now()) {
  // Inventory, store access or a paused variant can prevent workers from ever
  // revisiting a retry. Discard sealed messages at the first sweep after the
  // retry deadline even when no network requests or sends are permitted.
  let more = false;
  d.atomic(() => {
    const alerts = d.all(
      `SELECT j.job,j.started,j.state,a.code,a.failed_at FROM mail_jobs j
       JOIN alerts a ON j.shop=a.shop AND j.alert_code=a.code
       WHERE j.shop=? AND j.kind='restock' AND j.provider_tag IS NULL
         AND j.state IN ('queued','retry','processing','uncertain') AND j.started<=?
         AND a.sent IS NULL AND (a.attempt<7 OR a.email<>'' OR a.delivery IS NOT NULL)
         AND (a.attempt>=7 OR a.created>?)
       ORDER BY j.started LIMIT 500`,
      shop,
      now - retryWindow,
      now - lifetime,
    );
    for (const row of alerts) {
      const deadline = row.started + retryWindow;
      d.run(
        "UPDATE alerts SET email='',delivery=NULL,attempt=7 WHERE shop=? AND code=?",
        shop,
        row.code,
      );
      // The legacy failure trigger stamps the sweep time. Preserve the actual
      // cutoff so a worker outage cannot postpone the 30-day deletion.
      d.run(
        "UPDATE alerts SET failed_at=? WHERE shop=? AND code=?",
        row.failed_at ?? deadline,
        shop,
        row.code,
      );
      d.run(
        "UPDATE mail_jobs SET state=?,updated=?,retryable=0 WHERE shop=? AND job=?",
        ["retry", "queued"].includes(row.state) ? "failed" : "uncertain",
        deadline,
        shop,
        row.job,
      );
    }
    const delays = d.all(
      `SELECT d.key,d.created,j.job,j.state,j.provider_tag,c.body_tag FROM delays d
       LEFT JOIN mail_jobs j ON d.shop=j.shop AND d.key=j.delay_key
       LEFT JOIN delay_context c ON d.shop=c.shop AND d.key=c.key
       WHERE d.shop=? AND d.state='pending' AND d.created<=?
       ORDER BY d.created LIMIT 500`,
      shop,
      now - retryWindow,
    );
    for (const row of delays) {
      const state = closedDelay(row) ?? "expired";
      d.run(
        "UPDATE delays SET state=?,payload=NULL WHERE shop=? AND key=?",
        state,
        shop,
        row.key,
      );
      if (row.job && !row.provider_tag)
        d.run(
          "UPDATE mail_jobs SET state=?,updated=?,retryable=0 WHERE shop=? AND job=?",
          state,
          row.created + retryWindow,
          shop,
          row.job,
        );
    }
    more = alerts.length === 500 || delays.length === 500;
  });
  trimErasures(d, shop, now);
  d.run(
    "DELETE FROM mail_jobs WHERE shop=? AND kind='test' AND started<=?",
    shop,
    now - 30 * day,
  );
  d.run(
    "DELETE FROM waitlist_withdrawals WHERE shop=? AND day<=?",
    shop,
    Math.floor(now / day) - 30,
  );
  return more;
}
export function waitlistEnabled(d, shop, id) {
  // Preserve existing eligibility for shops upgrading from the original app.
  return (
    d.one(
      "SELECT enabled FROM alert_preferences WHERE shop=? AND id=?",
      shop,
      id,
    )?.enabled !== 0
  );
}
export function makeReceipt(d, code, created, prior) {
  // A duplicate may keep only a capability it already proves it holds. Never
  // expose a different generation, recipient, variant, or store. A new alert
  // always gets fresh entropy, even if a stale code accompanied the request.
  if (
    !created &&
    typeof prior?.previousReceipt === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(prior.previousReceipt) &&
    d.one(
      `SELECT 1 FROM alert_receipts r JOIN alerts a USING(code)
       WHERE r.receipt=? AND a.shop=? AND a.id=? AND a.recipient=?
       AND a.sent IS NULL AND a.attempt<7 AND a.created>?`,
      hash(prior.previousReceipt),
      prior.shop,
      prior.id,
      prior.recipient,
      Date.now() - lifetime,
    )
  )
    return prior.previousReceipt;
  // Suppression, unknown codes and unrelated duplicates receive a neutral code.
  const receipt = randomBytes(32).toString("base64url");
  if (created)
    d.run(
      "INSERT INTO alert_receipts(receipt,code) VALUES(?,?)",
      hash(receipt),
      code,
    );
  return receipt;
}
export function withdraw(d, code, shop) {
  if (typeof code !== "string" || code.length > 80) return;
  d.atomic(() => {
    const row =
      shop === undefined
        ? d.one("SELECT shop,code FROM alerts WHERE code=?", code)
        : d.one(
            "SELECT shop,a.code FROM alerts a JOIN alert_receipts r ON a.code=r.code WHERE shop=? AND receipt=?",
            shop,
            hash(code),
          );
    if (!row) return;
    const pending = d.one(
      "SELECT 1 FROM alerts WHERE shop=? AND code=? AND sent IS NULL AND attempt<7 AND created>?",
      row.shop,
      row.code,
      Date.now() - lifetime,
    );
    d.run("DELETE FROM alerts WHERE shop=? AND code=?", row.shop, row.code);
    if (pending)
      d.run(
        `INSERT INTO waitlist_withdrawals(shop,day,total) VALUES(?,?,1)
      ON CONFLICT(shop,day) DO UPDATE SET total=total+1`,
        row.shop,
        Math.floor(Date.now() / day),
      );
  });
}
export function providerTag(env, kind, id) {
  return createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(["mail-v1", kind, id]))
    .digest("hex");
}

// An isolated Resend team must be verified before enabling this endpoint.
// A domain-restricted sending key cannot restrict inbound webhook traffic.
function mailbox(value) {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    return;
  const display = /^[^<>@,;:]{1,160}<([^<>]+)>$/.exec(value);
  const address = display?.[1] ?? value;
  return z.email().safeParse(address).success ? address : undefined;
}
function webhookScope(env) {
  const {
    RESEND_WEBHOOK_SOURCE: source,
    RESEND_WEBHOOK_SENDER: sender,
    RESEND_WEBHOOK_SECRET: secret,
  } = env;
  if (
    !["staging", "production"].includes(env.NODE_ENV) ||
    source !== "isolated-" + env.NODE_ENV + "-team" ||
    !env.DATA_KEY ||
    env.localInbox ||
    !z.email().safeParse(sender).success ||
    mailbox(env.MAIL_FROM) !== sender ||
    typeof secret !== "string" ||
    !/^whsec_[A-Za-z0-9+/]{22,128}={0,2}$/.test(secret) ||
    !URL.canParse(env.APP_URL)
  )
    return;
  const url = new URL(env.APP_URL);
  if (url.protocol !== "https:" || url.origin !== env.APP_URL) return;
  const encoded = secret.slice(6);
  const key = Buffer.from(encoded, "base64");
  const canonical = key.toString("base64");
  if (
    key.length < 16 ||
    (encoded !== canonical && encoded !== canonical.replace(/=+$/, ""))
  )
    return;
  // Bind receipts to this specific endpoint. Rotating the signing key does
  // not authorize the new endpoint to claim previously accepted messages.
  const scope = providerTag(env, "resend-endpoint", [
    source,
    url.origin,
    sender,
    canonical,
  ]);
  return { key, sender, scope };
}
export function mailWebhookReady(env) {
  return !!webhookScope(env);
}
// `own(address)` says whether a From other than the global sender is still
// this app's mail: a merchant's verified sender (features/sender).
function scopedReceipt(env, context, id, envelope, own) {
  const from = mailbox(envelope?.from);
  if (
    !context ||
    !from ||
    (from !== context.sender && !own?.(from)) ||
    !Array.isArray(envelope.to) ||
    envelope.to.length !== 1 ||
    envelope.broadcast_id ||
    envelope.template_id ||
    [envelope.cc, envelope.bcc].some(
      (list) => list != null && (!Array.isArray(list) || list.length),
    )
  )
    return;
  const recipient = mailbox(envelope.to[0]);
  if (recipient)
    return providerTag(env, "resend-message", [context.scope, id, recipient]);
}
// A throttle is a definite refusal. A missing receipt, conflict, timeout
// or server failure cannot prove that Resend did not accept the message.
export function submissionError(status) {
  if (status === 429) return "retry";
  return status >= 400 && status < 500 && ![408, 409].includes(status)
    ? "failed"
    : "uncertain";
}
export function startDelivery(
  d,
  shop,
  kind,
  ref,
  now = Date.now(),
  attempt = 1,
) {
  const column = kind === "restock" ? "alert_code" : "delay_key";
  const job = randomUUID();
  const row = d.one(
    `SELECT job FROM mail_jobs WHERE shop=? AND ${column}=?`,
    shop,
    ref,
  );
  if (!row)
    d.run(
      "INSERT INTO mail_jobs(shop,job,kind,alert_code,delay_key,state,started,updated,attempts) VALUES(?,?,?,?,?,?,?,?,?)",
      shop,
      job,
      kind,
      kind === "restock" ? ref : null,
      kind === "delay" ? ref : null,
      "processing",
      now,
      now,
      attempt,
    );
  else
    d.run(
      "UPDATE mail_jobs SET state='processing',retryable=0,updated=?,attempts=? WHERE shop=? AND job=? AND provider_tag IS NULL",
      Date.now(),
      attempt,
      shop,
      row.job,
    );
  return row?.job ?? job;
}
export function finishDelivery(
  d,
  shop,
  job,
  env,
  state,
  id,
  retryable = false,
  envelope,
) {
  // Keep the duplicate-send guard even if callbacks are disabled. Never
  // match the older unscoped digest when processing signed events.
  const tag =
    typeof id === "string" && id && env.DATA_KEY
      ? (scopedReceipt(env, webhookScope(env), id, envelope, (from) =>
          merchantSender(d, env, from, shop),
        ) ?? providerTag(env, "message", id))
      : null;
  d.run(
    `UPDATE mail_jobs SET state=?,retryable=?,updated=?,provider_tag=?
    WHERE shop=? AND job=? AND provider_tag IS NULL`,
    state,
    Number(retryable),
    Date.now(),
    tag,
    shop,
    job,
  );
}
const outcomes = new Map([
  ["email.sent", "accepted"],
  ["email.delivery_delayed", "delayed"],
  ["email.delivered", "delivered"],
  ["email.failed", "failed"],
  ["email.suppressed", "suppressed"],
  ["email.bounced", "bounced"],
  ["email.complained", "complained"],
]);
const ranking = [...outcomes.values()];
function authorized(key, req) {
  const id = req.get("svix-id"),
    timestamp = req.get("svix-timestamp"),
    signatures = req.get("svix-signature");
  if (
    !Buffer.isBuffer(req.body) ||
    !id ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(id) ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() - Number(timestamp) * 1000) > 300000 ||
    !signatures
  )
    return false;
  const expected = createHmac("sha256", key)
    .update(id + "." + timestamp + ".")
    .update(req.body)
    .digest();
  return signatures.split(" ").some((sig) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(sig)) return false;
    const actual = Buffer.from(sig.slice(3), "base64");
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
}
export function registerMailHooks(app, d, env) {
  const context = webhookScope(env);
  if (!context) {
    app.post("/hooks/resend", (_, res) => res.sendStatus(503));
    return;
  }
  app.post(
    "/hooks/resend",
    express.raw({ type: "application/json", limit: "256kb", inflate: false }),
    (req, res) => {
      if (!authorized(context.key, req)) return res.sendStatus(401);
      let body;
      try {
        body = JSON.parse(req.body.toString("utf8"));
      } catch {
        return res.sendStatus(400);
      }
      const outcome = outcomes.get(body?.type);
      if (!outcome) return res.sendStatus(204);
      const id = body.data?.email_id;
      if (
        typeof id !== "string" ||
        !id.trim() ||
        id.length > 256 ||
        !z.iso.datetime({ offset: true }).safeParse(body.created_at).success
      )
        return res.sendStatus(400);
      const observed = Date.parse(body.created_at);
      if (!Number.isFinite(observed) || observed > Date.now() + 300000)
        return res.sendStatus(400);
      // The shop is not known until the receipt is found, so a merchant
      // From is first matched against every shop and then, below, against
      // the shop that owns the message.
      const tag = scopedReceipt(env, context, id, body.data, (from) =>
        merchantSender(d, env, from),
      );
      if (!tag) return res.sendStatus(204);
      const from = mailbox(body.data.from);
      const event = providerTag(env, "resend-event", [
        context.scope,
        req.get("svix-id"),
      ]);
      let found = false;
      d.atomic(() => {
        const row = d.one(
          "SELECT shop,job,state FROM mail_jobs WHERE provider_tag=?",
          tag,
        );
        // Return a retryable response briefly if delivery and callback race.
        // An unknown message never creates a recipient, shop or event.
        if (!row) return;
        found = true;
        if (from !== context.sender && !merchantSender(d, env, from, row.shop))
          return;
        const { changes } = d.run(
          "INSERT OR IGNORE INTO mail_events(shop,job,event_tag,outcome,observed) VALUES(?,?,?,?,?)",
          row.shop,
          row.job,
          event,
          outcome,
          observed,
        );
        if (changes && ranking.indexOf(outcome) > ranking.indexOf(row.state))
          d.run(
            "UPDATE mail_jobs SET state=?,updated=?,retryable=0 WHERE shop=? AND job=?",
            outcome,
            Date.now(),
            row.shop,
            row.job,
          );
      });
      return res.sendStatus(
        found || Date.now() - observed > 300000 ? 204 : 503,
      );
    },
  );
}

const decision = z.object({
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  enabled: z.boolean(),
  revision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  minimum: z.number().int().min(1).max(1000000).default(1),
  emailEnabled: z.boolean().optional(),
  limitToStock: z.boolean().optional(),
  intervalMinutes: z.literal([0, 1, 5, 15, 30, 60]).optional(),
});
const outcomesFilter = z.enum([
  "all",
  "failed",
  "terminal",
  "review",
  "expired",
  "bounced",
  "complained",
  "suppressed",
  "delayed",
  "uncertain",
  "retry",
  "accepted",
  "delivered",
  "blocked",
]);
const viewArgs = z.object({
  search: z.string().trim().max(120).default(""),
  page: z.int().min(0).max(100000).default(0),
  historyPage: z.int().min(0).max(100000).default(0),
  state: outcomesFilter.default("all"),
  kind: z.enum(["all", "buyer", "restock", "delay", "test"]).default("all"),
});
const pageSize = 10;

function orderUrl(v, shop, ref) {
  if (!ref || !v || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return;
  const order = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(v.open(shop, ref))?.[1];
  if (order)
    return (
      "https://admin.shopify.com/store/" +
      shop.split(".")[0] +
      "/orders/" +
      order
    );
}
const failedStates = [
  "bounced",
  "suppressed",
  "complained",
  "failed",
  "expired",
];
const blockedReasons = [
  "history_unavailable",
  "contact_missing",
  "lookup_failed",
];
// Correlate only retained alert outcomes within this merchant. All aliases
// come from constant queries here. A bounce can arrive during a retry wait.
function noSuppression(alias) {
  return `NOT EXISTS(SELECT 1 FROM alerts prev JOIN mail_jobs prior ON prior.shop=prev.shop AND prior.alert_code=prev.code
    WHERE prev.shop=${alias}.shop AND prev.recipient=${alias}.recipient AND prev.sent>?
      AND prior.state IN ('bounced','complained','suppressed'))`;
}
export function mailView(d, shop, canReport = false, v, args = {}) {
  const { search, page, historyPage, state, kind } = viewArgs.parse(args);
  const now = Date.now();
  const list = d.all(
    `WITH demand AS(
      SELECT a.id,count(*) waiting,sum(case when j.state in ('retry','queued') then 1 else 0 end) retries
      FROM alerts a LEFT JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
      WHERE a.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.created>? AND a.created<=? GROUP BY a.id)
      SELECT i.id,i.title,i.stock,i.planonly,coalesce(enabled,1) enabled,coalesce(minimum,1) minimum,
        coalesce(email_enabled,1) emailEnabled,coalesce(gap_minutes,0) intervalMinutes,
        coalesce(b.limited,0) limitToStock,coalesce(b.used,0) stockUsed,
        case when b.limited=1 and i.url is not null and typeof(i.stock)='integer' then max(0,i.stock-b.used) end stockRemaining,
        case when last_claim+60000*gap_minutes>? then last_claim+60000*gap_minutes end nextEligible,
        coalesce(revision,0) revision,coalesce(waiting,0) waiting,coalesce(retries,0) retries,
        i.url IS NOT NULL available,
        exists(select 1 from pending_plans pp where pp.shop=i.shop and pp.id=i.id) repairing
      FROM items i LEFT JOIN demand USING(id) LEFT JOIN alert_preferences USING(shop,id)
        LEFT JOIN alert_pacing USING(shop,id)
        LEFT JOIN alert_stock_limits b USING(shop,id)
      WHERE i.shop=? AND (i.url IS NOT NULL OR waiting>0)
        AND (instr(lower(i.title),lower(?))>0 OR instr(i.id,?)>0)
      ORDER BY waiting DESC,i.title,i.id LIMIT ? OFFSET ?`,
    shop,
    now - lifetime,
    now,
    now,
    shop,
    search,
    search,
    pageSize + 1,
    page * pageSize,
  );
  const where = ["j.shop=?"];
  const params = [shop];
  if (!canReport) where.push("j.kind<>'delay'");
  if (kind === "buyer") where.push("j.kind<>'test'");
  else if (kind !== "all") {
    where.push("j.kind=?");
    params.push(kind);
  }
  if (state === "terminal" || state === "review") {
    const outcomes =
      state === "review" ? [...failedStates, "uncertain"] : failedStates;
    where.push("j.state IN (" + outcomes.map(() => "?").join(",") + ")");
    params.push(...outcomes);
  } else if (state === "blocked") {
    where.push("(j.state='blocked' or c.reason in(?,?,?))");
    params.push(...blockedReasons);
  } else if (state !== "all") {
    where.push("j.state=?");
    params.push(state);
  }
  const history = d.all(
    `SELECT j.job,j.kind,j.state,j.started,j.updated,j.retryable,c.order_ref,c.original,c.prior,
    c.revision_ms,c.reason,i.title,a.id AS variant,
    coalesce(j.attempts, case when a.sent IS NULL and a.attempt>=7 then NULL else a.attempt end,b.attempt,case when j.kind='test' then 1 end) attempts,
    case when j.state='retry' then coalesce(a.retry,b.retry) end retryAt,
    case when j.provider_tag is not null then 0
      when j.kind='delay' then b.state='pending' and b.payload is not null and b.attempt<7
      when j.kind='restock' then a.sent is null and a.attempt<7 and a.created>?
        and i.planonly=0 and i.url is not null and coalesce(p.enabled,1)=1 and i.stock>=coalesce(p.minimum,1)
        and not exists(select 1 from alert_pacing h where h.shop=a.shop and h.id=a.id and h.email_enabled=0)
        and not exists(select 1 from alert_stock_limits b where b.shop=a.shop and b.id=a.id
           and b.limited=1 and a.stock_ticket is not b.cycle and b.used>=i.stock)
        and ${noSuppression("a")}
        and not exists(select 1 from pending_plans pp where pp.shop=a.shop and pp.id=a.id)
      else 0 end eligible,
    (select count(*) from mail_events e where e.shop=j.shop and e.job=j.job) confirmations,
    (select max(e.observed) from mail_events e where e.shop=j.shop and e.job=j.job and e.outcome=j.state) verifiedAt
    FROM mail_jobs j LEFT JOIN alerts a ON a.shop=j.shop AND a.code=j.alert_code
    LEFT JOIN items i ON i.shop=a.shop AND i.id=a.id
    LEFT JOIN alert_preferences p ON p.shop=a.shop AND p.id=a.id
    LEFT JOIN delays b ON b.shop=j.shop AND b.key=j.delay_key
    LEFT JOIN delay_context c ON c.shop=j.shop AND c.key=j.delay_key
    WHERE ${where.join(" AND ")} ORDER BY j.updated DESC,j.job LIMIT ? OFFSET ?`,
    now - lifetime,
    now - 30 * day,
    ...params,
    pageSize + 1,
    historyPage * pageSize,
  );
  const totals = d.all(
    "select state,count(*) n from mail_jobs where shop=? and kind<>'test' and (?=1 or kind<>'delay') group by state",
    shop,
    Number(!!canReport),
  );
  const lastVerifiedAt = d.one(
    `select max(e.observed) ts from mail_events e join mail_jobs j using(shop,job)
      where j.shop=? and j.kind<>'test' and (?=1 or j.kind<>'delay')`,
    shop,
    Number(!!canReport),
  ).ts;
  const pending = d.one(
    `SELECT count(*) waiting,
     count(distinct a.id) variants,
     count(case when p.enabled=0 or h.email_enabled=0 then 1 end) held
     FROM alerts a LEFT JOIN alert_preferences p USING(shop,id) LEFT JOIN alert_pacing h USING(shop,id)
     WHERE shop=? AND sent IS NULL AND attempt<7 AND created>? AND created<=?`,
    shop,
    now - lifetime,
    now,
  );
  // Never send a buyer's alert code or a global row count to the dashboard.
  // The newest random cursor acknowledges only the rows in this snapshot.
  const signups = d.one(
    `SELECT n.cursor,count(*) over() AS count
     FROM signup_notices n JOIN alerts a ON a.shop=n.shop AND a.code=n.code
     WHERE n.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.created>? AND a.created<=?
     ORDER BY n.seq DESC LIMIT 1`,
    shop,
    now - lifetime,
    now,
  );
  // Accepted and still-open are disjoint cohorts. Do not infer a zero-day
  // observation from missing timestamps or use bounced/delivered event dates.
  const completed = d.one(
    `SELECT count(*) n,avg(sent-created) meanMs FROM alerts
    WHERE shop=? AND sent>? AND sent<=? AND created>0 AND created<=sent`,
    shop,
    now - 30 * day,
    now,
  );
  const open = d.one(
    `SELECT count(*) n,avg(?-created) meanMs,max(?-created) oldestMs FROM alerts
    WHERE shop=? AND sent IS NULL AND attempt<7 AND created>? AND created<=?`,
    now,
    now,
    shop,
    now - lifetime,
    now,
  );
  const withdrawn = d.one(
    "select coalesce(sum(total),0) n from waitlist_withdrawals where shop=? AND day>?",
    shop,
    Math.floor(now / day) - 30,
  ).n;
  return {
    search,
    page,
    historyPage,
    kind,
    state,
    canReport: !!canReport,
    pending,
    signups: signups ?? null,
    waits: { asOf: now, completed, open },
    withdrawn,
    lastVerifiedAt,
    states: Object.fromEntries(totals.map((x) => [x.state, x.n])),
    variants: list.slice(0, pageSize),
    more: list.length > pageSize,
    older: history.length > pageSize,
    jobs: history
      .slice(0, pageSize)
      .map(({ order_ref, retryable, eligible, ...entry }) => ({
        ...entry,
        retryDeadline:
          entry.state === "retry" ? entry.started + retryWindow : null,
        adminUrl: canReport ? orderUrl(v, shop, order_ref) : undefined,
        retryable:
          !!eligible &&
          !!retryable &&
          entry.state === "retry" &&
          entry.started + retryWindow > now &&
          Number.isInteger(entry.attempts) &&
          entry.attempts < 7,
      })),
  };
}

function retry(d, shop, body, canReport) {
  const { job, expected } = z
    .object({ job: z.uuid(), expected: z.int().positive() })
    .parse(body);
  let ok = false;
  d.atomic(() => {
    const ref = d.one(
      `select kind,alert_code,delay_key from mail_jobs where shop=? and job=?
      and state='retry' and retryable=1 and provider_tag is null and updated=? and started>?`,
      shop,
      job,
      expected,
      Date.now() - retryWindow,
    );
    if (!ref) return;
    if (ref.kind === "restock") {
      const { changes } = d.run(
        `update alerts set retry=0 where shop=? and code=? and sent is null and attempt<7 and created>?
        and not exists(select 1 from alert_pacing h where h.shop=alerts.shop and h.id=alerts.id and h.email_enabled=0)
        and ${noSuppression("alerts")}
        and not exists(select 1 from pending_plans pp where pp.shop=alerts.shop and pp.id=alerts.id)
        and exists(select 1 from items i left join alert_preferences p using(shop,id) where i.shop=alerts.shop
        and i.id=alerts.id and i.planonly=0 and i.url is not null and coalesce(enabled,1)=1 and i.stock>=coalesce(minimum,1)
        and not exists(select 1 from alert_stock_limits b where b.shop=alerts.shop and b.id=alerts.id
          and b.limited=1 and alerts.stock_ticket is not b.cycle and b.used>=i.stock))`,
        shop,
        ref.alert_code,
        Date.now() - lifetime,
        Date.now() - 30 * day,
      );
      ok = !!changes;
    } else if (canReport && ref.kind === "delay") {
      ok = !!d.run(
        `update delays set retry=0 where shop=? and key=? and state='pending' and payload is not null and attempt<7`,
        shop,
        ref.delay_key,
      ).changes;
    }
    if (ok)
      d.run(
        "update mail_jobs set state='queued',retryable=0,updated=? where shop=? and job=?",
        Date.now(),
        shop,
        job,
      );
  });
  return ok;
}

function preview(d, shop, kind, env) {
  // The preview names the sender this shop's mail really carries.
  const { from } = resolveSender(d, env, shop);
  let subject =
    kind === "restock"
      ? "Back in stock at " + shop
      : "Updated preorder shipping date for QA-TEST";
  let text =
    kind === "restock"
      ? "Example · Medium is available again. Stock may change.\nhttps://example.test/products/sample?variant=101\n\nThis is your one-time stock alert. Remove your details at https://example.test/withdraw"
      : "Your preorder from " +
        shop +
        " has been delayed.\nNew expected ship date: 2099-01-08 (UTC).\n\n1 × Example · Medium (originally 2099-01-01)\n\n" +
        cancellationCopy("en", { manage: sampleData("delay").manage }).text;
  const design =
    env.MAIL_TEMPLATES === "1"
      ? published(d, shop, kind, undefined, env)
      : null;
  let html;
  if (design)
    ({ text, subject, html } = compose(
      design.design,
      kind,
      design.locale,
      sampleData(kind),
    ));
  const canTest =
    env.MAIL_QA_TESTS === "1" &&
    shop === testShop &&
    env.NODE_ENV === "staging" &&
    !!env.RESEND_API_KEY &&
    !!from &&
    z.email().safeParse(env.QA_INBOX).success;
  const proof = providerTag(
    env,
    "preview",
    JSON.stringify([
      shop,
      kind,
      from,
      subject,
      text,
      html,
      env.QA_INBOX,
      Math.floor(Date.now() / 600000),
    ]),
  );
  return { subject, text, proof, canTest, html };
}
export async function mailAdmin(
  d,
  shop,
  body,
  env,
  canReport = false,
  v,
  send = fetch,
) {
  if (body.mode === "catalog" || Object.hasOwn(body, "catalog"))
    return catalogPreview(d, shop, body, env);
  let message = null;
  let sample;
  const args = viewArgs.parse(body.filters ?? {});
  let editor;
  if (body.action === "reviewSignups") {
    const cursor = z.uuid().parse(body.cursor);
    const reviewed = d.run(
      `DELETE FROM signup_notices WHERE shop=? AND seq<=(
       SELECT seq FROM signup_notices WHERE shop=? AND cursor=?)`,
      shop,
      shop,
      cursor,
    );
    message = reviewed.changes
      ? "Signup notices reviewed. Requests and delivery settings are unchanged."
      : "Signup activity changed. Check the refreshed notices.";
  } else if (body.action === "mailTemplate") {
    editor = templateAction(d, shop, env, body, canReport);
    message = editor.message;
  } else if (body.action === "enroll") {
    const {
      id,
      enabled,
      revision,
      minimum,
      emailEnabled,
      intervalMinutes,
      limitToStock,
    } = decision.parse(body);
    let changes = 0;
    let soldOutRequired = false;
    d.atomic(() => {
      // A partial in-stock interval cannot be reconstructed from old mail jobs.
      // Refuse a mid-interval opt-in, including from a stale open settings page.
      if (
        limitToStock &&
        !d.one(
          `select 1 from items i left join alert_stock_limits b using(shop,id)
         where i.shop=? and i.id=? and (b.limited=1 or
          (i.url is not null and typeof(i.stock)='integer' and i.stock<=0))`,
          shop,
          id,
        )
      ) {
        soldOutRequired = true;
        return;
      }
      changes = d.run(
        `INSERT INTO alert_preferences(shop,id,enabled,revision,minimum)
      SELECT shop,id,?,1,? FROM items i WHERE shop=? AND id=? AND (url IS NOT NULL OR ?=0)
        AND (?=0 OR EXISTS(SELECT 1 FROM alert_preferences p WHERE p.shop=i.shop AND p.id=i.id))
      ON CONFLICT(shop,id) DO UPDATE SET enabled=excluded.enabled,minimum=excluded.minimum,revision=revision+1 WHERE revision=?`,
        Number(enabled),
        minimum,
        shop,
        id,
        Number(enabled),
        revision,
        revision,
      ).changes;
      if (!changes) return;
      if (limitToStock != null) {
        if (limitToStock)
          d.run(
            `insert into alert_stock_limits(shop,id,limited) values(?,?,1)
           on conflict(shop,id) do update set limited=1`,
            shop,
            id,
          );
        else
          d.run(
            "update alert_stock_limits set limited=0 where shop=? and id=?",
            shop,
            id,
          );
      }
      if (emailEnabled == null && intervalMinutes == null) return;
      // Preserve the independent hold when an older dashboard only changes
      // the signup switch. Edits never clear the previous attempt clock.
      const email = emailEnabled == null ? null : Number(emailEnabled);
      const gap = intervalMinutes ?? null;
      d.run(
        `INSERT INTO alert_pacing(shop,id,email_enabled,gap_minutes)
         VALUES(?,?,coalesce(?,1),coalesce(?,0))
         ON CONFLICT(shop,id) DO UPDATE SET
         email_enabled=coalesce(?,email_enabled),gap_minutes=coalesce(?,gap_minutes)`,
        shop,
        id,
        email,
        gap,
        email,
        gap,
      );
    });
    message = soldOutRequired
      ? "The email limit can start only while this variant is sold out. Sync products and review the current stock. No changes were saved."
      : changes
        ? "Waitlist settings saved."
        : "Settings changed or variant unavailable. Review the latest values.";
  } else if (body.action === "mailRetry") {
    message = retry(d, shop, body, canReport)
      ? "Queued for another eligibility check."
      : "This retry is unavailable. Review eligibility and the latest delivery status.";
  } else if (body.action === "mailPreview" || body.action === "mailTest") {
    const kind = z.enum(["restock", "delay"]).parse(body.kind);
    if (kind === "delay" && !canReport)
      throw new Error("Report access required");
    sample = preview(d, shop, kind, env);
    if (body.action === "mailTest") {
      if (
        !sample.canTest ||
        body.proof !== sample.proof ||
        Object.keys(body).some(
          (k) => !["action", "kind", "proof", "filters"].includes(k),
        )
      )
        throw new Error("Test not authorized");
      const job = "test-" + sample.proof;
      if (
        d.run(
          `INSERT OR IGNORE INTO mail_jobs(shop,job,kind,state,started,updated) values(?,?,'test','processing',?,?)`,
          shop,
          job,
          Date.now(),
          Date.now(),
        ).changes
      ) {
        try {
          const envelope = {
            ...resolveSender(d, env, shop),
            to: [env.QA_INBOX],
          };
          const response = await send("https://api.resend.com/emails", {
            method: "POST",
            redirect: "error",
            headers: {
              Authorization: "Bearer " + env.RESEND_API_KEY,
              "Content-Type": "application/json",
              "Idempotency-Key": job,
            },
            signal: AbortSignal.timeout(10000),
            body: JSON.stringify({
              ...envelope,
              subject: "[QA] " + sample.subject,
              text: sample.text,
              ...(sample.html ? { html: sample.html } : {}),
            }),
          });
          if (response.ok) {
            const id = (await response.json()).id;
            if (typeof id !== "string" || !id.trim() || id.length > 256)
              throw Error("Missing confirmation");
            finishDelivery(d, shop, job, env, "accepted", id, false, envelope);
            message = "Test accepted. Check the authorized inbox.";
          } else {
            finishDelivery(
              d,
              shop,
              job,
              env,
              submissionError(response.status) === "uncertain"
                ? "uncertain"
                : "failed",
            );
            message = "Test was not confirmed. Review history before retrying.";
          }
        } catch {
          finishDelivery(d, shop, job, env, "uncertain");
          message =
            "No test confirmation. Check the provider before sending again.";
        }
      } else message = "This test was already requested. Check history.";
      sample = undefined;
    }
  } else if (body.action !== "mail") throw Error("Unknown mail action");
  if (sample) delete sample.html;
  return {
    editor,
    notifications: mailView(d, shop, canReport, v, args),
    message,
    sample,
    webhookConfigured: mailWebhookReady(env),
  };
}

// The editor controls presentation only. Required disclosures and action
// destinations are generated here, never entered as HTML by the merchant.
// English, Spanish and French are always available. The other languages
// in features/i18n open with FEATURE_I18N=1.
const language = z.enum(legacyLocales);
const everyLanguage = z.enum(locales);
const languageFor = (env) => (wideLanguages(env) ? everyLanguage : language);
const messageKind = z.enum(["restock", "delay"]);
// Required disclosures. The copy lives in features/i18n/strings/.
const labelKeys = [
  "stock",
  "one",
  "product",
  "delay",
  "ship",
  "original",
  "help",
  "manage",
  "late",
  "lateManage",
  "restockSubject",
  "delaySubject",
];
const labels = Object.fromEntries(
  locales.map((locale) => [
    locale,
    Object.fromEntries(labelKeys.map((key) => [key, t(locale, "mail." + key)])),
  ]),
);
// The cancellation block of a delay notice. With a manage link from the
// cancellation feature the buyer gets that link. Without one (feature absent
// or off) the earlier instruction remains, unchanged. With a link, a delay of
// more than 30 days past the original date states the cancel-and-refund
// offer first. Without one the offer is never made: nobody would honour it.
export function cancellationCopy(locale, { manage, late } = {}) {
  const l = labels[locale] ?? labels.en;
  if (manage !== undefined && !/^https:\/\/[^\s<>"']{1,2000}$/.test(manage))
    throw Error("Unsupported transactional URL");
  const offer = late && manage ? l.late : "";
  const label = manage ? (late ? l.lateManage : l.manage) : l.help;
  return {
    offer,
    label,
    text: [offer, manage ? label + ": " + manage : label]
      .filter(Boolean)
      .join("\n"),
    inert: [offer, label].filter(Boolean).join("\n"),
  };
}
const blocksFor = {
  restock: ["[stock]", "[variant]", "[withdrawal]"],
  delay: ["[delay]", "[date]", "[items]", "[cancellation]"],
};
const htmlSafe = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const copyLine = z
  .string()
  .min(1)
  .max(120)
  .refine(
    (s) =>
      s.trim() !== "" &&
      !/[<>\[\]\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(s) &&
      !/(?:https?:|www\.|@)/i.test(s),
  );
function readableOnWhite(hex) {
  // WCAG contrast threshold of 4.5:1 for body-size text.
  const [r, g, b] =
    hex
      .slice(1)
      .match(/../g)
      ?.map((x) => parseInt(x, 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) ??
    [];
  return 1.05 / (0.05 + 0.2126 * r + 0.7152 * g + 0.0722 * b) >= 4.5;
}
function designSchema(shop, kind) {
  const required = blocksFor[kind];
  return z
    .object({
      brand: copyLine.max(64),
      accent: z
        .string()
        .regex(/^#[a-f\d]{6}$/i)
        .refine(readableOnWhite),
      subject: copyLine,
      logo: z
        .string()
        .max(400)
        .refine(
          (s) =>
            s === "" ||
            (s.startsWith("https://" + shop + "/cdn/shop/files/") &&
              /^https:\/\/[a-z0-9-]+\.myshopify\.com\/cdn\/shop\/files\/[a-zA-Z0-9_-]+\.(?:png|jpg|jpeg|webp)$/.test(
                s,
              )),
        ),
      body: z
        .string()
        .max(1200)
        .refine((s) => {
          const lines = s
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          return (
            lines.length <= required.length + 4 &&
            lines.every(
              (line) =>
                required.includes(line) || copyLine.safeParse(line).success,
            ) &&
            lines.filter((line) => required.includes(line)).join("|") ===
              required.join("|")
          );
        }),
    })
    .strict();
}
function defaults(shop, kind, locale) {
  return {
    brand: shop.split(".")[0],
    accent: "#173933",
    logo: "",
    subject: labels[locale][kind + "Subject"],
    body: blocksFor[kind].join("\n"),
  };
}
export function rememberLocale(d, shop, code, locale) {
  if (typeof locale !== "string" || locale.length > 35) return;
  const found = resolveLocale(locale, activeFor(d) ? locales : legacyLocales);
  if (found)
    d.run(
      "insert into mail_languages(shop,code,locale) values(?,?,?)",
      shop,
      code,
      found,
    );
}
function compose(design, kind, locale, context, inert = false) {
  const l = labels[locale];
  const fmt = (iso) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(new Date(iso + "T12:00:00Z"));
  const { brand, logo, accent } = design;
  const cancellation =
    kind === "delay" &&
    cancellationCopy(locale, { manage: context.manage, late: context.late });
  const values =
    kind === "restock"
      ? {
          "[stock]": context.title + " " + l.stock,
          "[variant]": inert
            ? l.product
            : l.product + " · " + context.variantLink,
          "[withdrawal]": inert ? l.one : l.one + " · " + context.forget,
        }
      : {
          "[delay]": l.delay + " " + context.order,
          "[date]": l.ship + " · " + fmt(context.when) + " (UTC)",
          "[items]": context.lines
            .map(
              (x) =>
                x.count +
                " × " +
                x.title +
                " (" +
                l.original +
                " " +
                fmt(x.original) +
                ")",
            )
            .join("\n"),
          "[cancellation]": cancellation[inert ? "inert" : "text"],
        };
  const lines = design.body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const token = (t) => (Object.hasOwn(values, t) ? values[t] : t);
  const text = [brand, ...lines.map(token)].join("\n\n");
  const img =
    !inert && logo
      ? '<img alt="' +
        htmlSafe(brand) +
        '" width="120" height="48" style="object-fit:contain" src="' +
        htmlSafe(logo) +
        '">'
      : "";
  let html =
    '<div lang="' +
    locale +
    '" style="background:white;color:#252525;max-width:560px;font:16px/1.6 system-ui,sans-serif;padding:24px;border-top:6px solid ' +
    accent +
    '">' +
    img +
    '<h2 style="color:' +
    accent +
    '">' +
    htmlSafe(brand) +
    "</h2>";
  for (const line of lines) {
    if (!inert && (line === "[variant]" || line === "[withdrawal]")) {
      const url = line === "[variant]" ? context.variantLink : context.forget;
      if (!/^https:\/\//.test(url))
        throw Error("Unsupported transactional URL");
      html +=
        '<p><a style="color:' +
        accent +
        '" href="' +
        htmlSafe(url) +
        '">' +
        htmlSafe(line === "[variant]" ? l.product : l.one) +
        "</a></p>";
    } else if (!inert && line === "[cancellation]" && context.manage)
      html +=
        (cancellation.offer
          ? "<p>" + htmlSafe(cancellation.offer) + "</p>"
          : "") +
        '<p><a style="color:' +
        accent +
        '" href="' +
        htmlSafe(context.manage) +
        '">' +
        htmlSafe(cancellation.label) +
        "</a></p>";
    else
      html += "<p>" + htmlSafe(token(line)).replaceAll("\n", "<br>") + "</p>";
  }
  return {
    subject: design.subject + " · " + brand,
    text,
    html: html + "</div>",
  };
}
// The exact merchant copy a translation was made from. A translation is used
// only while this still matches the published fallback design.
export const copyTag = (design) =>
  hash(JSON.stringify(["mail-copy-v1", design.subject, design.body]));
// The design a buyer receives when their language has no design of its own.
// features/i18n publishes its subject and body to Translate & Adapt.
export function fallbackDesign(d, shop, env, kind) {
  return published(d, shop, kind, undefined, env);
}
function published(d, shop, kind, requested, env) {
  const allowed = languageFor(env);
  const all = d.all(
    "select locale,live,is_default from mail_designs where shop=? and kind=? and live is not null",
    shop,
    kind,
  );
  for (const locale of new Set([
    requested,
    all.find((x) => x.is_default)?.locale,
    "en",
  ])) {
    const row = all.find((x) => x.locale === locale);
    if (!row) continue;
    try {
      const design = designSchema(shop, kind).parse(JSON.parse(row.live));
      return { design, locale: allowed.parse(row.locale) };
    } catch {
      // Corrupted or partially migrated copy cannot remove a disclosure.
    }
  }
  return null;
}
// A merchant who writes one design and translates its subject and body in
// Shopify Translate & Adapt gets those translations here. The translated
// copy passes the same schema as the editor, so it cannot drop a required
// disclosure, and it is ignored once the source design changes.
function merchantTranslation(d, shop, kind, requested, current) {
  const wanted = everyLanguage.safeParse(requested);
  if (!wanted.success) return;
  const row = d.one(
    "select subject,body from mail_translations where shop=? and kind=? and locale=? and source=?",
    shop,
    kind,
    wanted.data,
    copyTag(current.design),
  );
  if (!row) return;
  const design = designSchema(shop, kind).safeParse({
    ...current.design,
    subject: row.subject,
    body: row.body,
  });
  if (design.success) return { design: design.data, locale: wanted.data };
}
// For features/i18n: would this translated subject and body be accepted?
export function translatedCopyValid(shop, kind, design, subject, body) {
  return designSchema(shop, kind).safeParse({ ...design, subject, body })
    .success;
}
export function applyMailDesign(d, shop, env, kind, context, base) {
  // A merchant's raw HTML template (features/html-templates) is applied on
  // top of whichever message would otherwise go out. It returns its input
  // unchanged when its flag is off, no template is live or rendering fails.
  const html = (message) =>
    applyHtmlTemplate(d, shop, env, kind, context, message);
  const wide = wideLanguages(env);
  if (env.MAIL_TEMPLATES !== "1" && !wide) return html(base);
  // The buyer's language. A restock alert has the one recorded with the
  // signup. With FEATURE_I18N a delay notice has the one delays.js resolved
  // from the order (context.locale), and either falls back to the shop's
  // primary language (features/i18n/buyer.js).
  const recorded =
    kind === "restock"
      ? d.one(
          "select locale from mail_languages where shop=? and code=?",
          shop,
          context.code,
        )?.locale
      : undefined;
  const locale = wide
    ? (pick(locales, recorded, context.locale) ?? shopLanguage(d, shop))
    : recorded;
  let current =
    env.MAIL_TEMPLATES === "1" ? published(d, shop, kind, locale, env) : null;
  // No design applies: the built-in message, in the buyer's language when
  // FEATURE_I18N is on.
  if (!current)
    return html(wide ? builtIn(shop, kind, locale, context, base) : base);
  if (wide && locale && locale !== current.locale)
    current = merchantTranslation(d, shop, kind, locale, current) ?? current;
  return html({
    ...base,
    ...compose(current.design, kind, current.locale, context),
  });
}
// The message sent without a design, in one of the built-in languages. The
// English one is the caller's own text, unchanged. The others say the same
// from features/i18n/strings/, with the same links and no HTML part.
function builtIn(shop, kind, locale, context, base) {
  if (!locale || locale === "en" || !Object.hasOwn(labels, locale)) return base;
  const l = labels[locale];
  if (kind === "restock")
    return {
      ...base,
      subject: l.restockSubject + " · " + shop,
      text:
        tText(locale, "mail.stock_line", { title: context.title }) +
        "\n" +
        context.variantLink +
        "\n\n" +
        l.one +
        ": " +
        context.forget,
    };
  const fmt = (iso) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(new Date(iso + "T12:00:00Z"));
  return {
    ...base,
    subject: l.delaySubject + " · " + context.order,
    text: [
      tText(locale, "mail.delay_line", { order: context.order }),
      l.ship + ": " + fmt(context.when) + " (UTC)",
      "",
      ...context.lines.map((x) =>
        tText(locale, "mail.item_line", {
          count: x.count,
          title: x.title,
          date: fmt(x.original),
        }),
      ),
      "",
      cancellationCopy(locale, { manage: context.manage, late: context.late })
        .text,
    ].join("\n"),
  };
}
function sampleData(kind) {
  return kind === "restock"
    ? {
        title: "Example · Medium",
        variantLink: "https://example.test/products/sample?variant=101",
        forget: "https://example.test/withdraw",
      }
    : {
        when: "2099-01-08",
        order: "QA-TEST",
        manage: "https://example.test/manage",
        lines: [
          { count: 1, title: "Example · Medium", original: "2099-01-01" },
        ],
      };
}
function invalidDesign(validation) {
  const field = validation.error.issues[0]?.path?.[0];
  return (
    {
      accent: "Use a darker color to ensure readable text on white.",
      logo: "Use a shop-hosted image path in the required format.",
      body: "Keep all required blocks on separate lines in the original order. Limit extra copy to four short plain-text lines.",
    }[field] ||
    "Check the brand and subject. Use plain text without URLs or contact details."
  );
}

// Localized previews share the outbound renderer but cannot enable sending,
// store content, read a saved design or mint publication proofs.
export function designPreviewOnly(env, shop) {
  return (
    env.NODE_ENV === "staging" &&
    shop === testShop &&
    env.DASHBOARD_TOOLS === "1" &&
    env.MAIL_TEMPLATES !== "1"
  );
}
// The admin route verifies the current online owner before every template
// request. This read-only path has no access to mail history, signing, live
// designs or delivery. The digest compares the displayed catalog snapshot
// with current shop data. It grants no permissions.
function catalogPreview(d, shop, body, env) {
  if (!designPreviewOnly(env, shop)) throw Error("Template access disabled");
  const { id, catalog, design, locale } = z
    .strictObject({
      action: z.literal("mailTemplate"),
      kind: z.literal("restock"),
      mode: z.literal("catalog"),
      locale: languageFor(env),
      revision: z.literal(0),
      id: z.string().regex(/^[1-9]\d{0,22}$/),
      catalog: z.string().regex(/^[0-9a-f]{64}$/),
      design: designSchema(shop, "restock"),
    })
    .parse(body);
  const i = d.one(
    `SELECT i.id,i.product_gid,i.title,i.stock,i.url,c.price,c.currency,c.sku,c.options,h.completed
   FROM items i JOIN catalog_meta c USING(shop,id)
   JOIN catalog_health h USING(shop) JOIN stores s USING(shop) JOIN installations USING(shop)
   WHERE i.shop=? AND i.id=? AND i.url IS NOT NULL AND h.state='ready' AND s.dirty=0
    AND NOT EXISTS(SELECT 1 FROM inventory_events e WHERE e.shop=i.shop AND e.processed IS NULL)`,
    shop,
    id,
  );
  const now = Date.now();
  if (
    !i ||
    !Number.isSafeInteger(i.completed) ||
    i.completed > now ||
    now - i.completed >= 300000 ||
    !Number.isSafeInteger(i.stock) ||
    !/^gid:\/\/shopify\/Product\/[1-9]\d*$/.test(i.product_gid) ||
    !/^\d{1,16}(?:\.\d{1,12})?$/.test(i.price) ||
    !/^[A-Z]{3}$/.test(i.currency) ||
    !i.title?.trim() ||
    i.title.length > 512 ||
    /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069@]|https?:|www\./i.test(
      i.title,
    ) ||
    catalog !==
      hash(
        JSON.stringify([
          shop,
          i.completed,
          i.id,
          i.product_gid,
          i.title,
          i.stock,
          i.price,
          i.currency,
          i.url,
          i.sku,
          JSON.parse(i.options || "[]"),
        ]),
      )
  )
    return { invalid: true };
  return {
    id,
    locale,
    catalog,
    expires: i.completed + 300000,
    preview: compose(design, "restock", locale, { title: i.title }, true),
  };
}

function templateAction(d, shop, env, body, canReport) {
  const { mode, kind, locale, revision } = z
    .object({
      mode: z.enum(["load", "save", "publish", "reset", "preview"]),
      kind: messageKind,
      locale: languageFor(env),
      revision: z.int().nonnegative().default(0),
    })
    .parse(body);
  if (kind === "delay" && !canReport)
    throw new Error("Template access disabled");
  if (designPreviewOnly(env, shop)) {
    if (!["load", "preview"].includes(mode) || revision !== 0)
      throw new Error("Template access disabled");
    const validation = designSchema(shop, kind).safeParse(
      mode === "load" ? defaults(shop, kind, locale) : body.design,
    );
    if (!validation.success)
      return { message: invalidDesign(validation), invalid: true };
    return {
      message: "Preview only. Nothing was saved or sent.",
      configuration: {
        kind,
        locale,
        revision: 0,
        design: validation.data,
        previewOnly: true,
        fallback: false,
        published: false,
        proof: null,
        preview: compose(validation.data, kind, locale, sampleData(kind)),
      },
    };
  }
  if (env.MAIL_TEMPLATES !== "1" || mode === "preview")
    throw new Error("Template access disabled");
  let response;
  d.atomic(() => {
    const read = () =>
      d.one(
        "select * from mail_designs where shop=? and kind=? and locale=?",
        shop,
        kind,
        locale,
      );
    const old = read();
    const schema = designSchema(shop, kind);
    let message;
    if (mode !== "load" && (old?.revision ?? 0) !== revision)
      message = "Another edit was saved. Reload before changing this template.";
    else if (mode === "save") {
      const validation = schema.safeParse(body.design);
      if (!validation.success) {
        message = invalidDesign(validation);
      } else {
        d.run(
          `insert into mail_designs(shop,kind,locale,revision,draft) values(?,?,?,1,?)
          on conflict(shop,kind,locale) do update set draft=excluded.draft,revision=mail_designs.revision+1`,
          shop,
          kind,
          locale,
          JSON.stringify(validation.data),
        );
        message = "Draft saved. Review the preview before publishing.";
      }
    } else if (mode === "publish") {
      if (
        !old?.draft ||
        body.proof !==
          providerTag(
            env,
            "template",
            JSON.stringify([shop, kind, locale, revision, old.draft]),
          )
      ) {
        message = "Save and preview a current draft first.";
      } else {
        schema.parse(JSON.parse(old.draft));
        const fallback = kind === "delay" || body.fallback === true;
        if (fallback)
          d.run(
            "update mail_designs set is_default=0,revision=revision+1 where shop=? and kind=? and is_default=1 and locale<>?",
            shop,
            kind,
            locale,
          );
        d.run(
          "update mail_designs set live=draft,is_default=?,revision=revision+1 where shop=? and kind=? and locale=?",
          Number(fallback),
          shop,
          kind,
          locale,
        );
        message =
          "Published for future messages. Already submitted messages are unchanged.";
      }
    } else if (mode === "reset" && old) {
      d.run(
        "update mail_designs set live=null,draft=null,is_default=0,revision=revision+1 where shop=? and kind=? and locale=?",
        shop,
        kind,
        locale,
      );
      message = "Removed this language override. The fallback applies.";
    }
    if (message && mode !== "load" && read()?.revision === old?.revision) {
      response = { message, invalid: true };
      return;
    }
    const row = read();
    const design = row?.draft
      ? schema.parse(JSON.parse(row.draft))
      : defaults(shop, kind, locale);
    const preview = compose(design, kind, locale, sampleData(kind));
    response = {
      message,
      configuration: {
        kind,
        locale,
        design,
        revision: row?.revision ?? 0,
        fallback: !!row?.is_default,
        published:
          !!row?.live &&
          row.live === row.draft &&
          (kind !== "delay" || !!row.is_default),
        proof: row?.draft
          ? providerTag(
              env,
              "template",
              JSON.stringify([shop, kind, locale, row.revision, row.draft]),
            )
          : null,
        preview,
      },
    };
  });
  return response;
}
