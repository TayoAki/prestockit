// AI-assisted setup (parity row 11). The merchant describes an offer in plain
// words; the app asks Claude for a draft of the offer name, storefront notes,
// email wording and a few proposed settings, in the languages the merchant
// picked. See model.js for exactly what is sent.
//
// Safety properties, each covered by a test:
//   - Nothing is published by this feature. A draft is a row in assist_drafts
//     that only the merchant's explicit assistConfirm marks as confirmed, at
//     the exact revision they reviewed. Applying confirmed wording to a mail
//     template or the theme block stays a separate, deliberate merchant step
//     through the existing editors.
//   - The model has no tools and receives no shop, catalog, order or buyer
//     data. A description that contains an email address or a phone number
//     is refused before any request is made.
//   - Every model reply is validated against the limits of the fields it is
//     meant for (schema.js). A reply that does not fit is discarded whole.
//   - Per-shop hourly and daily limits are recorded before the request, so a
//     failing provider cannot be retried without bound.
//   - A retry with the same requestId returns the stored draft and makes no
//     second request.
//   - The model call never runs inside the per-shop lock. assistDraft records
//     the attempt and a pending job, starts the request detached and answers
//     at once; the panel polls assistStatus. The worker pass and the privacy
//     webhooks, which take the same lock, are therefore never held up by a
//     slow provider.
//
// Direct application (apply.js): after confirmation the merchant can apply
// the offer name and ship date to a variant's offer draft, and the storefront
// notes and button labels to the app-owned wording the Preorder block reads.
// Each shows a before/after comparison first, needs its own click, and keeps
// an undo of the previous values. Email wording is saved as a template draft
// through the existing mailTemplate action. Still manual:
//   - The proposed block settings (cart reminder, terms box, selector,
//     message style) are behaviour, not wording, and stay in the theme
//     editor.
//   - Owner: the languages are the app's three (en, fr, es) picked by
//     checkbox. Offering the shop's published locales needs the read_locales
//     access scope.
//
// No buyer or order data is stored, so there is no customer or order erase
// hook. Rows cascade with the stores row; erase.shop also deletes them
// directly, and expire enforces the retention periods below.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  apply,
  migrateApply,
  preview,
  reconcileWording,
  undo,
  wordingView,
} from "./apply.js";
import { draftWithModel, timeoutMs } from "./model.js";
import {
  LIMITS,
  acceptKit,
  buttonsPart,
  kit as kitSchema,
  locale,
  locales,
  mailPart,
  offerPart,
  phoneLike,
  settingsPart,
  storefrontCopy,
} from "./schema.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const DRAFT_DAYS = 7; // an unconfirmed draft
const CONFIRMED_DAYS = 180; // the confirmed kit, unless replaced sooner
const USAGE_DAYS = 2; // rate-limit bookkeeping
const OPEN_DRAFTS = 5;
// Requests in flight across all shops in this process.
const MAX_ACTIVE = 4;
// A pending job older than the request timeout plus this margin was lost
// (for example the process restarted) and is reported as a failure.
const STALE_MARGIN = 30000;

const id = z.uuid();
const revision = z.int().min(1).max(1000000);
const draftInput = z.strictObject({
  action: z.literal("assistDraft"),
  // Chosen by the panel once per press of Draft, and reused on a retry.
  requestId: id,
  prompt: z
    .string()
    .transform((s) => s.trim())
    .pipe(
      z
        .string()
        .min(8)
        .max(LIMITS.prompt)
        .refine((s) => Buffer.byteLength(s) <= LIMITS.promptBytes)
        .refine((s) => !/[\u0000-\u0008\u000B-\u001F\u007F]/u.test(s)),
    ),
  languages: locales,
  ui: locale.default("en"),
});
// One section per request keeps every body far below the 4 kB limit.
const edit = (section, values, localized) =>
  z.strictObject({
    action: z.literal("assistEdit"),
    id,
    revision,
    section: z.literal(section),
    ...(localized ? { locale } : {}),
    values,
  });
const editInput = z.discriminatedUnion("section", [
  edit("offer", offerPart),
  edit("settings", settingsPart),
  edit("buttons", buttonsPart),
  edit("storefront", storefrontCopy, true),
  edit("restock", mailPart, true),
  edit("delay", mailPart, true),
]);
const confirmInput = z.strictObject({
  action: z.literal("assistConfirm"),
  id,
  revision,
});
const statusInput = z.strictObject({
  action: z.literal("assistStatus"),
  requestId: id,
});
const discardInput = z.strictObject({
  action: z.literal("assistDiscard"),
  id,
});

function limit(value, fallback, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}
const today = (now) => new Date(now).toISOString().slice(0, 10);
const emailLike = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}/;

export function createAssist({
  // Resolved at call time so a test may also replace globalThis.fetch.
  transport = (url, init) => globalThis.fetch(url, init),
} = {}) {
  let active = 0;

  function quota(ctx) {
    const hourly = limit(ctx.env.ASSIST_HOURLY_LIMIT, 10, 1000);
    const daily = limit(ctx.env.ASSIST_DAILY_LIMIT, 30, 10000);
    const count = (since) =>
      ctx.d.one(
        "SELECT count(*) n, min(at) first FROM assist_usage WHERE shop=? AND at>?",
        ctx.shop,
        ctx.now - since,
      );
    const hour = count(HOUR);
    const day = count(DAY);
    const blocked = hour.n >= hourly || day.n >= daily;
    return {
      remaining: Math.max(0, Math.min(hourly - hour.n, daily - day.n)),
      // Seconds until the oldest counted request leaves the window.
      retryAfter: !blocked
        ? 0
        : Math.max(
            1,
            Math.ceil(
              ((day.n >= daily ? day.first + DAY : hour.first + HOUR) -
                ctx.now) /
                1000,
            ),
          ),
    };
  }

  // A job is live while its request can still be in flight.
  const live = (ctx, job) =>
    job?.state === "pending" &&
    ctx.now - job.at < timeoutMs(ctx.env) + STALE_MARGIN;
  const job = (ctx, request) =>
    ctx.d.one(
      "SELECT * FROM assist_jobs WHERE shop=? AND request=?",
      ctx.shop,
      request,
    );
  const stored = (ctx, request) =>
    ctx.d.one(
      "SELECT * FROM assist_drafts WHERE shop=? AND request=?",
      ctx.shop,
      request,
    );

  // Runs detached, outside the per-shop lock and after the action answered.
  // It never throws. Each write is one synchronous transaction, and it is
  // dropped unless this attempt is still the one the shop is waiting for:
  // an uninstall removes the job row, and a newer attempt replaces it.
  async function settle({ env, d, v, shop }, input, attempt, day) {
    let result;
    try {
      result = await draftWithModel(
        env,
        {
          prompt: input.prompt,
          languages: input.languages,
          ui: input.ui,
          today: day,
        },
        transport,
      );
    } catch {
      result = { ok: false, reason: "busy" };
    } finally {
      active--;
    }
    try {
      const accepted = result.ok
        ? acceptKit(result.value, input.languages, day)
        : null;
      const reason = accepted
        ? "drafted"
        : result.ok
          ? "invalid_output"
          : result.reason;
      const now = Date.now();
      d.atomic(() => {
        d.run(
          "UPDATE assist_usage SET outcome=? WHERE shop=? AND id=?",
          reason,
          shop,
          attempt,
        );
        const awaited = d.one(
          "SELECT 1 FROM assist_jobs WHERE shop=? AND request=? AND attempt=? AND state='pending'",
          shop,
          input.requestId,
          attempt,
        );
        if (!awaited) return;
        if (!accepted) {
          d.run(
            "UPDATE assist_jobs SET state='failed',reason=?,at=? WHERE shop=? AND request=?",
            reason,
            now,
            shop,
            input.requestId,
          );
          return;
        }
        d.run(
          "DELETE FROM assist_jobs WHERE shop=? AND request=?",
          shop,
          input.requestId,
        );
        d.run(
          `INSERT INTO assist_drafts(shop,id,request,state,kit,created,updated)
           VALUES(?,?,?,'draft',?,?,?)`,
          shop,
          randomUUID(),
          input.requestId,
          v.seal(shop, accepted),
          now,
          now,
        );
        // Keep the newest few unconfirmed drafts.
        d.run(
          `DELETE FROM assist_drafts WHERE shop=? AND state='draft' AND id NOT IN(
             SELECT id FROM assist_drafts WHERE shop=? AND state='draft'
             ORDER BY updated DESC,rowid DESC LIMIT ?)`,
          shop,
          shop,
          OPEN_DRAFTS,
        );
      });
      // Fixed text and a status code only. Never the description or the
      // provider's reply.
      if (!accepted)
        console.error("assist draft failed", reason, result.status ?? "");
    } catch {
      console.error("assist draft not stored");
      try {
        d.run(
          "UPDATE assist_jobs SET state='failed',reason='busy' WHERE shop=? AND request=? AND attempt=?",
          shop,
          input.requestId,
          attempt,
        );
      } catch {
        // The pending row goes stale and is reported as a failure.
      }
    }
  }

  function read(ctx, draft) {
    return ctx.d.one(
      "SELECT * FROM assist_drafts WHERE shop=? AND id=?",
      ctx.shop,
      draft,
    );
  }
  function view(ctx, row) {
    if (!row) return null;
    const { kit, warnings } = ctx.v.open(ctx.shop, row.kit);
    return {
      id: row.id,
      state: row.state,
      revision: row.revision,
      kit,
      warnings,
      created: row.created,
      updated: row.updated,
    };
  }
  function write(ctx, row, kit, warnings, state) {
    ctx.d.run(
      "UPDATE assist_drafts SET kit=?,state=?,revision=revision+1,updated=? WHERE shop=? AND id=?",
      ctx.v.seal(ctx.shop, { kit, warnings }),
      state,
      ctx.now,
      ctx.shop,
      row.id,
    );
    return view(ctx, read(ctx, row.id));
  }

  return {
    name: "assist",
    flag: "FEATURE_ASSIST",
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS assist_drafts(
          shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
          id TEXT NOT NULL,request TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN('draft','confirmed')),
          revision INTEGER NOT NULL DEFAULT 1,
          kit TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,
          PRIMARY KEY(shop,id),UNIQUE(shop,request));
        CREATE INDEX IF NOT EXISTS assist_drafts_age ON assist_drafts(shop,updated);
        CREATE TABLE IF NOT EXISTS assist_usage(
          shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
          id TEXT NOT NULL,at INTEGER NOT NULL,outcome TEXT NOT NULL,
          PRIMARY KEY(shop,id));
        CREATE INDEX IF NOT EXISTS assist_usage_age ON assist_usage(shop,at);
        CREATE TABLE IF NOT EXISTS assist_jobs(
          shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
          request TEXT NOT NULL,attempt TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN('pending','failed')),
          reason TEXT,at INTEGER NOT NULL,
          PRIMARY KEY(shop,request));
      `);
      migrateApply(db);
    },

    actions: {
      // Start a draft. Answers at once with { pending: true }: the model
      // request runs detached (see settle) and the panel polls assistStatus.
      // Publishes nothing.
      assistDraft: {
        handler(ctx) {
          const input = draftInput.parse(ctx.body);
          const replay = stored(ctx, input.requestId);
          if (replay)
            return { ok: true, replayed: true, draft: view(ctx, replay) };
          // A retry while the first request is still in flight waits for it.
          if (live(ctx, job(ctx, input.requestId)))
            return { ok: true, pending: true };
          if (!ctx.env.ANTHROPIC_API_KEY)
            return { ok: false, reason: "unavailable" };
          // The model must never see buyer data. A description is about an
          // offer, so an email address or a phone number in it is a mistake
          // worth stopping. Names cannot be recognised: the panel tells the
          // merchant not to include customer details.
          if (emailLike.test(input.prompt) || phoneLike(input.prompt))
            return { ok: false, reason: "personal_data" };
          const before = quota(ctx);
          if (before.retryAfter)
            return {
              ok: false,
              reason: "rate_limited",
              retryAfter: before.retryAfter,
            };
          // One request in flight per shop, and a cap for the process.
          const inFlight = ctx.d.one(
            "SELECT 1 FROM assist_jobs WHERE shop=? AND state='pending' AND at>?",
            ctx.shop,
            ctx.now - timeoutMs(ctx.env) - STALE_MARGIN,
          );
          if (inFlight || active >= MAX_ACTIVE)
            return { ok: false, reason: "busy" };
          // Count the attempt before the request leaves, whatever happens.
          const attempt = randomUUID();
          ctx.d.atomic(() => {
            ctx.d.run(
              "INSERT INTO assist_usage(shop,id,at,outcome) VALUES(?,?,?,'started')",
              ctx.shop,
              attempt,
              ctx.now,
            );
            ctx.d.run(
              `INSERT INTO assist_jobs(shop,request,attempt,state,at) VALUES(?,?,?,'pending',?)
               ON CONFLICT(shop,request) DO UPDATE SET
                 attempt=excluded.attempt,state='pending',reason=NULL,at=excluded.at`,
              ctx.shop,
              input.requestId,
              attempt,
              ctx.now,
            );
          });
          active++;
          // Deliberately not awaited: the per-shop lock is released as soon
          // as this handler returns.
          void settle(ctx, input, attempt, today(ctx.now));
          return { ok: true, pending: true, remaining: quota(ctx).remaining };
        },
      },

      // Read-only. The panel polls this by requestId until the draft or the
      // failure reason is there. Drafts are for staff who may edit, so the
      // default canEdit check stays.
      assistStatus: {
        handler(ctx) {
          const input = statusInput.parse(ctx.body);
          const remaining = quota(ctx).remaining;
          const row = stored(ctx, input.requestId);
          if (row) return { ok: true, draft: view(ctx, row), remaining };
          const current = job(ctx, input.requestId);
          if (!current) return { ok: false, reason: "gone", remaining };
          if (current.state === "failed")
            return { ok: false, reason: current.reason ?? "busy", remaining };
          if (live(ctx, current)) return { ok: true, pending: true };
          return { ok: false, reason: "busy", remaining };
        },
      },

      // The merchant changes one section while reviewing. An edit to a
      // confirmed kit returns it to draft: it must be confirmed again.
      assistEdit: {
        handler(ctx) {
          const input = editInput.parse(ctx.body);
          const row = read(ctx, input.id);
          if (!row) return { ok: false, reason: "gone" };
          if (row.revision !== input.revision)
            return { ok: false, reason: "conflict", draft: view(ctx, row) };
          const { kit, warnings } = ctx.v.open(ctx.shop, row.kit);
          let next = kit;
          let notes = warnings;
          if (input.section === "offer") {
            const date = input.values.shipDate;
            if (date !== null && !(date > today(ctx.now)))
              return { ok: false, reason: "elapsed_date" };
            next = { ...kit, offer: input.values };
            notes = warnings.filter((w) => w !== "ship_date");
          } else if (
            input.section === "settings" ||
            input.section === "buttons"
          ) {
            next = { ...kit, [input.section]: input.values };
          } else {
            if (!kit.copy.some((entry) => entry.locale === input.locale))
              return { ok: false, reason: "language" };
            next = {
              ...kit,
              copy: kit.copy.map((entry) =>
                entry.locale !== input.locale
                  ? entry
                  : input.section === "storefront"
                    ? { ...entry, ...input.values }
                    : { ...entry, [input.section]: input.values },
              ),
            };
          }
          // The stored kit always satisfies the full schema.
          next = kitSchema.parse(next);
          return { ok: true, draft: write(ctx, row, next, notes, "draft") };
        },
      },

      // The merchant has reviewed this exact revision and keeps it. It
      // replaces any earlier confirmed kit. Nothing reaches the storefront
      // or a mail template from here.
      assistConfirm: {
        handler(ctx) {
          const input = confirmInput.parse(ctx.body);
          const row = read(ctx, input.id);
          if (!row) return { ok: false, reason: "gone" };
          if (row.revision !== input.revision)
            return { ok: false, reason: "conflict", draft: view(ctx, row) };
          // Repeating a confirmation changes nothing.
          if (row.state === "confirmed")
            return { ok: true, draft: view(ctx, row) };
          ctx.d.atomic(() => {
            ctx.d.run(
              "DELETE FROM assist_drafts WHERE shop=? AND state='confirmed'",
              ctx.shop,
            );
            // The revision is unchanged: it is the one that was reviewed.
            ctx.d.run(
              "UPDATE assist_drafts SET state='confirmed',updated=? WHERE shop=? AND id=?",
              ctx.now,
              ctx.shop,
              row.id,
            );
          });
          return { ok: true, draft: view(ctx, read(ctx, row.id)) };
        },
      },

      // Read-only: what applying the confirmed kit would change.
      assistPreview: { handler: (ctx) => preview(ctx) },
      // The merchant's own click, after the comparison. See apply.js.
      assistApply: { handler: (ctx) => apply(ctx) },
      assistUndo: { handler: (ctx) => undo(ctx) },

      assistDiscard: {
        handler(ctx) {
          const input = discardInput.parse(ctx.body);
          ctx.d.run(
            "DELETE FROM assist_drafts WHERE shop=? AND id=?",
            ctx.shop,
            input.id,
          );
          return { ok: true };
        },
      },
    },

    load(ctx) {
      // Drafts are setup work in progress: only staff who may edit see them.
      if (!ctx.staff.canEdit) return { canEdit: false };
      const latest = (state) =>
        view(
          ctx,
          ctx.d.one(
            `SELECT * FROM assist_drafts WHERE shop=? AND state=?
             ORDER BY updated DESC,rowid DESC LIMIT 1`,
            ctx.shop,
            state,
          ),
        );
      return {
        canEdit: true,
        available: Boolean(ctx.env.ANTHROPIC_API_KEY),
        remaining: quota(ctx).remaining,
        limits: LIMITS,
        draft: latest("draft"),
        confirmed: latest("confirmed"),
        wording: wordingView(ctx),
        // Variants whose offer draft is still the one an apply wrote.
        applied: ctx.d
          .all(
            `SELECT a.item FROM assist_applied a WHERE a.shop=? AND a.after_revision=(
               SELECT max(revision) FROM draft_history h WHERE h.shop=a.shop AND h.id=a.item)`,
            ctx.shop,
          )
          .map(({ item }) => item),
      };
    },

    // Settles a storefront wording write whose answer was lost, by reading.
    // It never writes to Shopify.
    async tick(ctx) {
      await reconcileWording(ctx, ctx.g);
    },

    erase: {
      // The cascade from stores already removed these. This covers a store
      // row that is recreated before the cascade is observed.
      shop(ctx) {
        ctx.d.run("DELETE FROM assist_drafts WHERE shop=?", ctx.shop);
        ctx.d.run("DELETE FROM assist_usage WHERE shop=?", ctx.shop);
        ctx.d.run("DELETE FROM assist_jobs WHERE shop=?", ctx.shop);
        ctx.d.run("DELETE FROM assist_wording WHERE shop=?", ctx.shop);
        ctx.d.run("DELETE FROM assist_applied WHERE shop=?", ctx.shop);
      },
    },

    expire(ctx) {
      const purge = (table, column, where, age) =>
        ctx.d.run(
          `DELETE FROM ${table} WHERE shop=? AND rowid IN(
             SELECT rowid FROM ${table} WHERE shop=? AND ${where} ${column}<=? LIMIT 500)`,
          ctx.shop,
          ctx.shop,
          ctx.now - age * DAY,
        ).changes === 500;
      const more = [
        purge("assist_drafts", "updated", "state='draft' AND", DRAFT_DAYS),
        purge(
          "assist_drafts",
          "updated",
          "state='confirmed' AND",
          CONFIRMED_DAYS,
        ),
        purge("assist_usage", "at", "", USAGE_DAYS),
        purge("assist_jobs", "at", "", USAGE_DAYS),
        // The undo record of an applied offer draft. The wording row is the
        // shop's live setting and is kept.
        purge("assist_applied", "at", "", CONFIRMED_DAYS),
      ];
      return more.includes(true);
    },

    panel: "panel.html",
  };
}

export default createAssist();
