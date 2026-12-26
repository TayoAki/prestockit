// Server-side evidence for support tickets and guided self-repair.
//
// Everything returned from this module is an allowlisted status code, a
// count, a date or a Shopify variant ID. Never add a title, an address, an
// alert recipient, an order reference or any merchant-entered text: the
// result is mailed to the support inbox and shown to the owner first.
import { z } from "zod";
import { mailWebhookReady } from "../../mail.js";
import { inventorySignal } from "../../inventory.js";

const day = 86400000;
// How long one delivery failure is treated as a possibly open problem.
const failureWindow = 2 * day;

// The report produced by "Developer diagnostics" in diagnostics-admin.html.
// It arrives from the browser, so it is evidence only, never authorization,
// and every field must be a short lowercase status code.
const code = z.string().regex(/^[a-z_]{1,24}$/);
export const clientReport = z.strictObject({
  format: z.literal("prestockit_diagnostics"),
  ownerDashboard: code,
  editorPermission: code,
  agreement: code,
  plan: code,
  appApproval: code,
  catalog: code,
  inventoryReceipt: code,
  orderRead: code,
  sender: code,
  mailWebhook: code,
  variant: code,
  draft: code,
  draftCatalog: code,
  liveBlock: code,
});

function catalog(row, now) {
  if (!row) return "never";
  if (["failed", "syncing", "unconfirmed"].includes(row.state))
    return row.state;
  if (row.state !== "ready" || !row.completed) return "unknown";
  if (row.attempted > row.completed) return "unconfirmed";
  return now - row.completed < day ? "fresh" : "stale";
}

// Same reading as inventoryReceipt() in diagnostics-admin.html.
function receipt({ asOf, latest, processed, pendingSince }) {
  if (pendingSince != null && asOf - pendingSince >= 300000) return "overdue";
  if (pendingSince != null) return "pending";
  if (latest == null) return "unknown";
  return processed != null && processed >= latest ? "processed" : "unknown";
}

export function senderState(env) {
  if (env.localInbox) return "local_only";
  return env.RESEND_API_KEY &&
    env.MAIL_FROM &&
    (env.NODE_ENV === "production" || z.email().safeParse(env.QA_INBOX).success)
    ? "configured"
    : "disabled";
}

// Worst first. One broken product page matters more than ten good ones.
const blockOrder = [
  "disconnected",
  "missing",
  "hidden",
  "duplicate",
  "wrong_target",
  "unchecked",
  "verified",
];

export function diagnose(d, env, shop, now = Date.now()) {
  const sender = senderState(env);
  const alerts = d.one(
    `SELECT count(sent) sent, max(sent) lastSent,
       count(CASE WHEN sent IS NULL AND attempt<7 THEN 1 END) waiting
     FROM alerts WHERE shop=?`,
    shop,
  );
  // attempt>=7 is every terminal state, and most are about one recipient:
  // an unsubscribed address (suppressed) or an outcome the provider never
  // confirmed (uncertain). Those are normal and nobody can clear them, so
  // only recent refusals and exhausted retries count as failures.
  // Sending is "failing" when nothing was sent around or after the newest
  // of them. When another alert went out since that delivery began (or in
  // the same batch, hence the hour of slack), the sender works and the
  // failure was about that address: "some_failed", which blocks nothing.
  const refused = d.one(
    `SELECT count(*) n, max(coalesce(j.started,a.failed_at)) began
     FROM alerts a
     LEFT JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
     WHERE a.shop=? AND a.sent IS NULL AND a.attempt>=7 AND a.failed_at>?
       AND coalesce(j.state,'failed') NOT IN('suppressed','uncertain')`,
    shop,
    now - failureWindow,
  );
  const failing = !refused.n
    ? null
    : (alerts.lastSent ?? 0) > refused.began - 3600000
      ? "some_failed"
      : "failing";
  // The live storefront check for every variant that sells as a preorder
  // or has ever been inspected. A preview theme is never proof.
  const blocks = d.all(
    `SELECT i.id, p.outcome FROM items i
     LEFT JOIN placement_checks p
       ON p.shop=i.shop AND p.id=i.id AND p.surface='live'
     WHERE i.shop=? AND (i.plan IS NOT NULL OR p.outcome IS NOT NULL)
     ORDER BY length(i.id), i.id LIMIT 500`,
    shop,
  );
  let liveBlock = "none";
  let blockVariant = null;
  for (const row of blocks) {
    const outcome = blockOrder.includes(row.outcome)
      ? row.outcome
      : "unchecked";
    if (
      liveBlock === "none" ||
      blockOrder.indexOf(outcome) < blockOrder.indexOf(liveBlock)
    ) {
      liveBlock = outcome;
      blockVariant = row.id;
    }
  }
  const stuck = d.one(
    "SELECT count(*) n FROM pending_plans WHERE shop=? AND created<=?",
    shop,
    now - 300000,
  ).n;
  return {
    codes: {
      catalog: catalog(
        d.one(
          "SELECT attempted,completed,state FROM catalog_health WHERE shop=?",
          shop,
        ),
        now,
      ),
      inventoryReceipt: receipt(inventorySignal(d, shop, now)),
      sender,
      mailWebhook: mailWebhookReady(env) ? "configured" : "disabled",
      alerts: failing
        ? failing
        : alerts.waiting && sender === "disabled"
          ? "no_sender"
          : alerts.waiting
            ? "waiting"
            : alerts.sent
              ? "sending"
              : "idle",
      liveBlock,
      offers: blocks.length ? "active" : "none",
      pendingChanges: stuck ? "repair" : "none",
    },
    // Used only to offer "check this product page again". Not mailed.
    blockVariant: liveBlock === "verified" ? null : blockVariant,
  };
}

const flagName =
  /^(FEATURE_[A-Z0-9_]{1,56}|DASHBOARD_TOOLS|CAMPAIGN_TOOLS|LAUNCH_SCHEDULER|INVENTORY_RULES|INBOUND_PLANNING|ORDER_TAGS|MAIL_TEMPLATES|ENABLE_ORDER_EXPORTS)$/;
// Per-shop settings tables. Only the number of saved rows leaves the app.
const settingTables = [
  "mail_designs",
  "mail_languages",
  "alert_preferences",
  "alert_pacing",
  "alert_stock_limits",
  "workspace_settings",
  "order_tag_rules",
  "end_schedule",
  "draft_history",
];

// The shop's saved configuration, for escalation. Counts, switches, dates
// and variant IDs only.
export function configuration(d, env, shop) {
  const counts = d.one(
    `SELECT count(*) variants, count(url) withPage, count(plan) offers,
       (SELECT count(*) FROM protections WHERE shop=?1) protections,
       (SELECT count(*) FROM pending_plans WHERE shop=?1) pendingChanges
     FROM items WHERE shop=?1`,
    shop,
  );
  const alerts = d.one(
    `SELECT count(sent) sent,
       count(CASE WHEN sent IS NULL AND attempt<7 THEN 1 END) waiting,
       count(CASE WHEN sent IS NULL AND attempt>=7 THEN 1 END) failed
     FROM alerts WHERE shop=?`,
    shop,
  );
  const settings = {};
  for (const table of settingTables) {
    const columns = d.all(
      "SELECT name FROM pragma_table_info(?) WHERE name='shop'",
      table,
    );
    if (columns.length)
      settings[table] = d.one(
        "SELECT count(*) n FROM " + table + " WHERE shop=?",
        shop,
      ).n;
  }
  return {
    environment: ["production", "staging", "test"].includes(env.NODE_ENV)
      ? env.NODE_ENV
      : "development",
    switchesOn: Object.keys(env)
      .filter((name) => flagName.test(name) && env[name] === "1")
      .sort(),
    catalog: counts,
    alerts,
    savedSettings: settings,
    offers: d
      .all(
        `SELECT i.id, i.eta, i.policy, i.planonly, i.has_group, c.template,
           p.outcome
         FROM items i
         LEFT JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id
         LEFT JOIN placement_checks p
           ON p.shop=i.shop AND p.id=i.id AND p.surface='live'
         WHERE i.shop=? AND i.plan IS NOT NULL
         ORDER BY length(i.id), i.id LIMIT 20`,
        shop,
      )
      .map((row) => ({
        variant: /^\d{1,24}$/.test(row.id) ? row.id : "unknown",
        shipDate: /^\d{4}-\d\d-\d\d$/.test(row.eta ?? "") ? row.eta : null,
        policy: ["CONTINUE", "DENY"].includes(row.policy)
          ? row.policy
          : "unknown",
        planOnly: row.planonly === 1,
        ownGroup: row.has_group === 1,
        template: /^product(\.[a-zA-Z0-9_-]{1,100})?$/.test(row.template ?? "")
          ? row.template
          : "unknown",
        liveBlock: blockOrder.includes(row.outcome) ? row.outcome : "unchecked",
      })),
  };
}
