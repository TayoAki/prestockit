// Direct application of a confirmed kit (parity row 11).
//
// Two targets, each applied only on the merchant's own click, after a
// before/after comparison, and each with an undo of the previous values:
//
//   offer       The confirmed offer name and ship date become the offer
//               draft of one variant, through saveDraft in campaigns.js: the
//               same validation, revision check and catalog snapshot as the
//               built-in editor. A draft is local to the app. Publishing
//               stays the merchant's own step in the product list.
//
//   storefront  An app cannot write theme editor settings. The confirmed
//               notes and button labels are published as one JSON metafield
//               owned by the app installation, which the Preorder block
//               reads in Liquid (app.metafields.prestockit.wording) and uses
//               when a value is set. The block's own settings stay the
//               fallback.
//
// The metafield write follows pending_plans / recoverPlan in shop.js: the
// intent is recorded first, the mutation is sent once, the result is
// confirmed by reading it back, and an unconfirmed write is never repeated.
// While a write is unconfirmed nothing else is applied; the worker reads
// again until it is settled.
//
// Checked against shopify.dev (December 2026, Admin API 2026-10):
//   app-data metafields: metafieldsSet with ownerId = currentAppInstallation
//   id, any namespace, no access scope; readable only by the owning app
//   through GraphQL or the Liquid `app` object
//     https://shopify.dev/docs/apps/build/custom-data/ownership
//   metafieldsSet is atomic with userErrors { field message }
//     https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldsSet
//   a json metafield's `value` is an object in Liquid
//     https://shopify.dev/docs/api/liquid/objects/metafield
// Not verifiable without a store: see docs/verification/ai-assist.md.
import { z } from "zod";
import { CampaignError, manageDraft, saveDraft } from "../../campaigns.js";
import {
  LOCALES,
  kit as kitSchema,
  wording as wordingSchema,
} from "./schema.js";

export const NAMESPACE = "prestockit";
export const KEY = "wording";
export const queries = {
  read: `query AssistWording { currentAppInstallation { id metafield(namespace: "${NAMESPACE}", key: "${KEY}") { value } } }`,
  set: `mutation AssistWordingSet($metafields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message } } }`,
};
// How long an unconfirmed write may still land before it is given up.
const SETTLE_MS = 120000;
const EMPTY = { v: 1 };
const OFFER_UNDOS = 20;

const id = z.uuid();
const revision = z.int().min(1).max(1000000);
const variant = z.string().regex(/^[1-9]\d{0,23}$/);
const count = z.int().min(0).max(1000000000);
export const previewInput = z.discriminatedUnion("target", [
  z.strictObject({
    action: z.literal("assistPreview"),
    target: z.literal("offer"),
    id,
    revision,
    item: variant,
  }),
  z.strictObject({
    action: z.literal("assistPreview"),
    target: z.literal("storefront"),
    id,
    revision,
  }),
]);
// base and expect name the state the merchant compared against. Anything
// else in the meantime is a conflict, and nothing is applied.
export const applyInput = z.discriminatedUnion("target", [
  z.strictObject({
    action: z.literal("assistApply"),
    target: z.literal("offer"),
    id,
    revision,
    item: variant,
    base: count,
  }),
  z.strictObject({
    action: z.literal("assistApply"),
    target: z.literal("storefront"),
    id,
    revision,
    expect: count,
  }),
]);
export const undoInput = z.discriminatedUnion("target", [
  z.strictObject({
    action: z.literal("assistUndo"),
    target: z.literal("offer"),
    item: variant,
  }),
  z.strictObject({
    action: z.literal("assistUndo"),
    target: z.literal("storefront"),
    expect: count,
  }),
]);

export function migrateApply(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assist_wording(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      version INTEGER NOT NULL DEFAULT 0,
      live TEXT,previous TEXT,
      pending TEXT,pending_kind TEXT,pending_at INTEGER,
      updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS assist_applied(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      item TEXT NOT NULL,before TEXT,after_revision INTEGER NOT NULL,
      at INTEGER NOT NULL,PRIMARY KEY(shop,item));
  `);
}

// The storefront wording a confirmed kit asks for. Empty fields are left
// out: the block then falls back to its own setting.
export function wordingFrom(kit) {
  const filled = (object) =>
    Object.fromEntries(Object.entries(object).filter(([, value]) => value));
  const out = { v: 1 };
  const labels = filled({
    buy: kit.buttons.buyLabel,
    notify: kit.buttons.notifyLabel,
  });
  if (Object.keys(labels).length) out.labels = labels;
  for (const entry of kit.copy) {
    const notes = filled({
      preorderNote: entry.preorderNote,
      alertNote: entry.alertNote,
      signupNote: entry.signupNote,
    });
    if (Object.keys(notes).length) out[entry.locale] = notes;
  }
  // The same sanitiser and limits as a manual edit, once more.
  return wordingSchema.parse(out);
}

const fields = [
  ["labels", "buy"],
  ["labels", "notify"],
  ...LOCALES.flatMap((code) =>
    ["preorderNote", "alertNote", "signupNote"].map((key) => [code, key]),
  ),
];
// One entry per field that differs. "" means "the theme setting is used".
export function wordingChanges(before, after) {
  return fields
    .map(([group, key]) => ({
      group,
      key,
      before: before?.[group]?.[key] ?? "",
      after: after?.[group]?.[key] ?? "",
    }))
    .filter((change) => change.before !== change.after);
}

// Shopify may store JSON with other spacing or key order.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
function same(left, right) {
  try {
    return (
      JSON.stringify(canonical(JSON.parse(left))) ===
      JSON.stringify(canonical(JSON.parse(right)))
    );
  } catch {
    return false;
  }
}
const parse = (text) => {
  if (!text) return null;
  const parsed = wordingSchema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : null;
};

const row = (ctx) =>
  ctx.d.one("SELECT * FROM assist_wording WHERE shop=?", ctx.shop);
export function wordingView(ctx) {
  const state = row(ctx);
  return {
    version: state?.version ?? 0,
    live: parse(state?.live) ?? EMPTY,
    pending: Boolean(state?.pending),
    canUndo: Boolean(state?.previous) && !state?.pending,
  };
}

// The outcome of a write, decided only by what Shopify holds now.
function settle(ctx, stored) {
  const state = row(ctx);
  if (!state?.pending) return { ok: true, wording: wordingView(ctx) };
  if (stored !== null && same(stored, state.pending)) {
    ctx.d.run(
      `UPDATE assist_wording SET live=pending,
         previous=CASE WHEN pending_kind='apply' THEN coalesce(live,?) ELSE NULL END,
         version=version+1,pending=NULL,pending_kind=NULL,pending_at=NULL,updated=?
       WHERE shop=?`,
      JSON.stringify(EMPTY),
      ctx.now,
      ctx.shop,
    );
    return { ok: true, wording: wordingView(ctx) };
  }
  // Not there. A request whose answer was lost may still land for a short
  // while, so nothing else is written until then.
  if (ctx.now - state.pending_at < SETTLE_MS)
    return { ok: false, reason: "pending" };
  forget(ctx);
  return { ok: false, reason: "not_saved", wording: wordingView(ctx) };
}
function forget(ctx) {
  ctx.d.run(
    "UPDATE assist_wording SET pending=NULL,pending_kind=NULL,pending_at=NULL,updated=? WHERE shop=?",
    ctx.now,
    ctx.shop,
  );
}
async function readBack(ctx, g) {
  let answer;
  try {
    answer = await g(queries.read);
  } catch {
    return { ok: false, reason: "pending" };
  }
  if (!answer?.currentAppInstallation) return { ok: false, reason: "pending" };
  return settle(ctx, answer.currentAppInstallation.metafield?.value ?? null);
}

// Called from tick and before every new write: settle what is unconfirmed
// by reading. Never writes to Shopify.
export async function reconcileWording(ctx, g) {
  if (!row(ctx)?.pending) return { ok: true };
  return readBack(ctx, g);
}

async function publish(ctx, next, kind) {
  const g = await ctx.offline();
  const earlier = await reconcileWording(ctx, g);
  if (!earlier.ok && earlier.reason === "pending") return earlier;
  let owner;
  try {
    owner = (await g(queries.read))?.currentAppInstallation?.id;
  } catch {
    owner = null;
  }
  // Nothing was sent, so nothing is pending.
  if (typeof owner !== "string" || !owner)
    return { ok: false, reason: "shopify" };
  const value = JSON.stringify(next);
  // Intent first.
  ctx.d.run(
    `INSERT INTO assist_wording(shop,pending,pending_kind,pending_at,updated) VALUES(?,?,?,?,?)
     ON CONFLICT(shop) DO UPDATE SET pending=excluded.pending,
       pending_kind=excluded.pending_kind,pending_at=excluded.pending_at,updated=excluded.updated`,
    ctx.shop,
    value,
    kind,
    ctx.now,
    ctx.now,
  );
  // Sent once. graphql() in shop.js never retries a mutation.
  try {
    const answer = await g(queries.set, {
      metafields: [
        { ownerId: owner, namespace: NAMESPACE, key: KEY, type: "json", value },
      ],
    });
    if (answer?.metafieldsSet?.userErrors?.length) {
      // metafieldsSet is all-or-nothing: a user error is a definite refusal.
      forget(ctx);
      console.error("assist wording refused");
      return { ok: false, reason: "refused", wording: wordingView(ctx) };
    }
  } catch {
    // Unknown. Only the read below, or a later one, decides.
  }
  return readBack(ctx, g);
}

function confirmedKit(ctx, input) {
  const draft = ctx.d.one(
    "SELECT * FROM assist_drafts WHERE shop=? AND id=?",
    ctx.shop,
    input.id,
  );
  if (!draft) return { reason: "gone" };
  if (draft.revision !== input.revision) return { reason: "conflict" };
  // Only wording the merchant confirmed, at the revision they confirmed.
  if (draft.state !== "confirmed") return { reason: "unconfirmed" };
  const parsed = kitSchema.safeParse(ctx.v.open(ctx.shop, draft.kit).kit);
  return parsed.success ? { kit: parsed.data } : { reason: "invalid" };
}

const latest = (ctx, item) =>
  ctx.d.one(
    "SELECT * FROM draft_history WHERE shop=? AND id=? ORDER BY revision DESC LIMIT 1",
    ctx.shop,
    item,
  );
function offerState(ctx, item) {
  const product = ctx.d.one(
    "SELECT * FROM items WHERE shop=? AND id=?",
    ctx.shop,
    item,
  );
  if (!product) return null;
  const draft = latest(ctx, item);
  return {
    product,
    base: draft?.revision ?? 0,
    before: draft?.name ? { name: draft.name, date: draft.date } : null,
  };
}
const applied = (ctx, item) =>
  ctx.d.one(
    "SELECT * FROM assist_applied WHERE shop=? AND item=?",
    ctx.shop,
    item,
  );
// An undo is offered only while the draft is still the one this wrote.
const undoable = (ctx, item) => {
  const record = applied(ctx, item);
  return Boolean(
    record && latest(ctx, item)?.revision === record.after_revision,
  );
};
function offerChanges(before, after) {
  return ["name", "date"]
    .map((key) => ({ key, before: before?.[key] ?? "", after: after[key] }))
    .filter((change) => change.before !== change.after);
}
// The built-in refusals (draft_conflict, elapsed_date, ...) by their code.
function guarded(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof CampaignError)
      return { ok: false, reason: error.message };
    if (error instanceof z.ZodError) return { ok: false, reason: "invalid" };
    throw error;
  }
}

export function preview(ctx) {
  const input = previewInput.parse(ctx.body);
  const source = confirmedKit(ctx, input);
  if (!source.kit) return { ok: false, reason: source.reason };
  if (input.target === "storefront") {
    const current = wordingView(ctx);
    const after = wordingFrom(source.kit);
    return {
      ok: true,
      target: "storefront",
      expect: current.version,
      pending: current.pending,
      canUndo: current.canUndo,
      changes: wordingChanges(current.live, after),
    };
  }
  const state = offerState(ctx, input.item);
  if (!state) return { ok: false, reason: "gone" };
  const { name, shipDate } = source.kit.offer;
  if (!shipDate) return { ok: false, reason: "no_date" };
  return {
    ok: true,
    target: "offer",
    item: input.item,
    base: state.base,
    canUndo: undoable(ctx, input.item),
    changes: offerChanges(state.before, { name, date: shipDate }),
  };
}

export async function apply(ctx) {
  const input = applyInput.parse(ctx.body);
  const source = confirmedKit(ctx, input);
  if (!source.kit) return { ok: false, reason: source.reason };
  if (input.target === "storefront") {
    const current = wordingView(ctx);
    if (current.pending) {
      const earlier = await reconcileWording(ctx, await ctx.offline());
      if (!earlier.ok) return earlier;
    }
    if (wordingView(ctx).version !== input.expect)
      return { ok: false, reason: "conflict" };
    return publish(ctx, wordingFrom(source.kit), "apply");
  }
  const state = offerState(ctx, input.item);
  if (!state) return { ok: false, reason: "gone" };
  const { name, shipDate } = source.kit.offer;
  if (!shipDate) return { ok: false, reason: "no_date" };
  if (state.base !== input.base) return { ok: false, reason: "conflict" };
  return guarded(() => {
    const saved = saveDraft(ctx.d, ctx.shop, state.product, {
      action: "saveDraft",
      id: input.item,
      date: shipDate,
      revision: input.base,
      name,
    });
    ctx.d.run(
      `INSERT INTO assist_applied(shop,item,before,after_revision,at) VALUES(?,?,?,?,?)
       ON CONFLICT(shop,item) DO UPDATE SET before=excluded.before,
         after_revision=excluded.after_revision,at=excluded.at`,
      ctx.shop,
      input.item,
      state.before ? JSON.stringify(state.before) : null,
      saved.revision,
      ctx.now,
    );
    ctx.d.run(
      `DELETE FROM assist_applied WHERE shop=? AND item NOT IN(
         SELECT item FROM assist_applied WHERE shop=? ORDER BY at DESC,rowid DESC LIMIT ?)`,
      ctx.shop,
      ctx.shop,
      OFFER_UNDOS,
    );
    return { ok: true, target: "offer", draft: saved, canUndo: true };
  });
}

export async function undo(ctx) {
  const input = undoInput.parse(ctx.body);
  if (input.target === "storefront") {
    if (row(ctx)?.pending) {
      const earlier = await reconcileWording(ctx, await ctx.offline());
      if (!earlier.ok) return earlier;
    }
    const state = row(ctx);
    if (!state?.previous) return { ok: false, reason: "nothing" };
    if (state.version !== input.expect)
      return { ok: false, reason: "conflict" };
    return publish(ctx, parse(state.previous) ?? EMPTY, "undo");
  }
  const record = applied(ctx, input.item);
  const state = offerState(ctx, input.item);
  if (!record || !state) return { ok: false, reason: "nothing" };
  // Edited since: the merchant's later change is not overwritten.
  if (state.base !== record.after_revision)
    return { ok: false, reason: "changed" };
  return guarded(() => {
    const before = record.before ? JSON.parse(record.before) : null;
    const result = before
      ? {
          draft: saveDraft(ctx.d, ctx.shop, state.product, {
            action: "saveDraft",
            id: input.item,
            date: before.date,
            revision: record.after_revision,
            name: before.name,
          }),
        }
      : // There was no draft before: remove the one this created, through
        // the built-in delete and its own checks.
        manageDraft(ctx.d, ctx.shop, ctx.subject, ctx.env.DATA_KEY, {
          action: "deleteDraft",
          id: input.item,
          revision: record.after_revision,
        });
    ctx.d.run(
      "DELETE FROM assist_applied WHERE shop=? AND item=?",
      ctx.shop,
      input.item,
    );
    return { ok: true, target: "offer", ...result, canUndo: false };
  });
}
