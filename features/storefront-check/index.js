// Scheduled live storefront check (finish-plan 5.1, "button appears
// inconsistently"). For every active offer and every enrolled sold-out
// variant it asks the placement inspector whether the Preorder block renders
// on the variant's assigned product template of the live theme, keeps the
// last answer per variant and shows the merchant a plain-language fix.
//
// It never writes to Shopify and stores nothing about buyers or orders: only
// variant IDs, a template name, a theme ID and an outcome word.
import { z } from "zod";
import { verifyPlacement } from "../../campaigns.js";

const day = 3600000 * 24;
const freshFor = 600000; // The lifetime of a placement receipt in campaigns.js.
const retention = 30 * day;
// An inspection takes up to 20 seconds, so an answer written this soon after
// a theme publish may have been started on the theme before it.
const settle = 30000;
const outcomes = [
  "verified",
  "missing",
  "hidden",
  "duplicate",
  "disconnected",
  "wrong_target",
  "ineligible",
];

// The same test the storefront uses before it offers the alert form.
function mailReady(env, shop) {
  return Boolean(
    (env.localInbox && shop === "themelizard.myshopify.com") ||
    (env.RESEND_API_KEY &&
      env.MAIL_FROM &&
      (env.NODE_ENV === "production" ||
        z.email().safeParse(env.QA_INBOX).success)),
  );
}

function settings(env) {
  const number = (name, fallback, min, max) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value >= min && value <= max
      ? value
      : fallback;
  };
  return {
    // How often one variant is checked again when nothing changed.
    interval: number("STOREFRONT_CHECK_HOURS", 24, 1, 720) * 3600000,
    // Inspections per shop and worker pass. Each one loads a real page while
    // the shop's lock is held, so keep it small.
    batch: number("STOREFRONT_CHECK_BATCH", 1, 1, 5),
  };
}

// An active offer is a variant with a published selling plan. An enrolled
// sold-out variant is a tracked, sold-out variant whose restock alert has not
// been switched off, in a shop that can send alerts.
const targets = (mail) => `
  SELECT i.id,i.title,c.template,
    CASE WHEN i.plan IS NOT NULL THEN 'offer' ELSE 'alert' END AS kind
  FROM items i JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id
  LEFT JOIN alert_preferences a ON a.shop=i.shop AND a.id=i.id
  WHERE i.shop=? AND i.url IS NOT NULL AND i.product_gid IS NOT NULL
    AND c.handle IS NOT NULL
    AND (i.plan IS NOT NULL OR (${mail ? 1 : 0}=1 AND i.stock IS NOT NULL
      AND i.stock<=0 AND i.planonly=0 AND coalesce(a.enabled,1)=1))`;

function state(d, shop) {
  return (
    d.one("SELECT * FROM storefront_check_state WHERE shop=?", shop) ?? {
      shop,
      paused_until: 0,
      trouble: null,
      trouble_since: null,
      last_run: null,
      published: null,
    }
  );
}
function saveState(d, row) {
  d.run(
    `INSERT INTO storefront_check_state(shop,paused_until,trouble,trouble_since,last_run,published)
     VALUES(?,?,?,?,?,?) ON CONFLICT(shop) DO UPDATE SET
     paused_until=excluded.paused_until,trouble=excluded.trouble,
     trouble_since=excluded.trouble_since,last_run=excluded.last_run,
     published=excluded.published`,
    row.shop,
    row.paused_until,
    row.trouble,
    row.trouble_since,
    row.last_run,
    row.published,
  );
}

// begun: when the inspection started. A theme published since then makes the
// answer stale on arrival, so it is stored but stays due.
function record(d, shop, target, result, now, interval, begun) {
  const published = state(d, shop).published ?? 0;
  d.run(
    `INSERT INTO storefront_check_results(shop,id,kind,outcome,theme,template,editor,checked,due)
     VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(shop,id) DO UPDATE SET
     kind=excluded.kind,outcome=excluded.outcome,theme=excluded.theme,
     template=excluded.template,editor=excluded.editor,
     checked=excluded.checked,due=excluded.due`,
    shop,
    target.id,
    target.kind,
    result.outcome,
    result.theme ?? null,
    result.template ?? target.template,
    result.editor ?? null,
    now,
    published >= begun ? 0 : now + interval,
  );
}

// One inspection. Resolves to an outcome word, or to "unavailable" when the
// inspector could not answer: that is our problem, never the merchant's, and
// it must not be shown as a broken storefront.
// asked: a merchant pressed "Check again" for this variant.
async function inspect(ctx, target, verify, transport, asked = false) {
  const { d, shop, env } = ctx;
  const item = d.one(
    "SELECT * FROM items WHERE shop=? AND id=?",
    shop,
    target.id,
  );
  if (!item) return { outcome: "ineligible" };
  // A receipt younger than its lifetime may be the proof a merchant or a
  // timed launch is about to use. Read it, never replace it. Two exceptions:
  // a receipt from before the last theme publish describes another theme,
  // and a merchant who asks again after a failed check has just changed the
  // theme, so only a passing receipt is worth keeping from them.
  const recent = d.one(
    `SELECT outcome,theme,template,checked FROM placement_receipts
     WHERE shop=? AND id=? AND surface='live' AND checked>?`,
    shop,
    target.id,
    Date.now() - freshFor,
  );
  if (
    recent &&
    outcomes.includes(recent.outcome) &&
    recent.checked > (state(d, shop).published ?? 0) + settle &&
    (!asked || recent.outcome === "verified")
  ) {
    // A receipt carries no editor link. Keep the one this feature stored
    // for the same answer instead of dropping it.
    const kept = d.one(
      `SELECT editor FROM storefront_check_results
       WHERE shop=? AND id=? AND outcome=? AND theme IS ? AND template IS ?`,
      shop,
      target.id,
      recent.outcome,
      recent.theme,
      recent.template,
    );
    return { ...recent, editor: kept?.editor ?? null };
  }
  // An inspection retires the previous evidence before it asks. Without an
  // inspector there is nothing to ask, so leave that evidence alone.
  if (
    !(env.NODE_ENV === "staging" && env.PLACEMENT_RELAY_TOKEN) &&
    !(env.PLACEMENT_URL && env.PLACEMENT_TOKEN)
  )
    return "unavailable";
  try {
    const placement = await verify(d, shop, item, env, null, transport);
    if (!outcomes.includes(placement?.outcome)) return "unavailable";
    return placement;
  } catch (error) {
    // "ineligible": the catalog row cannot be inspected (no price or handle).
    if (error?.message === "ineligible") return { outcome: "ineligible" };
    return "unavailable";
  }
}

function summary(ctx) {
  const { d, shop, env } = ctx;
  const mail = mailReady(env, shop);
  const now = Date.now();
  const total = d.one(`SELECT count(*) n FROM (${targets(mail)})`, shop).n;
  const rows = d.all(
    `SELECT r.id,t.title,t.kind,r.outcome,r.template,r.editor,r.checked,r.due
     FROM storefront_check_results r JOIN (${targets(mail)}) t USING(id)
     WHERE r.shop=?`,
    shop,
    shop,
  );
  const s = state(d, shop);
  const problems = rows
    .filter((r) => r.outcome !== "verified")
    .sort(
      (a, b) =>
        (a.kind === "offer" ? 0 : 1) - (b.kind === "offer" ? 0 : 1) ||
        a.checked - b.checked,
    );
  return {
    total,
    checked: rows.length,
    passing: rows.filter((r) => r.outcome === "verified").length,
    waiting: total - rows.length + rows.filter((r) => r.due <= now).length,
    problems: problems.slice(0, 20).map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind,
      outcome: r.outcome,
      template: r.template,
      // A deep link is only as good as the check that produced it. After a
      // theme publish the row is due again and the link is withheld.
      editor: r.due > now && r.editor ? r.editor : null,
      checked: r.checked,
    })),
    more: Math.max(0, problems.length - 20),
    lastRun: s.last_run,
    published: s.published,
    // The inspector is not answering. Nothing here is the merchant's to fix.
    paused: s.trouble ? { since: s.trouble_since } : null,
    canEdit: Boolean(ctx.staff?.canEdit),
    serverNow: now,
  };
}

const runInput = z.strictObject({
  action: z.literal("storefrontCheckRun"),
  id: z
    .string()
    .regex(/^[1-9][0-9]{0,23}$/)
    .optional(),
});

// transport replaces fetch for the inspector request. verify replaces the
// whole inspection (tests).
export function storefrontCheck({ transport, verify = verifyPlacement } = {}) {
  return {
    name: "storefront-check",
    flag: "FEATURE_STOREFRONT_CHECK",
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS storefront_check_results(
          shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
          id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('offer','alert')),
          outcome TEXT NOT NULL, theme TEXT, template TEXT, editor TEXT,
          checked INTEGER NOT NULL, due INTEGER NOT NULL,
          PRIMARY KEY(shop,id));
        CREATE INDEX IF NOT EXISTS storefront_check_due
          ON storefront_check_results(shop,due);
        CREATE TABLE IF NOT EXISTS storefront_check_state(
          shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
          paused_until INTEGER NOT NULL DEFAULT 0,
          trouble TEXT, trouble_since INTEGER,
          last_run INTEGER, published INTEGER);
        CREATE TABLE IF NOT EXISTS storefront_check_events(
          shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
          event TEXT NOT NULL, received INTEGER NOT NULL,
          PRIMARY KEY(shop,event));
      `);
    },

    webhooks: {
      // A newly published theme has its own templates and app blocks. Every
      // earlier answer is about another theme, so all of them are due again.
      // Record and return: the inspections happen in tick.
      "themes/publish"(ctx, payload, meta) {
        const { d, shop, now } = ctx;
        if (payload?.role !== undefined && payload.role !== "main") return;
        const event = meta?.eventId || meta?.webhookId;
        d.atomic(() => {
          if (
            event &&
            !d.run(
              "INSERT OR IGNORE INTO storefront_check_events(shop,event,received) VALUES(?,?,?)",
              shop,
              String(event).slice(0, 200),
              now,
            ).changes
          )
            return;
          d.run("UPDATE storefront_check_results SET due=0 WHERE shop=?", shop);
          // The wall clock, like placement_checks.checked: inspect compares
          // the two to tell which receipts predate this publish.
          saveState(d, {
            ...state(d, shop),
            paused_until: 0,
            published: Date.now(),
          });
        });
      },
    },

    async tick(ctx) {
      const { d, shop, env } = ctx;
      const started = Date.now();
      if (state(d, shop).paused_until > started) return;
      const { interval, batch } = settings(env);
      const mail = mailReady(env, shop);
      // Forget variants that are no longer an offer or an enrolled alert.
      d.run(
        `DELETE FROM storefront_check_results WHERE shop=? AND id NOT IN (
           SELECT id FROM (${targets(mail)}))`,
        shop,
        shop,
      );
      // Offers first (they take money), then whatever was checked longest ago.
      const due = d.all(
        `SELECT t.id,t.kind,t.template FROM (${targets(mail)}) t
         LEFT JOIN storefront_check_results r ON r.shop=? AND r.id=t.id
         WHERE r.id IS NULL OR r.due<=?
         ORDER BY t.kind='offer' DESC,coalesce(r.checked,0),length(t.id),t.id
         LIMIT ?`,
        shop,
        shop,
        started,
        batch,
      );
      if (!due.length) return;
      for (const target of due) {
        const begun = Date.now();
        const result = await inspect(ctx, target, verify, transport);
        const now = Date.now();
        // Read the state again: a publish webhook does not wait for the lock
        // and may have written while the inspector was working.
        const s = state(d, shop);
        if (result === "unavailable") {
          // Back off instead of asking again every 30 seconds, and keep the
          // previous answers: an outage says nothing about the storefront.
          const failures = Math.min(6, Number(s.trouble) || 0) + 1;
          saveState(d, {
            ...s,
            trouble: String(failures),
            trouble_since: s.trouble_since ?? now,
            paused_until: now + Math.min(3600000, 300000 * 2 ** (failures - 1)),
          });
          return;
        }
        record(d, shop, target, result, now, interval, begun);
        saveState(d, {
          ...s,
          trouble: null,
          trouble_since: null,
          paused_until: 0,
          last_run: now,
        });
        // Each inspection can take up to 20 seconds with the lock held.
        if (now - started > 15000) return;
      }
    },

    // Retention. Runs with the flag off too, so answers written while the
    // feature was on do not outlive it.
    expire(ctx) {
      const { d, shop, now } = ctx;
      const old = now - retention;
      const results = d.run(
        `DELETE FROM storefront_check_results WHERE shop=? AND rowid IN (
           SELECT rowid FROM storefront_check_results
           WHERE shop=? AND checked<=? LIMIT 500)`,
        shop,
        shop,
        old,
      ).changes;
      const events = d.run(
        `DELETE FROM storefront_check_events WHERE shop=? AND rowid IN (
           SELECT rowid FROM storefront_check_events
           WHERE shop=? AND received<=? LIMIT 500)`,
        shop,
        shop,
        old,
      ).changes;
      return results === 500 || events === 500;
    },

    // Nothing here describes a buyer or an order. The shop hook covers a
    // database whose foreign keys were ever switched off.
    erase: {
      shop(ctx) {
        for (const table of ["results", "state", "events"])
          ctx.d.run(
            "DELETE FROM storefront_check_" + table + " WHERE shop=?",
            ctx.shop,
          );
      },
    },

    actions: {
      // With an ID: check that variant now and answer with the result.
      // Without one: make every variant due, for the next worker passes.
      storefrontCheckRun: {
        async handler(ctx) {
          const { id } = runInput.parse(ctx.body);
          const { d, shop, env } = ctx;
          if (!id) {
            d.run(
              "UPDATE storefront_check_results SET due=0 WHERE shop=?",
              shop,
            );
            saveState(d, { ...state(d, shop), paused_until: 0 });
            return { ok: true, queued: summary(ctx).waiting };
          }
          const target = d.one(
            `SELECT * FROM (${targets(mailReady(env, shop))}) WHERE id=?`,
            shop,
            id,
          );
          if (!target) return { ok: false, reason: "not_tracked" };
          const begun = Date.now();
          const result = await inspect(ctx, target, verify, transport, true);
          if (result === "unavailable")
            return { ok: false, reason: "unavailable" };
          const now = Date.now();
          record(d, shop, target, result, now, settings(env).interval, begun);
          saveState(d, {
            ...state(d, shop),
            trouble: null,
            trouble_since: null,
            paused_until: 0,
            last_run: now,
          });
          return {
            ok: true,
            outcome: result.outcome,
            editor: result.editor ?? null,
          };
        },
      },
    },

    panel: "panel.html",
    load: (ctx) => summary(ctx),
  };
}

export default storefrontCheck();
