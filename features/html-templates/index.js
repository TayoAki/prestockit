// Raw HTML email templates (parity row 78).
//
// A merchant writes the HTML of the restock, delay and confirmation mail.
// The HTML is sanitised on save and again on every send, required elements
// are enforced, and any render error sends the built-in message instead.
// See sanitize.js for the allowlist and render.js for the send hook
// (applyHtmlTemplate), which a send path calls with its finished message.
//
// The admin body limit is 4 kB, so the editor uploads the source in parts
// (htmlTemplatesPart) and then asks for it to be checked and saved as the
// draft (htmlTemplatesSave). Nothing is sent from a draft: only Publish
// makes a template live.
//
// This feature stores merchant-authored markup only, no buyer or order data.
// The rows are purged with the store row (ON DELETE CASCADE).
import { z } from "zod";
import { kinds, required, variables } from "./sanitize.js";
import {
  inspect,
  locales,
  previewDocument,
  subjectProblems,
  subjectSchema,
} from "./render.js";

export const maxSource = 64000;
const partSize = 3000;
const kind = z.enum(kinds);
const locale = z.enum(locales);
const target = { kind, locale };

const partInput = z.strictObject({
  action: z.literal("htmlTemplatesPart"),
  ...target,
  index: z.int().min(0).max(63),
  data: z.string().min(1).max(partSize),
});
const saveInput = z.strictObject({
  action: z.literal("htmlTemplatesSave"),
  ...target,
  parts: z.int().min(1).max(64),
  subject: subjectSchema,
});
const previewInput = z.strictObject({
  action: z.literal("htmlTemplatesPreview"),
  ...target,
  source: z.enum(["draft", "live"]),
});
const simple = (action) =>
  z.strictObject({ action: z.literal(action), ...target });

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS html_templates(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL,locale TEXT NOT NULL,
      staging TEXT,staging_parts INTEGER NOT NULL DEFAULT 0,
      source TEXT,draft TEXT,draft_subject TEXT NOT NULL DEFAULT '',
      live TEXT,live_subject TEXT NOT NULL DEFAULT '',
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,kind,locale));
  `);
}

const read = (ctx, key) =>
  ctx.d.one(
    "SELECT * FROM html_templates WHERE shop=? AND kind=? AND locale=?",
    ctx.shop,
    key.kind,
    key.locale,
  );

// Receive one part of the source. Parts arrive in order from 0. Repeating
// the last accepted part is harmless, so a retried request cannot corrupt
// or duplicate text.
function part(ctx) {
  const input = partInput.parse(ctx.body);
  const row = read(ctx, input);
  if (input.index === 0) {
    ctx.d.run(
      `INSERT INTO html_templates(shop,kind,locale,staging,staging_parts,updated) VALUES(?,?,?,?,1,?)
       ON CONFLICT(shop,kind,locale) DO UPDATE SET staging=excluded.staging,staging_parts=1`,
      ctx.shop,
      input.kind,
      input.locale,
      input.data,
      ctx.now,
    );
    return { ok: true, parts: 1 };
  }
  const have = row?.staging_parts ?? 0;
  if (input.index === have - 1 && row.staging.endsWith(input.data))
    return { ok: true, parts: have };
  if (input.index !== have || !have)
    return { ok: false, reason: "out_of_order", parts: have };
  if (row.staging.length + input.data.length > maxSource)
    return { ok: false, reason: "too_large", parts: have };
  ctx.d.run(
    "UPDATE html_templates SET staging=staging||?,staging_parts=staging_parts+1 WHERE shop=? AND kind=? AND locale=?",
    input.data,
    ctx.shop,
    input.kind,
    input.locale,
  );
  return { ok: true, parts: have + 1 };
}

function problems(checked, subject, key) {
  return [
    ...checked.missing.map((name) => ({ code: "missing", name })),
    ...checked.unknown.map((name) => ({ code: "unknown_variable", name })),
    ...subjectProblems(subject, key).map((name) => ({
      code: "subject_variable",
      name,
    })),
    ...(checked.html.length > 200000 ? [{ code: "too_large" }] : []),
  ];
}

// Check the uploaded source and keep it as the draft. A draft with errors
// is not saved: the answer lists what to fix, in codes the editor explains.
function save(ctx) {
  const input = saveInput.parse(ctx.body);
  const row = read(ctx, input);
  if (!row?.staging || row.staging_parts !== input.parts)
    return { ok: false, reason: "upload_incomplete" };
  const checked = inspect(row.staging, input.kind, ctx.shop);
  const errors = problems(checked, input.subject, input.kind);
  if (errors.length)
    return { ok: false, reason: "invalid", errors, removed: checked.removed };
  ctx.d.run(
    `UPDATE html_templates SET source=staging,draft=?,draft_subject=?,staging=NULL,staging_parts=0,updated=?
     WHERE shop=? AND kind=? AND locale=?`,
    checked.html,
    input.subject.trim(),
    ctx.now,
    ctx.shop,
    input.kind,
    input.locale,
  );
  return {
    ok: true,
    removed: checked.removed,
    preview: previewDocument(
      checked.html,
      input.subject.trim(),
      ctx.shop,
      input.kind,
      input.locale,
    ),
  };
}

function preview(ctx) {
  const input = previewInput.parse(ctx.body);
  const row = read(ctx, input);
  const html = row?.[input.source];
  if (!html) return { ok: false, reason: "nothing_saved" };
  try {
    return {
      ok: true,
      preview: previewDocument(
        html,
        row[input.source + "_subject"],
        ctx.shop,
        input.kind,
        input.locale,
      ),
    };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

// The editor's copy of a template: what the merchant typed, and what is
// stored after sanitising.
function open(ctx) {
  const input = simple("htmlTemplatesOpen").parse(ctx.body);
  const row = read(ctx, input);
  return {
    ok: true,
    source: row?.source ?? row?.draft ?? "",
    subject: row?.draft_subject ?? "",
    hasDraft: Boolean(row?.draft),
    live: Boolean(row?.live),
    inSync:
      Boolean(row?.live) &&
      row.live === row.draft &&
      row.live_subject === row.draft_subject,
  };
}

function publish(ctx) {
  const input = simple("htmlTemplatesPublish").parse(ctx.body);
  const row = read(ctx, input);
  if (!row?.draft) return { ok: false, reason: "nothing_saved" };
  // Checked again at the moment it goes live.
  const checked = inspect(row.draft, input.kind, ctx.shop);
  const errors = problems(checked, row.draft_subject, input.kind);
  if (errors.length) return { ok: false, reason: "invalid", errors };
  try {
    previewDocument(
      checked.html,
      row.draft_subject,
      ctx.shop,
      input.kind,
      input.locale,
    );
  } catch {
    return { ok: false, reason: "invalid", errors: [] };
  }
  ctx.d.run(
    "UPDATE html_templates SET live=?,live_subject=draft_subject,updated=? WHERE shop=? AND kind=? AND locale=?",
    checked.html,
    ctx.now,
    ctx.shop,
    input.kind,
    input.locale,
  );
  return { ok: true };
}

// Back to the built-in design. The draft is kept.
function unpublish(ctx) {
  const input = simple("htmlTemplatesUnpublish").parse(ctx.body);
  ctx.d.run(
    "UPDATE html_templates SET live=NULL,live_subject='',updated=? WHERE shop=? AND kind=? AND locale=?",
    ctx.now,
    ctx.shop,
    input.kind,
    input.locale,
  );
  return { ok: true };
}

function remove(ctx) {
  const input = simple("htmlTemplatesDelete").parse(ctx.body);
  ctx.d.run(
    "DELETE FROM html_templates WHERE shop=? AND kind=? AND locale=?",
    ctx.shop,
    input.kind,
    input.locale,
  );
  return { ok: true };
}

function load(ctx) {
  return {
    canEdit: Boolean(ctx.staff?.canEdit),
    kinds,
    locales,
    partSize,
    maxSource,
    variables,
    required,
    templates: ctx.d
      .all(
        "SELECT kind,locale,draft IS NOT NULL draft,live IS NOT NULL live FROM html_templates WHERE shop=? ORDER BY kind,locale",
        ctx.shop,
      )
      .map((row) => ({
        kind: row.kind,
        locale: row.locale,
        draft: Boolean(row.draft),
        live: Boolean(row.live),
      })),
  };
}

// Abandoned uploads are dropped after a day. They hold merchant markup
// only, but there is no reason to keep them.
function expire(ctx) {
  ctx.d.run(
    "UPDATE html_templates SET staging=NULL,staging_parts=0 WHERE shop=? AND staging IS NOT NULL AND updated<=?",
    ctx.shop,
    ctx.now - 86400000,
  );
  return (
    ctx.d.run(
      `DELETE FROM html_templates WHERE rowid IN (
        SELECT rowid FROM html_templates WHERE shop=? AND staging IS NULL
        AND draft IS NULL AND live IS NULL LIMIT 500)`,
      ctx.shop,
    ).changes === 500
  );
}

export default {
  name: "html-templates",
  flag: "FEATURE_HTML_TEMPLATES",
  migrate,
  actions: {
    htmlTemplatesPart: { handler: part },
    htmlTemplatesSave: { handler: save },
    htmlTemplatesPreview: { canEdit: false, handler: preview },
    htmlTemplatesOpen: { canEdit: false, handler: open },
    htmlTemplatesPublish: { handler: publish },
    htmlTemplatesUnpublish: { handler: unpublish },
    htmlTemplatesDelete: { handler: remove },
  },
  expire,
  load,
  panel: "panel.html",
};
