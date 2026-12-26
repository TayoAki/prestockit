// Server-side waiting list import. The built-in migration panel only checks
// a CSV in the browser. This feature enrols the checked rows as restock
// requests, a chunk at a time (the admin body limit is 4 kB).
//
// Every enrolled row keeps its consent provenance: the original request
// source, the original opt-in time, and the batch and line it came from.
// A request keeps its original opt-in time as its age, so the 90-day
// lifetime of a request still counts from the buyer's own opt-in.
//
// Withdrawals are respected in two ways. A row whose status is not "waiting"
// is rejected. And once an imported request has been removed (withdrawn by
// the buyer, stopped, completed or expired) the same opt-in can never enrol
// that buyer again: only a newer opt-in can.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";
import { rememberLocale, waitlistEnabled } from "../../mail.js";
import {
  confirmationNeeded,
  holdSignupRow,
  signupPolicy,
} from "../signup/core.js";
import { rememberMarket, signupGate } from "../markets/gate.js";

const day = 86400000;
const lifetime = 90 * day;
export const maxRows = 5000;
// The same list as the browser check in migration-admin.html.
export const sources = [
  "restock_form",
  "product_page",
  "back_in_stock_form",
  "notify_me_form",
  "klaviyo_back_in_stock",
];
export const reasons = [
  "email",
  "variant",
  "variant_unknown",
  "in_stock",
  "waitlist_off",
  "market_closed",
  "no_consent",
  "consent_time",
  "consent_expired",
  "source",
  "withdrawn",
  "not_waiting",
  "quantity",
  "suppressed",
  "duplicate_in_file",
  "already_registered",
  "already_notified",
  "already_imported",
  "line_reused",
  "confirmation_sent",
  "confirmation_pending",
  "confirmation_busy",
];

// Whether the shop's double opt-in rule (features/signup) applies. A file
// carries no country a buyer vouched for, so "EU buyers" counts like
// "everyone": an import is never a way around confirmation. A rule that
// cannot be read counts as "confirm".
export function confirmRequired(d, env, shop) {
  if (env.FEATURE_SIGNUP !== "1") return false;
  try {
    return confirmationNeeded(signupPolicy(d, env, shop), undefined);
  } catch {
    return true;
  }
}

const batchId = z.uuid();
const beginInput = z.strictObject({
  action: z.literal("waitlistImportBegin"),
  origin: z.enum(["standard_csv", "klaviyo", "other_app"]),
  rows: z.int().min(1).max(maxRows),
  // The merchant states that every row is an original one-time restock
  // email request and that the evidence stays with the original provider.
  attest: z.literal(true),
});
const rowInput = z.strictObject({
  line: z.int().min(1).max(1000000),
  email: z.string().max(320),
  variant: z.string().max(80),
  optIn: z.boolean(),
  optInAt: z.string().max(40),
  source: z.string().max(60),
  status: z.string().max(40).optional(),
  locale: z.string().max(35).optional(),
  quantity: z.number().optional(),
  // Optional "country" column: the buyer's two-letter country as the
  // original provider recorded it. Only the store's market signup rule
  // reads it (features/markets).
  country: z.string().max(8).optional(),
});
const rowsInput = z.strictObject({
  action: z.literal("waitlistImportRows"),
  batch: batchId,
  rows: z.array(rowInput).min(1).max(50),
});
const statusInput = z.strictObject({
  action: z.enum(["waitlistImportStatus", "waitlistImportFinish"]),
  batch: batchId,
  after: z.int().min(0).max(1000000).default(0),
});

const calendar = z.iso.datetime({ offset: true });
const instant =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const word = (value) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

// Checks that need no database. Returns { reason } or the cleaned values.
export function checkRow(row, now = Date.now()) {
  const email = z.email().max(254).safeParse(row.email.trim());
  if (!email.success) return { reason: "email" };
  const id = /^(?:gid:\/\/shopify\/ProductVariant\/)?([1-9]\d{0,23})$/.exec(
    row.variant.trim(),
  )?.[1];
  if (!id) return { reason: "variant" };
  const status = word(row.status ?? "");
  if (/withdr|unsub|opt_?out|remov|cancel|revok|delet/.test(status))
    return { reason: "withdrawn" };
  if (!["", "pending", "waiting"].includes(status))
    return { reason: "not_waiting" };
  if (row.optIn !== true) return { reason: "no_consent" };
  const text = row.optInAt.trim();
  const at =
    instant.test(text) && calendar.safeParse(text).success
      ? Date.parse(text)
      : NaN;
  if (!Number.isFinite(at) || at > now + 300000)
    return { reason: "consent_time" };
  if (at <= now - lifetime) return { reason: "consent_expired" };
  const source = word(row.source);
  if (!sources.includes(source)) return { reason: "source" };
  if (
    row.quantity !== undefined &&
    !(Number.isInteger(row.quantity) && row.quantity >= 1 && row.quantity <= 10)
  )
    return { reason: "quantity" };
  return {
    email: email.data,
    id,
    at,
    source,
    quantity: row.quantity,
    locale: row.locale,
  };
}

function openBatch(ctx, batch) {
  const row = ctx.d.one(
    "SELECT * FROM waitlist_import_batches WHERE shop=? AND batch=?",
    ctx.shop,
    batch,
  );
  if (!row) ctx.fail("batch_unknown", 404);
  return row;
}

// One row, inside the caller's transaction. Returns the outcome word.
function enrol(ctx, batch, row, now) {
  const { d, v, shop, env } = ctx;
  const checked = checkRow(row, now);
  if (checked.reason) return checked.reason;
  const { email, id, at, source } = checked;
  const item = d.one(
    "SELECT stock,url FROM items WHERE shop=? AND id=?",
    shop,
    id,
  );
  if (!item || !item.url) return "variant_unknown";
  if (!Number.isInteger(item.stock) || item.stock > 0) return "in_stock";
  if (!waitlistEnabled(d, shop, id)) return "waitlist_off";
  // The store's market signup rule (features/markets): a row whose market
  // takes no signups is skipped and reported, and so is a row without a
  // country once the store restricts signups by market. The answer depends
  // on the row's country only, never on the address.
  const market = signupGate(d, env, shop, row.country?.trim() || undefined);
  if (!market.ok) return "market_closed";
  const recipient = recipientDigest(env.DATA_KEY, shop, email);
  // The same rule as a storefront signup: an address that hard-bounced or
  // complained in the retained window receives nothing more.
  if (
    d.one(
      `SELECT 1 FROM alerts a JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
       WHERE a.shop=? AND a.recipient=? AND a.sent>?
       AND j.state IN ('bounced','complained','suppressed') LIMIT 1`,
      shop,
      recipient,
      now - 30 * day,
    )
  )
    return "suppressed";
  const seen = d.one(
    "SELECT * FROM waitlist_import_seen WHERE shop=? AND id=? AND recipient=?",
    shop,
    id,
    recipient,
  );
  const existing = d.one(
    "SELECT sent,attempt,created FROM alerts WHERE shop=? AND id=? AND recipient=?",
    shop,
    id,
    recipient,
  );
  if (existing) {
    if (
      existing.sent != null ||
      existing.attempt >= 7 ||
      existing.created <= now - lifetime
    )
      return "already_notified";
    return seen?.batch === batch ? "duplicate_in_file" : "already_registered";
  }
  // The request this opt-in created is gone. Whatever removed it (the buyer,
  // the owner, a delivery or its expiry) outranks the same or an older
  // opt-in, so only consent given after the removal can enrol again.
  if (
    seen &&
    at <= Math.max(seen.gone_at ?? seen.imported_at, seen.opted_in_at)
  )
    return "already_imported";
  if (confirmRequired(d, env, shop)) {
    // Double opt-in. Nothing becomes a request until the buyer opens the
    // signed link, which the signup feature mails from its worker. The
    // opt-in is marked as used, so importing the file again sends nothing.
    if (
      d.one(
        "SELECT 1 FROM signup_pending WHERE shop=? AND created>? LIMIT 1 OFFSET 499",
        shop,
        now - 3600000,
      )
    )
      return "confirmation_busy";
    const held = holdSignupRow(
      d,
      v,
      shop,
      {
        id,
        recipient,
        email,
        locale: checked.locale,
        units: checked.quantity,
        market: market.market,
      },
      now,
    );
    if (!held) return "confirmation_pending";
    d.run(
      `INSERT INTO waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at,gone_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(shop,id,recipient) DO UPDATE SET opted_in_at=excluded.opted_in_at,
         batch=excluded.batch,imported_at=excluded.imported_at,gone_at=excluded.gone_at`,
      shop,
      id,
      recipient,
      at,
      batch,
      now,
      now,
    );
    return "confirmation_sent";
  }
  const code = "v2-" + randomUUID();
  d.run(
    "INSERT INTO alerts(shop,id,recipient,email,code,created) VALUES(?,?,?,?,?,?)",
    shop,
    id,
    recipient,
    v.seal(shop, email),
    code,
    at,
  );
  d.run(
    `INSERT INTO waitlist_import_provenance(shop,code,source,opted_in_at,batch,line,imported_at)
     VALUES(?,?,?,?,?,?,?)`,
    shop,
    code,
    source,
    at,
    batch,
    row.line,
    now,
  );
  d.run(
    `INSERT INTO waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at,gone_at)
     VALUES(?,?,?,?,?,?,NULL)
     ON CONFLICT(shop,id,recipient) DO UPDATE SET opted_in_at=excluded.opted_in_at,
       batch=excluded.batch,imported_at=excluded.imported_at,gone_at=NULL`,
    shop,
    id,
    recipient,
    at,
    batch,
    now,
  );
  if (checked.quantity !== undefined)
    d.run(
      "INSERT INTO alert_quantities(code,units) VALUES(?,?)",
      code,
      checked.quantity,
    );
  // The built-in signup records a language only with mail templates on.
  // With FEATURE_I18N the built-in messages use it as well.
  if (env.MAIL_TEMPLATES === "1" || env.FEATURE_I18N === "1")
    rememberLocale(d, shop, code, checked.locale);
  rememberMarket(d, env, shop, { code, market: market.market, since: now });
  return "imported";
}

function begin(ctx) {
  const input = beginInput.parse(ctx.body);
  const batch = randomUUID();
  ctx.v.audit(ctx.shop, "waitlist_import_begin", ctx.subject);
  ctx.d.run(
    `INSERT INTO waitlist_import_batches(shop,batch,created,origin,declared)
     VALUES(?,?,?,?,?)`,
    ctx.shop,
    batch,
    Date.now(),
    input.origin,
    input.rows,
  );
  return { batch, maxRows, chunk: 50 };
}

function rows(ctx) {
  const input = rowsInput.parse(ctx.body);
  const { d, shop } = ctx;
  const now = Date.now();
  const batch = openBatch(ctx, input.batch);
  if (batch.finished) ctx.fail("batch_closed", 409);
  if (batch.created <= now - day) ctx.fail("batch_expired", 409);
  ctx.v.audit(shop, "waitlist_import_rows", ctx.subject);
  const results = [];
  d.atomic(() => {
    let used = d.one(
      "SELECT count(*) n FROM waitlist_import_rows WHERE shop=? AND batch=?",
      shop,
      input.batch,
    ).n;
    for (const row of input.rows) {
      // A keyed digest of the row, so a retried chunk is recognised without
      // keeping the address of a rejected row.
      const tag = ctx.token.sign([
        "row",
        shop,
        input.batch,
        row.line,
        row.email.trim().toLowerCase(),
        row.variant.trim(),
        row.optIn,
        row.optInAt.trim(),
        row.source.trim(),
        row.status ?? "",
        // Keep retries of old rows without either optional field compatible.
        ...(row.quantity !== undefined || row.locale !== undefined
          ? [row.quantity ?? null, row.locale ?? null]
          : []),
      ]);
      const prior = d.one(
        "SELECT outcome,row_tag FROM waitlist_import_rows WHERE shop=? AND batch=? AND line=?",
        shop,
        input.batch,
        row.line,
      );
      // A repeated chunk reports what happened the first time. It never
      // enrols twice and never turns an import into a duplicate.
      if (prior) {
        results.push({
          line: row.line,
          outcome: prior.row_tag === tag ? prior.outcome : "line_reused",
        });
        continue;
      }
      if (used >= maxRows || used >= batch.declared) {
        results.push({ line: row.line, outcome: "batch_full" });
        continue;
      }
      const outcome = enrol(ctx, input.batch, row, now);
      d.run(
        "INSERT INTO waitlist_import_rows(shop,batch,line,outcome,row_tag) VALUES(?,?,?,?,?)",
        shop,
        input.batch,
        row.line,
        outcome,
        tag,
      );
      used++;
      results.push({ line: row.line, outcome });
    }
  });
  return { results };
}

function summary(ctx, batch, after) {
  const counts = ctx.d.all(
    `SELECT outcome,count(*) n FROM waitlist_import_rows
     WHERE shop=? AND batch=? GROUP BY outcome`,
    ctx.shop,
    batch.batch,
  );
  const imported = counts.find((c) => c.outcome === "imported")?.n ?? 0;
  const confirming =
    counts.find((c) => c.outcome === "confirmation_sent")?.n ?? 0;
  const rejects = ctx.d.all(
    `SELECT line,outcome reason FROM waitlist_import_rows
     WHERE shop=? AND batch=? AND outcome NOT IN ('imported','confirmation_sent') AND line>?
     ORDER BY line LIMIT 101`,
    ctx.shop,
    batch.batch,
    after,
  );
  return {
    batch: batch.batch,
    origin: batch.origin,
    created: batch.created,
    finished: batch.finished ?? null,
    declared: batch.declared,
    imported,
    // Held for the buyer's own confirmation: neither enrolled nor rejected.
    confirming,
    rejected: counts.reduce((sum, c) => sum + c.n, 0) - imported - confirming,
    reasons: Object.fromEntries(
      counts
        .filter(
          (c) => c.outcome !== "imported" && c.outcome !== "confirmation_sent",
        )
        .map((c) => [c.outcome, c.n]),
    ),
    rejects: rejects.slice(0, 100),
    next: rejects.length > 100 ? rejects[99].line : null,
  };
}
function status(ctx) {
  const input = statusInput.parse(ctx.body);
  const batch = openBatch(ctx, input.batch);
  if (input.action === "waitlistImportFinish" && !batch.finished) {
    batch.finished = Date.now();
    ctx.d.run(
      "UPDATE waitlist_import_batches SET finished=? WHERE shop=? AND batch=? AND finished IS NULL",
      batch.finished,
      ctx.shop,
      batch.batch,
    );
  }
  return summary(ctx, batch, input.after);
}

export default {
  name: "waitlist-import",
  flag: "FEATURE_WAITLIST_IMPORT",
  migrate(db, { enabled = false } = {}) {
    // One row: is the feature switched on in this process. The trigger on
    // the built-in alerts table reads it, so that with the flag off a
    // deleted alert leaves nothing new behind.
    db.exec(`
      CREATE TABLE IF NOT EXISTS waitlist_import_active(
        slot INTEGER PRIMARY KEY CHECK(slot=1),active INTEGER NOT NULL);
      INSERT INTO waitlist_import_active(slot,active) VALUES(1,${enabled ? 1 : 0})
      ON CONFLICT(slot) DO UPDATE SET active=excluded.active;
    `);
    // A subscriber correction removes the request for the old variant.
    // An older CSV must not re-create that request after the move.
    const rememberRemoval = `
        UPDATE waitlist_import_seen SET gone_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE shop=old.shop AND id=old.id AND recipient=old.recipient;
        INSERT OR IGNORE INTO waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at,gone_at)
        SELECT old.shop,old.id,old.recipient,old.created,'',CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER)
        FROM stores WHERE shop=old.shop AND old.recipient IS NOT NULL
        AND old.created>CAST(unixepoch('subsec')*1000 AS INTEGER)-${lifetime}
        AND EXISTS(SELECT 1 FROM waitlist_import_active WHERE active=1);
    `;
    db.exec(`
      CREATE TABLE IF NOT EXISTS waitlist_import_batches(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        batch TEXT NOT NULL,created INTEGER NOT NULL,finished INTEGER,
        origin TEXT NOT NULL,declared INTEGER NOT NULL,
        PRIMARY KEY(shop,batch));
      CREATE INDEX IF NOT EXISTS waitlist_import_age ON waitlist_import_batches(shop,created);
      -- One line per processed row: a line number and an outcome. No address.
      CREATE TABLE IF NOT EXISTS waitlist_import_rows(
        shop TEXT NOT NULL,batch TEXT NOT NULL,line INTEGER NOT NULL,
        outcome TEXT NOT NULL,row_tag TEXT NOT NULL,
        PRIMARY KEY(shop,batch,line),
        FOREIGN KEY(shop,batch) REFERENCES waitlist_import_batches(shop,batch) ON DELETE CASCADE);
      -- Consent provenance lives and dies with the request it belongs to.
      CREATE TABLE IF NOT EXISTS waitlist_import_provenance(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        code TEXT PRIMARY KEY NOT NULL REFERENCES alerts(code) ON DELETE CASCADE ON UPDATE CASCADE,
        source TEXT NOT NULL,opted_in_at INTEGER NOT NULL,
        batch TEXT NOT NULL,line INTEGER NOT NULL,imported_at INTEGER NOT NULL);
      -- Which opt-in was already used for a buyer and variant, as a keyed
      -- hash only, so that a removed request is not enrolled again. A row
      -- with an empty batch remembers a removed request that was not imported.
      CREATE TABLE IF NOT EXISTS waitlist_import_seen(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        id TEXT NOT NULL,recipient TEXT NOT NULL,opted_in_at INTEGER NOT NULL,
        batch TEXT NOT NULL,imported_at INTEGER NOT NULL,gone_at INTEGER,
        PRIMARY KEY(shop,id,recipient));
      CREATE INDEX IF NOT EXISTS waitlist_import_person ON waitlist_import_seen(shop,recipient);
      -- A new signup by the buyer replaces the imported consent record.
      CREATE TRIGGER IF NOT EXISTS waitlist_import_rotate BEFORE UPDATE OF code ON alerts
      WHEN old.code IS NOT new.code BEGIN
        DELETE FROM waitlist_import_provenance WHERE code=old.code;
      END;
      -- Remember when a request went away, whatever removed it (the buyer,
      -- the owner, a delivery or its expiry) and whether or not an import
      -- created it: a buyer who signed up on the storefront and withdrew
      -- must not be enrolled again by an older opt-in in a CSV. Only a
      -- request whose opt-in could still be imported (90 days) is remembered,
      -- as the same keyed hash, with an empty batch, and only while the
      -- feature is switched on: with the flag off a deleted alert is simply
      -- deleted, as without this feature. A row that an import already
      -- wrote is still marked gone either way. On uninstall the store
      -- row is checked so that nothing is written for a shop being purged.
      DROP TRIGGER IF EXISTS waitlist_import_gone;
      CREATE TRIGGER waitlist_import_gone BEFORE DELETE ON alerts BEGIN
        ${rememberRemoval}
      END;
      DROP TRIGGER IF EXISTS waitlist_import_moved;
      CREATE TRIGGER waitlist_import_moved BEFORE UPDATE OF id ON alerts
      WHEN old.id IS NOT new.id BEGIN
        ${rememberRemoval}
      END;
    `);
  },
  actions: {
    // Enrolling buyers is for the verified store owner, like reading them.
    waitlistImportBegin: { owner: true, handler: begin },
    waitlistImportRows: { owner: true, handler: rows },
    waitlistImportFinish: { owner: true, handler: status },
    waitlistImportStatus: { owner: true, canEdit: false, handler: status },
  },
  erase: {
    // The built-in erasure has removed the requests, and with them the
    // provenance rows. Remove the keyed hash that remembers the opt-in.
    customer(ctx, payload) {
      const email = payload?.customer?.email;
      if (typeof email !== "string" || !email) return;
      ctx.d.run(
        "DELETE FROM waitlist_import_seen WHERE shop=? AND recipient=?",
        ctx.shop,
        recipientDigest(ctx.env.DATA_KEY, ctx.shop, email),
      );
    },
  },
  expire(ctx) {
    const { d, shop, now } = ctx;
    // Batch summaries and reject lists: 30 days.
    const batches = d.run(
      `DELETE FROM waitlist_import_batches WHERE shop=? AND batch IN (
        SELECT batch FROM waitlist_import_batches WHERE shop=? AND created<=? LIMIT 20)`,
      shop,
      shop,
      now - 30 * day,
    ).changes;
    // An opt-in older than 90 days cannot be imported at all, so the memory
    // of a removed request is not needed for longer than that.
    const seen = d.run(
      `DELETE FROM waitlist_import_seen WHERE rowid IN (
        SELECT s.rowid FROM waitlist_import_seen s WHERE s.shop=?
        AND coalesce(s.gone_at,s.imported_at)<=?
        AND NOT EXISTS(SELECT 1 FROM alerts a WHERE a.shop=s.shop AND a.id=s.id
          AND a.recipient=s.recipient) LIMIT 500)`,
      shop,
      now - lifetime,
    ).changes;
    return batches === 20 || seen === 500;
  },
  load(ctx) {
    const owner = Boolean(ctx.staff.owner);
    if (!owner) return { owner };
    const last = ctx.d.one(
      `SELECT batch FROM waitlist_import_batches WHERE shop=?
       ORDER BY created DESC LIMIT 1`,
      ctx.shop,
    );
    return {
      owner,
      canEdit: Boolean(ctx.staff.canEdit),
      // Shown before the upload: every row will get a confirmation email.
      confirm: confirmRequired(ctx.d, ctx.env, ctx.shop),
      maxRows,
      sources,
      last: last?.batch ?? null,
    };
  },
  panel: "panel.html",
};
