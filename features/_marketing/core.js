// Shared engine for the three marketing integrations (klaviyo, omnisend,
// mailchimp). Each feature is built by marketingFeature() from a provider
// adapter, so connect, list choice, the outbox, retry, the visible error
// state and the privacy hooks behave identically everywhere.
//
// This directory starts with "_" so the registry does not load it as a
// feature. See README.md beside this file.
import { createHash } from "node:crypto";
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";
import { marketingConsent } from "./consent.js";

const day = 86400000;
// A signup is offered to the list for 30 days. The marker of a finished sync
// outlives that window, so one consent is never synced twice. That matters:
// a second "subscribe" could undo an unsubscribe made at the provider.
export const signupWindow = 30 * day;
// An open restock request lives this long (lifetime in mail.js). Events are
// staged for every open request, however old.
const alertLife = 90 * day;
const markerLife = 45 * day;
const queueLife = 30 * day;
const heldLife = 100 * day;
const attemptsAllowed = 8;

export const digest = (parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const recipientOf = (env, shop, email) =>
  recipientDigest(env.DATA_KEY, shop, email);

export function migrateMarketing(db, P) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${P}_account(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      secret TEXT NOT NULL,label TEXT,list_id TEXT,list_name TEXT,
      settings TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN('connected','error')),
      error TEXT,error_at INTEGER,connected INTEGER NOT NULL,
      cursor_created INTEGER NOT NULL DEFAULT 0,cursor_code TEXT NOT NULL DEFAULT '',
      wrapped INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ${P}_outbox(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL,dedupe TEXT NOT NULL,recipient TEXT NOT NULL,
      order_id TEXT,alert_code TEXT,payload TEXT,
      state TEXT NOT NULL CHECK(state IN('held','pending','sending','done','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      at INTEGER NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      error TEXT,UNIQUE(shop,dedupe));
    CREATE INDEX IF NOT EXISTS ${P}_outbox_due ON ${P}_outbox(shop,state,next_at);
    CREATE INDEX IF NOT EXISTS ${P}_outbox_person ON ${P}_outbox(shop,recipient);
    CREATE INDEX IF NOT EXISTS ${P}_outbox_age ON ${P}_outbox(shop,created);
  `);
}

// The stored account, with credentials opened. Never return this to a client.
export function account(d, v, P, shop) {
  const row = d.one(`SELECT * FROM ${P}_account WHERE shop=?`, shop);
  if (!row) return null;
  let settings = {};
  try {
    settings = JSON.parse(row.settings);
  } catch {
    // Fall back to the defaults.
  }
  return { ...row, settings, credentials: v.open(shop, row.secret) };
}

// Record intent. The payload holds the buyer's address, so it is sealed.
// The dedupe key is a digest and must be built without raw buyer data.
// Returns true when a new row was written.
export function enqueue(d, v, P, shop, item) {
  const now = Date.now();
  return (
    d.run(
      `INSERT OR IGNORE INTO ${P}_outbox(shop,kind,dedupe,recipient,order_id,alert_code,payload,state,at,created,updated)
       SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ${P}_account WHERE shop=?)`,
      shop,
      item.kind,
      item.dedupe,
      item.recipient,
      item.orderId ?? null,
      item.alertCode ?? null,
      v.seal(shop, item.payload),
      item.held ? "held" : "pending",
      item.at ?? now,
      now,
      now,
      shop,
    ).changes === 1
  );
}

function noteError(d, P, shop, code, status = "connected") {
  d.run(
    `UPDATE ${P}_account SET status=?,error=?,error_at=? WHERE shop=?`,
    status,
    code,
    Date.now(),
    shop,
  );
}

// A row that carries an alert code belongs to one restock request. When the
// request is gone (the buyer used "remove my details", or the product was
// deleted) everything not yet sent for it goes too, sealed address included.
// A marker of a finished sync holds no address and stays.
const orphaned = (P) =>
  `state<>'done' AND alert_code IS NOT NULL AND NOT EXISTS(
     SELECT 1 FROM alerts a WHERE a.shop=${P}_outbox.shop AND a.code=alert_code)`;
export function dropOrphans(d, P, shop) {
  d.run(`DELETE FROM ${P}_outbox WHERE shop=? AND ${orphaned(P)}`, shop);
}

// Consent is a condition of sending, not only of queueing. Delete what is
// not yet sent for every buyer who has no consent record any more. kinds are
// the row kinds that need consent. Returns true when the limit was reached.
export function dropUnconsented(d, P, shop, kinds, limit = 500) {
  if (!kinds.length) return false;
  const marks = kinds.map(() => "?").join(",");
  const people = d.all(
    `SELECT DISTINCT recipient FROM ${P}_outbox WHERE shop=? AND state<>'done' AND kind IN (${marks})`,
    shop,
    ...kinds,
  );
  let dropped = 0;
  for (const { recipient } of people) {
    if (marketingConsent(d, shop, recipient)) continue;
    d.run(
      `DELETE FROM ${P}_outbox WHERE shop=? AND recipient=? AND state<>'done' AND kind IN (${marks})`,
      shop,
      recipient,
      ...kinds,
    );
    if (++dropped >= limit) return true;
  }
  return false;
}

// Send what is due, oldest first, a bounded number per pass.
//
// Intent is the outbox row. A row is marked 'sending' before the request and
// only a 2xx answer makes it 'done'. A lost answer is sent again later, which
// is safe because every provider write here is idempotent (Klaviyo events
// carry unique_id, list writes are upserts keyed by the address). The same
// consent or event never gets a second row, so nothing is sent twice once it
// is 'done'.
//
// consentKinds are the row kinds that may only be sent to a buyer who has a
// marketing consent record at the moment of sending. A list subscription
// always is one. A row whose buyer has withdrawn since it was queued is
// deleted, not sent.
export async function drain(
  ctx,
  P,
  provider,
  { limit = 40, consentKinds = ["subscribe"] } = {},
) {
  const { d, v, shop, env } = ctx;
  const now = Date.now();
  dropOrphans(d, P, shop);
  // A process that died mid-request leaves 'sending' behind.
  d.run(
    `UPDATE ${P}_outbox SET state='pending',next_at=? WHERE shop=? AND state='sending' AND updated<=?`,
    now,
    shop,
    now - 120000,
  );
  const acct = account(d, v, P, shop);
  // A rejected key stops everything until the owner reconnects. Queued work
  // waits. It is not spent on requests that cannot succeed.
  if (!acct || acct.status === "error") return;
  const rows = d.all(
    `SELECT seq,kind,recipient,payload,attempts,at FROM ${P}_outbox
     WHERE shop=? AND state='pending' AND next_at<=? ORDER BY seq LIMIT ?`,
    shop,
    now,
    limit,
  );
  if (!rows.length) return;
  let audited = false;
  let delivered = false;
  for (const row of rows) {
    // Checked per row, immediately before the request, on every attempt.
    if (
      consentKinds.includes(row.kind) &&
      !marketingConsent(d, shop, row.recipient)
    ) {
      d.run(
        `DELETE FROM ${P}_outbox WHERE seq=? AND shop=? AND state='pending'`,
        row.seq,
        shop,
      );
      continue;
    }
    if (!audited) v.audit(shop, "marketing_sync");
    audited = true;
    if (
      d.run(
        `UPDATE ${P}_outbox SET state='sending',attempts=attempts+1,updated=? WHERE seq=? AND shop=? AND state='pending'`,
        Date.now(),
        row.seq,
        shop,
      ).changes !== 1
    )
      continue;
    const attempts = row.attempts + 1;
    let result;
    try {
      result = await provider.deliver(acct.credentials, env, {
        kind: row.kind,
        at: row.at,
        payload: v.open(shop, row.payload),
      });
    } catch {
      result = { kind: "failed", code: "internal" };
    }
    const set = (state, extra = {}) =>
      d.run(
        `UPDATE ${P}_outbox SET state=?,payload=?,error=?,next_at=?,attempts=?,updated=? WHERE seq=? AND shop=?`,
        state,
        state === "done" ? null : row.payload,
        extra.error ?? null,
        extra.next ?? 0,
        extra.attempts ?? attempts,
        Date.now(),
        row.seq,
        shop,
      );
    if (result.kind === "ok") {
      // The address is no longer needed once the provider has it.
      set("done");
      delivered = true;
      continue;
    }
    if (result.kind === "auth") {
      set("pending", { attempts: row.attempts, error: "auth" });
      noteError(d, P, shop, "auth", "error");
      return;
    }
    if (result.kind === "failed") {
      set("failed", { error: result.code });
      noteError(d, P, shop, result.code);
      continue;
    }
    if (attempts >= attemptsAllowed) set("failed", { error: result.code });
    else
      set("pending", {
        error: result.code,
        next:
          Date.now() +
          Math.max(
            result.after ?? 0,
            Math.min(6 * 3600000, 60000 * 2 ** attempts),
          ),
      });
    noteError(d, P, shop, result.code);
    // The provider is throttling or unreachable. Leave the rest for later.
    return;
  }
  if (delivered)
    d.run(
      `UPDATE ${P}_account SET error=NULL,error_at=NULL WHERE shop=? AND status='connected'
       AND NOT EXISTS(SELECT 1 FROM ${P}_outbox WHERE shop=? AND state='failed')`,
      shop,
      shop,
    );
}

// Walk every open restock signup, a bounded number per pass, and start again
// from the beginning once an hour so that a consent recorded after the
// signup (double opt-in) is still picked up. Revisiting a row is free: the
// outbox dedupe key makes it a no-op. The walk covers the whole life of a
// request, so a waitlist that existed before the owner connected still gets
// its events. queueSubscribe applies its own, shorter, window.
export function scanSignups(ctx, P, visit) {
  const { d, shop } = ctx;
  const now = Date.now();
  const cursor = d.one(
    `SELECT cursor_created c,cursor_code code,wrapped FROM ${P}_account WHERE shop=?`,
    shop,
  );
  if (!cursor) return;
  const rows = d.all(
    `SELECT a.id,a.recipient,a.email,a.code,a.created,i.title,i.url,i.product_gid,i.eta
     FROM alerts a JOIN items i USING(shop,id)
     WHERE a.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.email<>'' AND a.created>?
       AND (a.created>? OR (a.created=? AND a.code>?))
     ORDER BY a.created,a.code LIMIT 100`,
    shop,
    now - alertLife,
    cursor.c,
    cursor.c,
    cursor.code,
  );
  for (const row of rows) visit(row);
  const last = rows.at(-1);
  if (rows.length === 100)
    d.run(
      `UPDATE ${P}_account SET cursor_created=?,cursor_code=? WHERE shop=?`,
      last.created,
      last.code,
      shop,
    );
  else if (now - cursor.wrapped >= 3600000)
    d.run(
      `UPDATE ${P}_account SET cursor_created=0,cursor_code='',wrapped=? WHERE shop=?`,
      now,
      shop,
    );
  else if (last)
    d.run(
      `UPDATE ${P}_account SET cursor_created=?,cursor_code=? WHERE shop=?`,
      last.created,
      last.code,
      shop,
    );
}

// Only a buyer with a marketing consent record reaches a list, and only for
// a signup from the last 30 days.
export function queueSubscribe(ctx, P, acct, row) {
  const { d, v, shop } = ctx;
  if (!acct.list_id) return false;
  if (!(row.created > Date.now() - signupWindow)) return false;
  const consent = marketingConsent(d, shop, row.recipient);
  if (!consent) return false;
  const dedupe = digest(["subscribe", acct.list_id, row.recipient, consent.at]);
  if (
    d.one(`SELECT 1 FROM ${P}_outbox WHERE shop=? AND dedupe=?`, shop, dedupe)
  )
    return false;
  return enqueue(d, v, P, shop, {
    kind: "subscribe",
    dedupe,
    recipient: row.recipient,
    // Ties the row to the request, so it goes when the request is removed.
    alertCode: row.code,
    at: consent.at,
    payload: {
      email: v.open(shop, row.email),
      list: acct.list_id,
      consentedAt: consent.at,
      source: consent.source,
      settings: acct.settings,
    },
  });
}

function boundedDelete(d, sql, ...args) {
  return d.run(sql, ...args).changes === 500;
}
export function expireMarketing(d, P, shop, now, consentKinds = ["subscribe"]) {
  let more = false;
  const old = (condition) =>
    `DELETE FROM ${P}_outbox WHERE shop=? AND seq IN (
       SELECT seq FROM ${P}_outbox WHERE shop=? AND ${condition} LIMIT 500)`;
  if (
    boundedDelete(
      d,
      // The marker of an open request is kept while the scanner can still
      // visit that request, or the same consent or event would be queued again.
      old(
        "state='done' AND updated<=? AND (alert_code IS NULL OR NOT EXISTS(SELECT 1 FROM alerts a WHERE a.shop=? AND a.code=alert_code AND a.sent IS NULL AND a.attempt<7))",
      ),
      shop,
      shop,
      now - markerLife,
      shop,
    )
  )
    more = true;
  // Unsent work for a request that no longer exists (see dropOrphans).
  if (
    boundedDelete(
      d,
      old(
        "state<>'done' AND alert_code IS NOT NULL AND NOT EXISTS(SELECT 1 FROM alerts a WHERE a.shop=? AND a.code=alert_code)",
      ),
      shop,
      shop,
      shop,
    )
  )
    more = true;
  // Unsent work for a buyer who has withdrawn consent since it was queued.
  if (dropUnconsented(d, P, shop, consentKinds)) more = true;
  if (
    boundedDelete(
      d,
      old("state IN('pending','sending','failed') AND created<=?"),
      shop,
      shop,
      now - queueLife,
    )
  )
    more = true;
  // A held event belongs to one open restock request and goes with it.
  if (
    boundedDelete(
      d,
      old(
        "state='held' AND (created<=? OR NOT EXISTS(SELECT 1 FROM alerts a WHERE a.shop=? AND a.code=alert_code AND (a.sent IS NOT NULL OR a.attempt<7)))",
      ),
      shop,
      shop,
      now - heldLife,
      shop,
    )
  )
    more = true;
  return more;
}

const queueCounts = (d, P, shop) => {
  const counts = { held: 0, pending: 0, done: 0, failed: 0 };
  for (const { state, n } of d.all(
    `SELECT state,count(*) n FROM ${P}_outbox WHERE shop=? GROUP BY state`,
    shop,
  ))
    counts[state === "sending" ? "pending" : state] += n;
  return counts;
};

// Build one feature from a provider adapter:
//   provider.credentials        zod shape of the connect form
//   provider.verify(c, env)     -> { ok:true, label } | { ok:false, reason }
//   provider.lists(c, env)      -> { ok:true, lists:[{id,name}] } | { ok:false, reason }
//   provider.list(c, env, id)   -> { ok:true, list:{id,name} } | { ok:false, reason }
//   provider.listId             zod schema of a list identifier
//   provider.deliver(c, env, { kind, at, payload }) -> a request() result
// extra adds provider-specific settings, hooks, actions and webhooks.
// extra.consentKinds(ctx) names further row kinds that need consent to send.
export function marketingFeature({ name, flag, provider, extra = {} }) {
  const P = name;
  const act = (suffix) => name + suffix;
  const settingsShape = extra.settings ?? {};
  const defaults = extra.defaults ?? {};
  const connectInput = z.strictObject({
    action: z.literal(act("Connect")),
    ...provider.credentials,
  });
  const saveInput = z.strictObject({
    action: z.literal(act("Save")),
    listId: provider.listId.nullable().optional(),
    ...settingsShape,
  });
  const only = (suffix) => z.strictObject({ action: z.literal(act(suffix)) });
  const stored = (ctx) => account(ctx.d, ctx.v, P, ctx.shop);
  const consentKinds = (ctx) => [
    "subscribe",
    ...(extra.consentKinds?.(ctx) ?? []),
  ];
  const reason = (result) => ({
    ok: false,
    reason:
      result.reason ??
      (result.kind === "auth" ? "invalid_key" : "provider_unavailable"),
  });

  return {
    name,
    flag,
    migrate(db) {
      migrateMarketing(db, P);
      extra.migrate?.(db);
    },
    actions: {
      [act("Connect")]: {
        owner: true,
        async handler(ctx) {
          const { action: _, ...credentials } = connectInput.parse(ctx.body);
          const check = await provider.verify(credentials, ctx.env);
          if (!check.ok) return reason(check);
          // A new key may belong to another account, so the list choice
          // does not survive. Work already queued for the old one is dropped.
          // The markers of finished syncs stay: a routine key rotation must
          // not subscribe again somebody who has since unsubscribed at the
          // provider. The marker's key includes the list, so it cannot hide
          // a buyer from a different list.
          ctx.d.atomic(() => {
            ctx.d.run(
              `DELETE FROM ${P}_outbox WHERE shop=? AND state<>'done'`,
              ctx.shop,
            );
            ctx.d.run(
              `INSERT INTO ${P}_account(shop,secret,label,settings,connected) VALUES(?,?,?,?,?)
               ON CONFLICT(shop) DO UPDATE SET secret=excluded.secret,label=excluded.label,
                 list_id=NULL,list_name=NULL,status='connected',error=NULL,error_at=NULL,
                 connected=excluded.connected,cursor_created=0,cursor_code='',wrapped=0`,
              ctx.shop,
              ctx.v.seal(ctx.shop, credentials),
              String(check.label ?? "").slice(0, 120),
              JSON.stringify(defaults),
              Date.now(),
            );
          });
          return { ok: true };
        },
      },
      [act("Disconnect")]: {
        owner: true,
        handler(ctx) {
          only("Disconnect").parse(ctx.body);
          ctx.d.atomic(() => {
            // Markers stay (see Connect) and expire on their own schedule.
            ctx.d.run(
              `DELETE FROM ${P}_outbox WHERE shop=? AND state<>'done'`,
              ctx.shop,
            );
            ctx.d.run(`DELETE FROM ${P}_account WHERE shop=?`, ctx.shop);
            extra.disconnect?.(ctx);
          });
          return { ok: true };
        },
      },
      [act("Lists")]: {
        owner: true,
        async handler(ctx) {
          only("Lists").parse(ctx.body);
          const acct = stored(ctx);
          if (!acct) return { ok: false, reason: "not_connected" };
          const result = await provider.lists(acct.credentials, ctx.env);
          if (!result.ok) {
            if (result.kind === "auth")
              noteError(ctx.d, P, ctx.shop, "auth", "error");
            return reason(result);
          }
          return {
            ok: true,
            lists: result.lists,
            freeText: Boolean(result.freeText),
          };
        },
      },
      [act("Save")]: {
        owner: true,
        async handler(ctx) {
          const { action: _, listId, ...changes } = saveInput.parse(ctx.body);
          const acct = stored(ctx);
          if (!acct) return { ok: false, reason: "not_connected" };
          const settings = { ...defaults, ...acct.settings, ...changes };
          const refused = extra.validate?.(ctx, settings);
          if (refused) return { ok: false, reason: refused };
          let list = { id: acct.list_id, name: acct.list_name };
          if (listId === null) list = { id: null, name: null };
          else if (listId !== undefined && listId !== acct.list_id) {
            // The name comes from the provider, never from the request.
            const found = await provider.list(
              acct.credentials,
              ctx.env,
              listId,
            );
            if (!found.ok) return reason(found);
            list = found.list;
          }
          ctx.d.run(
            `UPDATE ${P}_account SET list_id=?,list_name=?,settings=?,cursor_created=0,cursor_code='' WHERE shop=?`,
            list.id,
            list.name === null ? null : String(list.name).slice(0, 200),
            JSON.stringify(settings),
            ctx.shop,
          );
          return { ok: true };
        },
      },
      // The owner's "try again" for everything in the visible error state.
      [act("Retry")]: {
        owner: true,
        handler(ctx) {
          only("Retry").parse(ctx.body);
          // Never put back in the queue what may no longer be sent: the
          // request was removed, or the buyer withdrew consent.
          dropOrphans(ctx.d, P, ctx.shop);
          dropUnconsented(ctx.d, P, ctx.shop, consentKinds(ctx), Infinity);
          const { changes } = ctx.d.run(
            `UPDATE ${P}_outbox SET state='pending',attempts=0,next_at=0,error=NULL,updated=?
             WHERE shop=? AND state='failed' AND payload IS NOT NULL`,
            Date.now(),
            ctx.shop,
          );
          ctx.d.run(
            `UPDATE ${P}_account SET error=NULL,error_at=NULL WHERE shop=? AND status='connected'`,
            ctx.shop,
          );
          return { ok: true, retried: changes };
        },
      },
      ...(extra.actions ?? {}),
    },
    ...(extra.webhooks ? { webhooks: extra.webhooks } : {}),
    load(ctx) {
      const row = ctx.d.one(
        `SELECT label,list_id,list_name,settings,status,error,error_at FROM ${P}_account WHERE shop=?`,
        ctx.shop,
      );
      const view = { owner: Boolean(ctx.staff.owner), connected: Boolean(row) };
      // Connection details are the owner's business only.
      if (!row || !ctx.staff.owner) return view;
      let settings = {};
      try {
        settings = JSON.parse(row.settings);
      } catch {
        // Defaults below.
      }
      return {
        ...view,
        label: row.label,
        status: row.status,
        error: row.error,
        errorAt: row.error_at,
        list: row.list_id ? { id: row.list_id, name: row.list_name } : null,
        settings: { ...defaults, ...settings },
        queue: queueCounts(ctx.d, P, ctx.shop),
        consentReady: Boolean(
          ctx.d.one(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='marketing_consent'",
          ),
        ),
        ...(extra.view?.(ctx) ?? {}),
      };
    },
    async tick(ctx) {
      const acct = stored(ctx);
      if (!acct) return;
      let opened = false;
      scanSignups(ctx, P, (row) => {
        if (queueSubscribe(ctx, P, acct, row)) opened = true;
        if (extra.signup?.(ctx, acct, row)) opened = true;
      });
      if (opened) ctx.v.audit(ctx.shop, "marketing_sync");
      await extra.tick?.(ctx, acct);
      await drain(ctx, P, provider, { consentKinds: consentKinds(ctx) });
    },
    expire(ctx) {
      let more = expireMarketing(
        ctx.d,
        P,
        ctx.shop,
        ctx.now,
        consentKinds(ctx),
      );
      if (extra.expire?.(ctx) === true) more = true;
      return more;
    },
    erase: {
      // customers/redact: everything queued for, or remembered about, this
      // buyer. The stores cascade covers uninstall and shop/redact.
      customer(ctx, payload) {
        const email = payload?.customer?.email;
        if (typeof email === "string" && email.trim())
          ctx.d.run(
            `DELETE FROM ${P}_outbox WHERE shop=? AND recipient=?`,
            ctx.shop,
            recipientOf(ctx.env, ctx.shop, email),
          );
        extra.eraseCustomer?.(ctx, payload);
      },
      order(ctx, orderId) {
        ctx.d.run(
          `DELETE FROM ${P}_outbox WHERE shop=? AND order_id=?`,
          ctx.shop,
          String(orderId),
        );
        extra.eraseOrder?.(ctx, String(orderId));
      },
    },
    panel: "panel.html",
  };
}
