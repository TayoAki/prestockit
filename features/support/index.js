// Support tooling (finish-plan 5.3): guided self-repair from diagnostics
// codes, an owner-reviewed support ticket by email with diagnostics and the
// saved configuration attached, and an optional live-chat script hook.
//
// Environment (all optional, feature is off unless FEATURE_SUPPORT=1):
//   SUPPORT_EMAIL            inbox that receives tickets
//   SUPPORT_CHAT_SCRIPT_URL  https URL of the chat provider's script
import { createHash } from "node:crypto";
import { z } from "zod";
import { clientReport, configuration, diagnose } from "./diagnostics.js";
import { problems } from "./repair.js";
import { copy } from "./copy.js";

const day = 86400000;
const dailyLimit = 5;
const topics = ["setup", "storefront", "alerts", "orders", "billing", "other"];

const repairInput = z.strictObject({
  action: z.literal("supportRepair"),
  report: clientReport.optional().catch(undefined),
});
const ticketFields = {
  // Chosen by the browser once per request, so a double submit or a retry
  // after a lost response can never open a second ticket.
  ticket: z.string().regex(/^[a-z0-9]{12,24}$/),
  topic: z.enum(topics),
  contact: z.email().max(120),
  language: z.enum(["en", "fr", "es"]),
  message: z
    .string()
    .trim()
    .min(10)
    .max(1200)
    .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+$/),
  // A report this version does not recognize is left out, not refused.
  report: clientReport.optional().catch(undefined),
};
const previewInput = z.strictObject({
  action: z.literal("supportPreview"),
  ...ticketFields,
});
const sendInput = z.strictObject({
  action: z.literal("supportSend"),
  ...ticketFields,
  // The owner must have seen the exact text. digest binds the consent to it.
  consent: z.literal(true),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export function supportAddress(env) {
  const parsed = z.email().max(254).safeParse(env.SUPPORT_EMAIL);
  return parsed.success ? parsed.data : null;
}
export function chatScript(env) {
  try {
    const url = new URL(env.SUPPORT_CHAT_SCRIPT_URL);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

// A support request is about the store, not about a buyer, and it never
// needs a credential. The owner's free text is the only part of a ticket the
// app does not write itself, so it is screened before anything is stored or
// shown. A refusal names the kind of content, never the content.
//   personal_data  an email address other than the owner's own, a phone
//                  number, or an order number
//   secret         something shaped like an access token, API key or password
const address = /[^\s<>()"',;:]+@[^\s<>()"',;:]+\.[^\s<>()"',;:]+/g;
const phone =
  /(?:\+|\b00)\d[\d\s().-]{6,}\d|\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const order =
  /#\s?\d{3,}|\b(?:orders?|commandes?|pedidos?)\s*(?:numbers?|no\.?|n[°ºo]\.?|num[eé]ro|n[uú]mero|id)?\s*[:#]?\s*\d{3,}/i;
const credential = new RegExp(
  [
    // Shopify tokens, payment and mail provider keys, chat tokens, JWTs.
    "\\bshp[a-z]{2}_[A-Za-z0-9]{8,}",
    "\\b[srp]k_(?:live|test)_[A-Za-z0-9]{8,}",
    "\\bre_[A-Za-z0-9_]{16,}",
    "\\bxox[a-z]-[A-Za-z0-9-]{10,}",
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}",
    "\\bBearer\\s+[A-Za-z0-9._~+/=-]{16,}",
    // "password: ...", "api key = ...", in the three panel languages.
    "\\b(?:pass(?:word|phrase)|mot de passe|contrase[nñ]a|api[ _-]?key|secret|token)\\s*[:=]\\s*\\S{4,}",
  ].join("|"),
  "i",
);
// Any other long unbroken run of letters and digits (a hex or base64 key).
// A product handle is long too, but it is words joined by hyphens.
const opaque = (message) =>
  (message.match(/[A-Za-z0-9_-]{32,}/g) ?? []).some(
    (run) =>
      /[A-Za-z]/.test(run) &&
      /\d/.test(run) &&
      (run.match(/-/g) ?? []).length < 3,
  );
export function screen(message, contact) {
  if (credential.test(message) || opaque(message)) return "secret";
  if (
    (message.match(address) ?? []).some(
      (found) => found.toLowerCase() !== contact.toLowerCase(),
    ) ||
    phone.test(message) ||
    order.test(message)
  )
    return "personal_data";
  return null;
}
// Last line of defence for the whole email, whoever wrote each part: the
// value of a configured credential must never appear in it.
const secretName = /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|_SID$/;
export function carriesSecret(env, text) {
  return Object.entries(env).some(
    ([name, value]) =>
      secretName.test(name) &&
      typeof value === "string" &&
      value.length >= 12 &&
      text.includes(value),
  );
}
const subjectOf = (input) => "[PreStockIt] " + input.topic + " " + input.ticket;

// The whole email. The owner reads this exact text before consenting.
export function ticketText(ctx, input) {
  const evidence = diagnose(ctx.d, ctx.env, ctx.shop, ctx.now);
  return [
    "PreStockIt support request " + input.ticket,
    "Store: " + ctx.shop,
    "Topic: " + input.topic,
    "Reply to: " + input.contact,
    "Reply language: " + input.language,
    "",
    "Message from the store owner:",
    input.message,
    "",
    "Open problems found by self-repair:",
    JSON.stringify(problems(evidence, input.report).map(({ id }) => id)),
    "",
    "Diagnostics (status codes only):",
    JSON.stringify(evidence.codes, null, 1),
    "",
    "Developer diagnostics from the dashboard (status codes only):",
    input.report ? JSON.stringify(input.report, null, 1) : "not attached",
    "",
    "Saved configuration (no buyer data):",
    JSON.stringify(configuration(ctx.d, ctx.env, ctx.shop), null, 1),
  ].join("\n");
}
// The consent covers the recipient and the subject as well as the text.
const digestOf = (to, subject, text) =>
  createHash("sha256")
    .update(JSON.stringify([to, subject, text]))
    .digest("hex");

function finish(ctx, ticket, result) {
  const state =
    result === "accepted"
      ? "sent"
      : result === "retry" || result === "uncertain"
        ? "pending"
        : "failed";
  // The sealed text is kept only while a retry may still need it.
  ctx.d.run(
    `UPDATE support_tickets SET state=?, updated=?,
       payload=CASE WHEN ?='pending' THEN payload END
     WHERE shop=? AND id=?`,
    state,
    Date.now(),
    state,
    ctx.shop,
    ticket,
  );
  return state;
}
async function deliver(ctx, row, actor) {
  ctx.v.audit(ctx.shop, "support_ticket", actor);
  const message = ctx.v.open(ctx.shop, row.payload);
  return finish(
    ctx,
    row.id,
    await ctx.mail.send(ctx.shop, { key: "ticket-" + row.id, ...message }),
  );
}
const answer = (state, ticket, reason) =>
  state === "failed"
    ? { ok: false, reason: reason ?? "failed", ticket }
    : { ok: true, state, ticket };

export default {
  name: "support",
  flag: "FEATURE_SUPPORT",
  migrate(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS support_tickets(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL, topic TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','sent','failed','unconfirmed')),
      payload TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id));
      CREATE INDEX IF NOT EXISTS support_ticket_age ON support_tickets(shop,created);`);
  },
  actions: {
    // Any staff member may run the checks. Nothing is written.
    supportRepair: {
      canEdit: false,
      handler(ctx) {
        const { report } = repairInput.parse(ctx.body);
        const evidence = diagnose(ctx.d, ctx.env, ctx.shop, ctx.now);
        return { ok: true, problems: problems(evidence, report) };
      },
    },
    supportPreview: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const parsed = previewInput.safeParse(ctx.body);
        if (!parsed.success) return { ok: false, reason: "invalid" };
        const refused = screen(parsed.data.message, parsed.data.contact);
        if (refused) return { ok: false, reason: refused };
        const text = ticketText(ctx, parsed.data);
        if (carriesSecret(ctx.env, text))
          return { ok: false, reason: "secret" };
        const address = supportAddress(ctx.env);
        const subject = subjectOf(parsed.data);
        return {
          ok: true,
          text,
          subject,
          digest: digestOf(address, subject, text),
          address,
        };
      },
    },
    supportSend: {
      owner: true,
      canEdit: false,
      async handler(ctx) {
        const parsed = sendInput.safeParse(ctx.body);
        if (!parsed.success) return { ok: false, reason: "invalid" };
        const input = parsed.data;
        const prior = ctx.d.one(
          "SELECT id,state,payload FROM support_tickets WHERE shop=? AND id=?",
          ctx.shop,
          input.ticket,
        );
        // A repeat of a known ticket resumes it with the stored text. It
        // never builds a second message.
        if (prior) {
          if (prior.state === "pending" && prior.payload)
            return answer(await deliver(ctx, prior, ctx.subject), prior.id);
          return answer(
            prior.state === "unconfirmed" ? "failed" : prior.state,
            prior.id,
          );
        }
        const to = supportAddress(ctx.env);
        if (!to) return { ok: false, reason: "unavailable" };
        const refused = screen(input.message, input.contact);
        if (refused) return { ok: false, reason: refused };
        if (
          ctx.d.one(
            "SELECT count(*) n FROM support_tickets WHERE shop=? AND created>?",
            ctx.shop,
            ctx.now - day,
          ).n >= dailyLimit
        )
          return { ok: false, reason: "limit" };
        const text = ticketText(ctx, input);
        if (carriesSecret(ctx.env, text))
          return { ok: false, reason: "secret" };
        const subject = subjectOf(input);
        const digest = digestOf(to, subject, text);
        // Consent covers the text the owner read. If the evidence moved on
        // since the preview, show the new text instead of sending it unseen.
        if (digest !== input.digest)
          return {
            ok: false,
            reason: "changed",
            text,
            subject,
            digest,
            address: to,
          };
        // Intent first: the row exists before the provider is called.
        ctx.d.run(
          `INSERT INTO support_tickets(shop,id,topic,state,payload,created,updated)
           VALUES(?,?,?,'pending',?,?,?)`,
          ctx.shop,
          input.ticket,
          input.topic,
          ctx.v.seal(ctx.shop, {
            to,
            subject,
            text,
          }),
          ctx.now,
          ctx.now,
        );
        const row = ctx.d.one(
          "SELECT id,payload FROM support_tickets WHERE shop=? AND id=?",
          ctx.shop,
          input.ticket,
        );
        const result = await ctx.mail.send(ctx.shop, {
          key: "ticket-" + row.id,
          ...ctx.v.open(ctx.shop, row.payload),
        });
        return answer(
          finish(ctx, row.id, result),
          row.id,
          ["blocked", "unavailable"].includes(result) ? result : "failed",
        );
      },
    },
  },
  // Confirm tickets whose delivery was throttled or lost in transit, with
  // the identical stored payload and the same provider idempotency key.
  async tick(ctx) {
    const rows = ctx.d.all(
      `SELECT id,payload,created FROM support_tickets
       WHERE shop=? AND state='pending' ORDER BY created LIMIT 3`,
      ctx.shop,
    );
    for (const row of rows) {
      // Past the provider's idempotency window a repeat could deliver
      // twice, so the outcome stays unknown and the owner is told.
      if (!row.payload || ctx.now - row.created >= day) {
        ctx.d.run(
          "UPDATE support_tickets SET state='unconfirmed',payload=NULL,updated=? WHERE shop=? AND id=?",
          ctx.now,
          ctx.shop,
          row.id,
        );
        continue;
      }
      await deliver(ctx, row, "worker");
    }
  },
  // Tickets are about the store. If a message is still waiting when a
  // customer erasure arrives, drop the text rather than judge its content.
  erase: {
    customer(ctx) {
      ctx.d.run(
        `UPDATE support_tickets SET payload=NULL,state='failed',updated=?
         WHERE shop=? AND payload IS NOT NULL`,
        ctx.now,
        ctx.shop,
      );
    },
  },
  expire(ctx) {
    // No stored message outlives two days, whatever the flag or state.
    ctx.d.run(
      `UPDATE support_tickets SET payload=NULL,
         state=CASE WHEN state='pending' THEN 'unconfirmed' ELSE state END
       WHERE shop=? AND payload IS NOT NULL AND created<=?`,
      ctx.shop,
      ctx.now - 2 * day,
    );
    return (
      ctx.d.run(
        `DELETE FROM support_tickets WHERE shop=? AND rowid IN (
           SELECT rowid FROM support_tickets WHERE shop=? AND created<=? LIMIT 500)`,
        ctx.shop,
        ctx.shop,
        ctx.now - 90 * day,
      ).changes === 500
    );
  },
  load(ctx) {
    const owner = Boolean(ctx.staff.owner);
    return {
      owner,
      problems: problems(diagnose(ctx.d, ctx.env, ctx.shop, ctx.now)),
      address: supportAddress(ctx.env),
      chat: chatScript(ctx.env),
      tickets: owner
        ? ctx.d.all(
            `SELECT id,topic,state,created FROM support_tickets
             WHERE shop=? ORDER BY created DESC LIMIT 5`,
            ctx.shop,
          )
        : [],
      copy,
    };
  },
  panel: "panel.html",
};
