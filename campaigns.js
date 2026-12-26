import { remotePlacement } from "./placement-relay.js";
import {
  fromStock,
  stockSourceIds,
  verifyOwnedGroup,
  verifyPublished,
} from "./shop.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { z } from "zod";

export function migrateCampaigns(db) {
  // Earlier local catalogs lacked a storefront URL. Only a later Shopify
  // sync may supply it, so historical rows cannot inherit placement proof.
  if (
    !db
      .prepare("pragma table_info(items)")
      .all()
      .some((c) => c.name === "url")
  )
    db.exec("alter table items add column url TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS installations(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      generation TEXT NOT NULL UNIQUE, installed INTEGER);
    CREATE TRIGGER IF NOT EXISTS new_install AFTER INSERT ON stores BEGIN
      INSERT INTO installations(shop,generation,installed) VALUES(new.shop,lower(hex(randomblob(16))),unixepoch()*1000);
    END;
    INSERT OR IGNORE INTO installations(shop,generation) SELECT shop,lower(hex(randomblob(16))) FROM stores;
    CREATE TABLE IF NOT EXISTS catalog_meta(
      shop TEXT NOT NULL, id TEXT NOT NULL, sku TEXT, price TEXT, currency TEXT,
      template TEXT NOT NULL, handle TEXT, PRIMARY KEY(shop,id),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS catalog_health(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      attempted INTEGER NOT NULL, completed INTEGER, state TEXT NOT NULL);
    -- Older installations have no installation date. A current scan is
    -- evidence for this catalog only, never for historical report coverage.
    CREATE TABLE IF NOT EXISTS catalog_binding(
      shop TEXT PRIMARY KEY REFERENCES catalog_health(shop) ON DELETE CASCADE,
      generation TEXT NOT NULL, scan TEXT NOT NULL,
      attempted INTEGER NOT NULL, completed INTEGER);
    CREATE TRIGGER IF NOT EXISTS clear_catalog_binding AFTER UPDATE OF generation ON installations
      WHEN new.generation IS NOT old.generation BEGIN
      DELETE FROM catalog_binding WHERE shop=old.shop;
    END;
    CREATE TABLE IF NOT EXISTS end_schedule(
      shop TEXT NOT NULL,id TEXT NOT NULL,plan TEXT NOT NULL,ends INTEGER NOT NULL,
      PRIMARY KEY(shop,id),FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE TRIGGER IF NOT EXISTS end_schedule_cleanup AFTER UPDATE OF plan ON items
      WHEN new.plan IS NOT old.plan BEGIN
        DELETE FROM end_schedule WHERE shop=new.shop AND id=new.id;
    END;
    CREATE TABLE IF NOT EXISTS lifecycle(
      shop TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL,
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS lifecycle_recent ON lifecycle(shop,id,at);
    CREATE TRIGGER IF NOT EXISTS lifecycle_pause AFTER UPDATE OF plan ON items
      WHEN old.plan IS NOT NULL AND new.plan IS NULL BEGIN
      INSERT INTO lifecycle VALUES(new.shop,new.id,case when old.eta||'T12:00:00.000Z'<=strftime('%Y-%m-%dT%H:%M:%fZ','now') then 'expired' else 'paused' end,unixepoch()*1000);
    END;
    CREATE TABLE IF NOT EXISTS draft_reviews(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      actor TEXT NOT NULL, proof TEXT NOT NULL,
      staged INTEGER NOT NULL, ids TEXT NOT NULL CHECK(json_valid(ids)),
      PRIMARY KEY(shop,actor,proof));
    CREATE INDEX IF NOT EXISTS draft_review_age ON draft_reviews(shop,staged);
    CREATE TABLE IF NOT EXISTS draft_history(
      shop TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
      name TEXT NOT NULL, date TEXT NOT NULL, saved INTEGER NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY(shop,id,revision),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS draft_events(
      shop TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('draft_deleted','draft_duplicated','draft_restored')),
      actor TEXT NOT NULL,source TEXT NOT NULL,source_revision INTEGER NOT NULL,
      PRIMARY KEY(shop,id,revision),
      FOREIGN KEY(shop,id,revision) REFERENCES draft_history(shop,id,revision) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS placement_checks(
      shop TEXT NOT NULL,id TEXT NOT NULL,theme TEXT NOT NULL,template TEXT NOT NULL,
      product TEXT NOT NULL, surface TEXT NOT NULL, checked INTEGER NOT NULL,
      outcome TEXT NOT NULL, PRIMARY KEY(shop,id,surface),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    -- Keep the eight-column receipt format for rollback. Pre-migration
    -- receipts have no target binding and require a fresh inspection.
    CREATE TABLE IF NOT EXISTS placement_attempts(
      shop TEXT NOT NULL,id TEXT NOT NULL,surface TEXT NOT NULL,nonce TEXT NOT NULL,
      generation TEXT NOT NULL,product TEXT NOT NULL,template TEXT NOT NULL,handle TEXT NOT NULL,url TEXT NOT NULL,
      PRIMARY KEY(shop,id,surface),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE VIEW IF NOT EXISTS placement_targets AS
      SELECT a.* FROM placement_attempts a JOIN installations t USING(shop)
      JOIN items i USING(shop,id) JOIN catalog_meta c USING(shop,id)
      WHERE a.generation=t.generation AND a.product=i.product_gid AND a.url=i.url
        AND a.handle=c.handle AND a.template=c.template;
    CREATE VIEW IF NOT EXISTS placement_receipts AS
      SELECT p.*,a.nonce FROM placement_checks p
      JOIN placement_targets a USING(shop,id,surface,product,template);
    CREATE TRIGGER IF NOT EXISTS placement_cancel AFTER DELETE ON placement_attempts BEGIN
      DELETE FROM placement_checks WHERE shop=old.shop AND id=old.id AND surface=old.surface;
    END;
    CREATE TRIGGER IF NOT EXISTS placement_forget AFTER DELETE ON placement_checks BEGIN
      DELETE FROM placement_attempts WHERE shop=old.shop AND id=old.id AND surface=old.surface;
    END;
    CREATE TRIGGER IF NOT EXISTS placement_install AFTER UPDATE OF generation ON installations
      WHEN new.generation IS NOT old.generation BEGIN
      DELETE FROM placement_attempts WHERE shop=old.shop;
    END;
    -- A sync rebuilds catalog_meta, so compare the completed catalog
    -- rather than revoking checks on the temporary removal of every row.
    CREATE TRIGGER IF NOT EXISTS placement_refresh AFTER UPDATE OF state ON catalog_health
      WHEN new.state='ready' BEGIN
      DELETE FROM placement_attempts WHERE shop=new.shop AND NOT EXISTS (
        SELECT 1 FROM placement_targets a WHERE a.shop=placement_attempts.shop
          AND a.id=placement_attempts.id AND a.surface=placement_attempts.surface);
    END;
    DELETE FROM placement_checks WHERE NOT EXISTS (
      SELECT 1 FROM placement_targets a WHERE a.shop=placement_checks.shop AND a.id=placement_checks.id
        AND a.surface=placement_checks.surface AND a.product=placement_checks.product
        AND a.template=placement_checks.template);
    CREATE TABLE IF NOT EXISTS offer_changes(
      shop TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,
      phase TEXT NOT NULL, changed INTEGER NOT NULL, plan TEXT, PRIMARY KEY(shop,id,revision,operation),
      FOREIGN KEY(shop,id,revision) REFERENCES draft_history(shop,id,revision) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS catalog_family ON items(shop,product_gid);
    CREATE INDEX IF NOT EXISTS catalog_sku ON catalog_meta(shop,sku COLLATE NOCASE);
  `);
  if (
    !db
      .prepare("pragma table_info(catalog_meta)")
      .all()
      .some((c) => c.name === "group_ref")
  )
    db.exec("alter table catalog_meta add column group_ref TEXT");
  if (
    !db
      .prepare("pragma table_info(catalog_meta)")
      .all()
      .some((c) => c.name === "options")
  )
    db.exec(
      "alter table catalog_meta add column options TEXT CHECK(json_valid(options) OR options IS NULL)",
    );
}

export function catalogInfo(d, shop, items, owner = false) {
  const disabled = owner
    ? new Set(
        d
          .all(
            "select id from alert_preferences where shop=? and enabled=0",
            shop,
          )
          .map((p) => p.id),
      )
    : null;
  const byId = new Map(
    d
      .all(
        `SELECT c.*,(select ends from end_schedule where shop=c.shop and id=c.id) ends,(select kind from lifecycle l where l.shop=c.shop and l.id=c.id and l.at>coalesce(h.saved,0) order by at desc limit 1) lastPhase,h.date,h.revision,h.name,h.saved,p.checked,p.outcome,p.theme,
      ${deletable} AS deletable
    FROM catalog_meta c LEFT JOIN draft_history h ON h.shop=c.shop AND h.id=c.id
      AND h.revision=(SELECT max(revision) FROM draft_history WHERE shop=c.shop AND id=c.id)
    LEFT JOIN placement_checks p ON p.shop=c.shop AND p.id=c.id AND p.surface='live'
      AND EXISTS (SELECT 1 FROM placement_targets a WHERE a.shop=p.shop AND a.id=p.id
        AND a.surface=p.surface AND a.product=p.product AND a.template=p.template)
    WHERE c.shop=?`,
        shop,
      )
      .map((r) => [r.id, r]),
  );
  return items.map((i) => {
    const row = byId.get(i.id);
    const extra = {
      options: row?.options ? JSON.parse(row.options) : [],
      ...(disabled ? { waitlistEnabled: !disabled.has(i.id) } : {}),
    };
    if (!row) return { ...i, ...extra };
    const {
      sku,
      price,
      currency,
      template,
      date,
      revision,
      name,
      saved,
      theme,
      outcome,
      checked,
    } = row;
    return {
      ...i,
      ...extra,
      groupMismatch: Boolean(
        i.plan && (!row.group_ref || i.groupid !== row.group_ref),
      ),
      lastPhase: row.lastPhase,
      ends: row.ends,
      sku,
      price,
      currency,
      template,
      draft: revision && name ? { date, revision, name, saved } : null,
      ...(revision && !name ? { deletedRevision: revision } : {}),
      ...(row.deletable ? { canDeleteDraft: true } : {}),
      placement: checked ? { theme, outcome, checked } : null,
    };
  });
}
function fault(error, status = 409) {
  throw new CampaignError(error, status);
}
export class CampaignError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

// Check the entire product. A sibling can be part of a Shopify bundle even
// when this variant is sold by itself. This cannot detect external bundlers.
export const productStructure = `query ProductStructure($id: ID!) {
 product(id: $id) {
   id
   combinedListingRole
   hasVariantsThatRequiresComponents
   productComponents(first: 1) { nodes { __typename } pageInfo { hasNextPage } }
   productParents(first: 1) { nodes { id } pageInfo { hasNextPage } }
 }
}`;
const productId = z.string().regex(/^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/);
const structureInput = z.strictObject({
  action: z.literal("productStructure"),
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  product: productId,
});
const links = (node) =>
  z
    .object({
      nodes: z.array(node).max(1),
      pageInfo: z.object({ hasNextPage: z.boolean() }),
    })
    .refine((x) => x.nodes.length !== 0 || !x.pageInfo.hasNextPage);
const structureResult = z.object({
  id: productId,
  combinedListingRole: z.enum(["PARENT", "CHILD"]).nullable(),
  hasVariantsThatRequiresComponents: z.boolean(),
  productComponents: links(z.object({ __typename: z.string().min(1) })),
  productParents: links(z.object({ id: productId })),
});

async function inspectStructure(g, id) {
  try {
    if (productId.safeParse(id).success) {
      const result = await g(productStructure, { id });
      const p = structureResult.parse(result?.product);
      if (p.id === id)
        return {
          listing: p.combinedListingRole,
          bundle:
            p.hasVariantsThatRequiresComponents ||
            p.productComponents.nodes.length > 0,
          component: p.productParents.nodes.length > 0,
        };
    }
  } catch {
    // Discard provider errors, unexpected connections and partial data.
  }
  fault("structure_unverified", 503);
}
export async function requireStandaloneProduct(g, id) {
  const x = await inspectStructure(g, id);
  if (x.listing !== null || x.bundle || x.component)
    fault("structure_conflict");
}
export async function checkProductStructure(d, shop, g, body) {
  const { id, product } = structureInput.parse(body);
  const generation = () =>
    d.one(
      `select a.generation from installations a join items i using(shop)
  where i.shop=? and i.id=? and i.product_gid=? and i.url is not null`,
      shop,
      id,
      product,
    )?.generation;
  const before = generation();
  if (!before) fault("draft_conflict");
  const state = await inspectStructure(g, product);
  if (generation() !== before) fault("draft_conflict");
  return { id, product, ...state };
}

function current(d, shop, id) {
  return d.one(
    "SELECT * FROM draft_history WHERE shop=? AND id=? ORDER BY revision DESC LIMIT 1",
    shop,
    id,
  );
}
// A formerly published line can have no active allocation after a pause.
// Never discard it or a line with checkout or recovery history.
const deletable = `EXISTS (
    SELECT 1 FROM items i WHERE i.shop=c.shop AND i.id=c.id AND i.url IS NOT NULL
    AND i.plan IS NULL AND i.groupid IS NULL AND i.eta IS NULL AND i.has_group=0
    AND i.planonly=0 AND c.group_ref IS NULL
    AND NOT EXISTS(SELECT 1 FROM protections x WHERE x.shop=i.shop AND x.id=i.id)
    AND NOT EXISTS(SELECT 1 FROM lifecycle l WHERE l.shop=i.shop AND l.id=i.id)
    AND NOT EXISTS(SELECT 1 FROM offer_changes o WHERE o.shop=i.shop AND o.id=i.id)
    AND NOT EXISTS(SELECT 1 FROM pending_plans p WHERE p.shop=i.shop AND p.id=i.id)
    AND NOT EXISTS(SELECT 1 FROM launches l WHERE l.shop=i.shop AND l.id=i.id)
  )`;
function familyFingerprint(family) {
  return createHash("sha256").update(JSON.stringify(family)).digest("hex");
}
// Reconfirm after any catalog or sibling change. A draft is never a Shopify write.
function snapshot(d, shop, item) {
  // The family index is named so that the ORDER BY cannot turn this into a
  // walk over every variant of the shop (same rows, same order).
  const family = d.all(
    `SELECT i.id,i.product_gid,i.stock,i.policy,i.planonly,i.variant_count,i.has_group,i.plan,
     i.title,i.groupid,i.eta,c.price,c.currency,c.template,c.handle,c.sku,c.options,c.group_ref,
     exists(select 1 from protections x where x.shop=i.shop and x.id=i.id) owned
     FROM items i INDEXED BY catalog_family JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id
     WHERE i.shop=? AND i.product_gid=? AND i.url IS NOT NULL ORDER BY i.id`,
    shop,
    item.product_gid,
  );
  const line = family.find((x) => x.id === item.id);
  if (
    !line ||
    !item.url ||
    !item.product_gid ||
    !line.currency ||
    !line.price ||
    !line.handle
  )
    fault("ineligible");
  return {
    line,
    family,
    fingerprint: familyFingerprint(family),
  };
}

export function assertOfferFields(
  body,
  action,
  context = false,
  internal = false,
) {
  const options = {
    saveDraft: ["name", "revision"],
    protect: ["revision", "capacity", "channels"],
    publish: ["revision", "capacity", "channels"],
    changeDate: ["plan", "previous"],
  };
  if (!Object.hasOwn(options, action)) return;
  const allowed = ["action", "id", "date", ...options[action]];
  if (context) allowed.push("resource");
  if (internal) allowed.push("name");
  if (Object.keys(body).some((key) => !allowed.includes(key)))
    fault("unsupported_terms", 400);
}
const draftName = z.string().trim().min(1).max(120);
const draftLine = {
  date: z.iso.date(),
  revision: z.number().int().nonnegative(),
};
function appendDraft(d, shop, row, saved, fingerprint) {
  const { id, name, date, revision } = row;
  d.run(
    "INSERT INTO draft_history(shop,id,revision,name,date,saved,fingerprint) VALUES(?,?,?,?,?,?,?)",
    shop,
    id,
    revision + 1,
    name,
    date,
    saved,
    fingerprint,
  );
}
export function saveDraft(d, shop, item, body) {
  assertOfferFields(body, "saveDraft", true);
  const { date, revision, name } = z
    .object({ ...draftLine, name: draftName })
    .parse(body);
  if (!(Date.parse(date + "T12:00Z") > Date.now())) fault("elapsed_date", 422);
  const { fingerprint } = snapshot(d, shop, item);
  const saved = Date.now();
  d.atomic(() => {
    if ((current(d, shop, item.id)?.revision ?? 0) !== revision)
      fault("draft_conflict");
    appendDraft(
      d,
      shop,
      { id: item.id, name, date, revision },
      saved,
      fingerprint,
    );
  });
  return { name, date, revision: revision + 1, saved };
}

const variantId = z.string().regex(/^[1-9]\d{0,23}$/);
const familyDraft = z.strictObject({
  action: z.literal("saveFamilyDraft"),
  id: variantId,
  product: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/),
  name: draftName,
  lines: z
    .array(z.strictObject({ id: variantId, ...draftLine }))
    .min(1)
    .max(50),
});

// Revisions are per variant, exactly as for a single draft. The anchor identifies
// the product being edited and need not be one of the selected sizes.
export function saveFamilyDraft(d, shop, body) {
  const parsed = familyDraft.parse(body);
  let result;
  d.atomic(() => {
    result = writeFamilyDraft(d, shop, parsed);
  });
  return result;
}
// Both editors hold a single lock while checking the whole target family.
function writeFamilyDraft(d, shop, { id, product, name, lines }) {
  const selected = new Set(lines.map((line) => line.id));
  if (selected.size !== lines.length) fault("duplicate_variant", 422);
  const savedDrafts = [];
  let draft;
  const saved = Date.now();
  // Local drafts can use the last complete snapshot during an outage.
  // Publication still needs fresh checks for every individual revision.
  const anchor = d.one(
    `SELECT i.* FROM items i JOIN catalog_health h USING(shop)
       WHERE i.shop=? AND i.id=? AND i.product_gid=? AND i.url IS NOT NULL
       AND h.completed BETWEEN 1 AND ?`,
    shop,
    id,
    product,
    saved,
  );
  if (!anchor) fault("draft_conflict");
  const { family, fingerprint } = snapshot(d, shop, anchor);
  const members = new Set(family.map((s) => s.id));
  if (lines.some((row) => !members.has(row.id))) fault("draft_conflict");
  if (
    family.length !== anchor.variant_count ||
    family.some(
      (s) =>
        s.variant_count !== family.length ||
        s.planonly !== anchor.planonly ||
        s.planonly !== s.owned ||
        !Number.isSafeInteger(s.stock) ||
        // A variant presold from stock may hold stock (features/quantity-caps).
        // fromStock is always false without that feature.
        (s.stock > 0 && !fromStock(d, shop, s.id)) ||
        !s.price ||
        !s.currency ||
        !s.handle ||
        !["CONTINUE", "DENY"].includes(s.policy) ||
        s.has_group !== Number(Boolean(s.plan)) ||
        (s.plan &&
          (selected.has(s.id) ||
            !s.owned ||
            !s.groupid ||
            s.groupid !== s.group_ref ||
            s.policy !== (fromStock(d, shop, s.id) ? "DENY" : "CONTINUE") ||
            !(Date.parse(s.eta + "T12:00Z") > saved))) ||
        (!s.plan && (s.group_ref || s.groupid || s.eta)),
    )
  )
    fault("ineligible");
  if (
    d.one(
      `SELECT 1 FROM launches l JOIN items i USING(shop,id)
       WHERE i.shop=? AND i.product_gid=? AND l.state IN ('queued','checking')`,
      shop,
      product,
    )
  )
    fault("launch_conflict");
  if (
    d.one(
      `SELECT 1 FROM items i WHERE i.shop=? AND i.product_gid=? AND (
        EXISTS(SELECT 1 FROM pending_plans p WHERE p.shop=i.shop AND p.id=i.id)
        OR EXISTS(SELECT 1 FROM offer_changes o WHERE o.shop=i.shop AND o.id=i.id AND o.phase='pending'
          AND NOT EXISTS(SELECT 1 FROM offer_changes newer
            WHERE newer.shop=o.shop AND newer.id=o.id AND newer.operation=o.operation
              AND newer.phase='verified' AND newer.changed>=o.changed))
        OR (i.url IS NOT NULL AND i.plan IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM plans a WHERE a.shop=i.shop AND a.plan=i.plan)))`,
      shop,
      product,
    )
  )
    fault("ineligible");
  for (const row of lines) {
    if (!(Date.parse(row.date + "T12:00Z") > saved)) fault("elapsed_date", 422);
    if ((current(d, shop, row.id)?.revision ?? 0) !== row.revision)
      fault("draft_conflict");
  }
  for (const row of lines) {
    appendDraft(d, shop, { ...row, name }, saved, fingerprint);
    const result = {
      name,
      date: row.date,
      revision: row.revision + 1,
      saved,
    };
    savedDrafts.push({ id: row.id, ...result });
    if (id === row.id) draft = result;
  }
  return draft ? { draft, savedDrafts } : { savedDrafts };
}

const reference = { id: variantId, revision: z.int().positive() };
const draftOperation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("deleteDraft"), ...reference }),
  z.strictObject({
    action: z.literal("duplicateDraft"),
    ...reference,
    product: familyDraft.shape.product,
    targets: z.array(variantId).min(1).max(50),
  }),
]);

export function manageDraft(d, shop, actor, secret, body) {
  const input = draftOperation.parse(body);
  const { id, revision } = input;
  const who = reviewActor(shop, actor, secret);
  let result;
  d.atomic(() => {
    const source = current(d, shop, id);
    if (!source?.name || source.revision !== revision) fault("draft_conflict");
    const record = (target, next, kind) =>
      d.run(
        "INSERT INTO draft_events(shop,id,revision,kind,actor,source,source_revision) VALUES(?,?,?,?,?,?,?)",
        shop,
        target,
        next,
        kind,
        who,
        id,
        revision,
      );
    if (input.action === "deleteDraft") {
      if (
        !d.one(
          `SELECT 1 FROM catalog_meta c WHERE c.shop=? AND c.id=? AND ${deletable}`,
          shop,
          id,
        )
      )
        fault("draft_locked");
      // Normal saves cannot use an empty name or date. The tombstone is
      // unpublishable and consumes a revision so no old save can revive it.
      appendDraft(
        d,
        shop,
        { id, name: "", date: "", revision },
        Date.now(),
        "",
      );
      record(id, revision + 1, "draft_deleted");
      result = { id, deletedRevision: revision + 1 };
      return;
    }
    if (
      !d.one(
        `SELECT 1 FROM items i WHERE i.shop=? AND i.id=? AND i.url IS NOT NULL
       AND i.plan IS NULL AND i.groupid IS NULL AND i.eta IS NULL AND i.has_group=0
       AND NOT EXISTS(SELECT 1 FROM pending_plans p WHERE p.shop=i.shop AND p.id=i.id)
       AND NOT EXISTS(SELECT 1 FROM launches l WHERE l.shop=i.shop AND l.id=i.id AND l.state IN ('queued','checking'))
       AND NOT EXISTS(SELECT 1 FROM offer_changes o WHERE o.shop=i.shop AND o.id=i.id AND o.phase='pending')`,
        shop,
        id,
      )
    )
      fault("draft_locked");
    // Only the saved label and future dispatch date are portable. Each
    // destination must be new and receives its own catalog fingerprint.
    const lines = input.targets.map((target) => ({
      id: target,
      date: source.date,
      revision: 0,
    }));
    const parsed = familyDraft.parse({
      action: "saveFamilyDraft",
      id: lines[0].id,
      product: input.product,
      name: source.name,
      lines,
    });
    const { savedDrafts } = writeFamilyDraft(d, shop, parsed);
    for (const row of savedDrafts)
      record(row.id, row.revision, "draft_duplicated");
    result = { savedDrafts };
  });
  return result;
}

// A local pre-release schema accepted only "deleted" and "duplicated".
// It can persist a restore as a self-copy. Ordinary copies always target
// a different variant with no prior revisions. No table rebuild is needed.
const draftEventKind = `CASE WHEN e.kind='draft_duplicated' AND e.source=e.id
  THEN 'draft_restored' ELSE coalesce(e.kind,'draft') END`;
const draftHistoryCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("draftHistory"),
    ...reference,
    before: z.int().positive().optional(),
  }),
  z.strictObject({
    action: z.literal("restoreDraft"),
    ...reference,
    from: z.int().positive(),
    confirmed: z.literal(true),
    proof: z.string().regex(/^\d{13}\.[a-zA-Z0-9_-]{43}$/),
  }),
]);

// A preview is a short-lived, editor-bound receipt. No historic catalog
// fingerprint, raw staff ID or original checkout permission leaves the app.
export function draftHistory(d, shop, actor, key, body) {
  const input = draftHistoryCommand.parse(body);
  const { id, revision } = input;
  const saving = input.action === "restoreDraft";
  const who = reviewActor(shop, actor, key);
  let result;
  d.atomic(() => {
    const now = Date.now();
    const latest = current(d, shop, id);
    if (!latest || latest.revision !== revision) fault("draft_conflict");
    const item = d.one(
      `SELECT i.*,inst.generation,h.completed,h.attempted,h.state
       FROM items i JOIN catalog_meta c USING(shop,id)
       JOIN installations inst USING(shop) JOIN catalog_health h USING(shop)
       WHERE i.shop=? AND i.id=? AND ${deletable}`,
      shop,
      id,
    );
    if (!item) fault("draft_locked");
    const { fingerprint, line } = snapshot(d, shop, item);
    const expires = saving ? Number(input.proof.split(".")[0]) : now + 300000;
    const ready =
      item.state === "ready" &&
      item.completed >= item.attempted &&
      item.completed <= now &&
      now - item.completed < 600000 &&
      item.policy === "DENY" &&
      Number.isSafeInteger(item.stock) &&
      item.stock <= 0;
    function receipt(row) {
      if (
        !ready ||
        !row?.name ||
        row.revision >= revision ||
        (latest.name === row.name && latest.date === row.date) ||
        !(Date.parse(row.date + "T12:00Z") > now) ||
        expires <= now
      )
        return;
      const signed = createHmac("sha256", key)
        .update(
          JSON.stringify([
            "restore-draft-v1",
            shop,
            item.generation,
            who,
            id,
            revision,
            latest.name,
            latest.date,
            latest.saved,
            row.revision,
            row.name,
            row.date,
            row.saved,
            item.completed,
            fingerprint,
            expires,
          ]),
        )
        .digest("base64url");
      return expires + "." + signed;
    }
    if (!saving) {
      if (input.before !== undefined && input.before > revision)
        fault("draft_conflict");
      const rows = d.all(
        `SELECT h.revision,h.name,h.date,h.saved,
          ${draftEventKind} kind,
          CASE WHEN ${draftEventKind}='draft_restored' THEN e.source_revision END AS "from"
         FROM draft_history h LEFT JOIN draft_events e USING(shop,id,revision)
         WHERE h.shop=? AND h.id=? AND h.revision<=?
         ORDER BY h.revision DESC LIMIT 11`,
        shop,
        id,
        input.before === undefined ? revision : input.before - 1,
      );
      result = {
        id,
        revision,
        price: line.price,
        currency: line.currency,
        rows: rows.slice(0, 10).map((row) => ({ ...row, proof: receipt(row) })),
        before: rows.length > 10 ? rows[9].revision : null,
      };
      return;
    }
    const original = d.one(
      "SELECT revision,name,date,saved FROM draft_history WHERE shop=? AND id=? AND revision=?",
      shop,
      id,
      input.from,
    );
    if (!original || receipt(original) !== input.proof)
      fault("preview_changed");
    const { draft } = writeFamilyDraft(
      d,
      shop,
      familyDraft.parse({
        action: "saveFamilyDraft",
        id,
        product: item.product_gid,
        name: original.name,
        lines: [{ id, date: original.date, revision }],
      }),
    );
    const kind = d
      .one(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='draft_events'",
      )
      .sql.includes("'draft_restored'")
      ? "draft_restored"
      : "draft_duplicated";
    d.run(
      `INSERT INTO draft_events(shop,id,revision,kind,actor,source,source_revision)
      VALUES(?,?,?,?,?,?,?)`,
      shop,
      id,
      draft.revision,
      kind,
      who,
      id,
      input.from,
    );
    result = { id, from: input.from, draft };
  });
  return result;
}

export async function verifyPlacement(
  d,
  shop,
  item,
  env,
  preview,
  transport = fetch,
) {
  const { placement } = await inspectPlacement(
    d,
    shop,
    item,
    env,
    preview,
    transport,
  );
  return placement;
}

const placementLifetime = 600000;
async function inspectPlacement(
  d,
  shop,
  item,
  env,
  preview,
  transport = fetch,
  launchRun = null,
) {
  const surface = preview ? "preview" : "live";
  const nonce = randomUUID();
  const key = [shop, item.id, surface];
  const started = Date.now();
  let line, generation;
  // Claim the target and retire its previous evidence in one commit. Never
  // keep a database transaction open while waiting for the remote browser.
  d.atomic(() => {
    line = snapshot(d, shop, item).line;
    d.run(
      "DELETE FROM placement_checks WHERE shop=? AND id=? AND surface=?",
      ...key,
    );
    const claim = d.one(
      `INSERT OR REPLACE INTO placement_attempts(shop,id,surface,nonce,generation,product,template,handle,url)
       SELECT i.shop,i.id,?,?,t.generation,i.product_gid,?,?,i.url FROM items i
       JOIN installations t USING(shop) WHERE i.shop=? AND i.id=? AND i.url=? RETURNING generation`,
      surface,
      nonce,
      line.template,
      line.handle,
      shop,
      item.id,
      item.url,
    );
    if (!claim) fault("placement_required");
    generation = claim.generation;
  });
  const request = {
    shop,
    product: line.product_gid.split("/").pop(),
    variant: item.id,
    handle: line.handle,
    template: line.template,
    surface,
    theme: preview || null,
    nonce,
  };
  let response;
  try {
    let raw;
    if (env.NODE_ENV === "staging" && env.PLACEMENT_RELAY_TOKEN) {
      raw = await remotePlacement(request);
    } else {
      const url = new URL(env.PLACEMENT_URL);
      if (
        (url.protocol !== "https:" &&
          !(
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1"].includes(url.hostname)
          )) ||
        url.username ||
        url.password ||
        !env.PLACEMENT_TOKEN ||
        env.PLACEMENT_TOKEN.length < 32
      )
        throw Error();
      const result = await transport(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + env.PLACEMENT_TOKEN,
        },
        body: JSON.stringify(request),
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      if (!result.ok) throw Error();
      raw = await result.json();
    }
    response = z
      .object({
        shop: z.string(),
        product: z.string(),
        variant: z.string(),
        surface: z.string(),
        template: z.string(),
        handle: z.string().optional(),
        theme: z.string().regex(/^\d+$/),
        total: z.number().int().min(0).max(1000),
        visible: z.number().int().min(0).max(1000),
        nonce: z.string(),
        mounted: z.boolean(),
      })
      .refine((proof) => proof.visible <= proof.total)
      .parse(raw);
  } catch {
    const cancelled = d.run(
      "DELETE FROM placement_attempts WHERE shop=? AND id=? AND surface=? AND nonce=?",
      ...key,
      nonce,
    );
    if (!cancelled.changes) fault("placement_required");
    fault("placement_unavailable", 503);
  }
  const outcome =
    ["shop", "product", "variant", "surface", "template", "nonce"].some(
      (k) => request[k] !== response[k],
    ) ||
    (response.handle !== undefined && response.handle !== request.handle) ||
    (preview && preview !== response.theme)
      ? "wrong_target"
      : response.total > 1
        ? "duplicate"
        : response.total === 0
          ? "missing"
          : response.visible !== 1
            ? "hidden"
            : !response.mounted
              ? "disconnected"
              : "verified";
  const checked = Date.now();
  if (checked < started || checked >= started + placementLifetime)
    fault("placement_required");
  const written = d.run(
    `INSERT INTO placement_checks(shop,id,theme,template,product,surface,checked,outcome)
     SELECT shop,id,?,template,product,surface,?,? FROM placement_targets
     WHERE shop=? AND id=? AND surface=? AND nonce=?`,
    response.theme,
    checked,
    outcome,
    ...key,
    nonce,
  );
  if (!written.changes) {
    if (
      launchRun &&
      !d.one(
        "SELECT 1 FROM installations WHERE shop=? AND generation=?",
        shop,
        generation,
      )
    )
      fault("approval_changed");
    fault("placement_required");
  }
  // Never derive a navigation target from the typed preview ID, request host
  // or storefront URL. Only a fresh check can offer this template-specific link.
  const editor =
    outcome !== "wrong_target" &&
    /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop) &&
    /^[1-9]\d{0,19}$/.test(response.theme) &&
    /^product(?:\.[a-zA-Z0-9_-]{1,100})?$/.test(line.template) &&
    /^[a-f0-9]{32}$/i.test(env.SHOPIFY_API_KEY)
      ? "https://admin.shopify.com/store/" +
        shop.split(".")[0] +
        "/themes/" +
        response.theme +
        "/editor?template=" +
        line.template +
        (outcome === "missing"
          ? "&addAppBlockId=" +
            env.SHOPIFY_API_KEY +
            "/preorder&target=mainSection"
          : "")
      : undefined;
  return {
    nonce,
    placement: {
      outcome,
      total: response.total,
      visible: response.visible,
      editor,
      theme: response.theme,
      template: line.template,
      surface,
      checked,
      expires: checked + placementLifetime,
    },
  };
}

function ownsFamily(d, shop, product) {
  const rows = d.one(
    `select count(*) n,count(p.id) owned,min(i.variant_count) expected
    from items i left join protections p using(shop,id)
    where i.shop=? and i.product_gid=? and i.url is not null and i.planonly=1`,
    shop,
    product,
  );
  return Boolean(rows.n && rows.n === rows.expected && rows.owned === rows.n);
}
export function checkOffer(d, shop, item, body, launchRun = null) {
  const { id } = item;
  const { revision, action, date } = body;
  if (!["publish", "protect"].includes(action)) fault("unsupported_terms", 400);
  assertOfferFields(body, action, true, true);
  if (body.capacity !== true || body.channels !== true)
    fault("capacity_required");
  const draft = current(d, shop, id);
  if (
    !draft ||
    revision !== draft.revision ||
    draft.date !== date ||
    !(Date.parse(date + "T12:00Z") > Date.now())
  )
    fault("draft_conflict");
  const prior = d.one(
    "SELECT phase,plan FROM offer_changes WHERE shop=? AND id=? AND revision=? AND operation=?",
    shop,
    id,
    revision,
    action,
  );
  if (prior?.phase === "verified") {
    if (
      action === "protect"
        ? item.planonly &&
          d.one("select 1 from protections where shop=? and id=?", shop, id)
        : item.plan === prior.plan && item.eta === date
    )
      return false;
    fault("draft_conflict");
  }
  if (prior) fault("repair_required");
  const { family, fingerprint } = snapshot(d, shop, item);
  if (draft.fingerprint !== fingerprint) fault("draft_conflict");
  if (
    d.one(
      `select 1 from launches l join items i using(shop,id) where l.shop=? and i.product_gid=?
       and l.state in ('queued','checking') and l.run is not ?`,
      shop,
      item.product_gid,
      launchRun,
    )
  )
    fault("launch_conflict");
  if (action === "publish" && !ownsFamily(d, shop, item.product_gid))
    fault("unowned_protection");
  // Stock held by a variant is acceptable only where the merchant declared it
  // as presold from stock (features/quantity-caps, FEATURE_QUANTITY_CAPS=1).
  // fromStock is always false without that feature.
  const stocked = fromStock(d, shop, id);
  if (
    family.length !== item.variant_count ||
    family.some(
      (s) =>
        s.stock == null ||
        (s.stock > 0 && !fromStock(d, shop, s.id)) ||
        s.has_group == null ||
        (s.has_group && !s.plan) ||
        (s.plan &&
          (!s.has_group || !s.group_ref || s.groupid !== s.group_ref)) ||
        s.variant_count !== family.length ||
        (action === "protect" && (s.policy !== "DENY" || s.plan || s.planonly)),
    ) ||
    item.plan ||
    (action === "publish" &&
      (!item.planonly ||
        item.policy !== (stocked ? "DENY" : "CONTINUE") ||
        (stocked && !(item.stock > 0)))) ||
    d.one(
      "select 1 from pending_plans p join items i on i.shop=p.shop and i.id=p.id where p.shop=? and i.product_gid=?",
      shop,
      item.product_gid,
    )
  )
    fault("ineligible");
  return { fingerprint };
}
// An operator verifies all purchase paths before enrolling a pilot product.
// This policy is service configuration. A merchant request cannot supply it.
// A review cannot open merchant access or replace a fresh placement check.
const pathResult = z.enum(["protected", "blocked"]);
const optionalPath = z.enum(["protected", "blocked", "absent"]);
const channelReviews = z.array(
  z.strictObject({
    shop: z.string().min(1),
    product: z.string().regex(/^[1-9]\d*$/),
    variants: z
      .array(z.string().regex(/^[1-9]\d{0,23}$/))
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
    generation: z.string().min(1),
    theme: z.string().regex(/^[1-9]\d*$/),
    template: z.string().min(1),
    channels: z.tuple([z.literal("online_store")]),
    paths: z.strictObject({
      product: z.literal("protected"),
      cart: pathResult,
      quickAdd: optionalPath,
      accelerated: optionalPath,
      savedCheckout: pathResult,
      permalink: pathResult,
      noScript: pathResult,
    }),
    reviewed: z.number().int().positive(),
    expires: z.number().int().positive(),
    evidence: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  }),
);
function reviewedFamilies(raw, shop) {
  const byProduct = new Map();
  let policy;
  try {
    policy = channelReviews.safeParse(JSON.parse(raw ?? "[]"));
  } catch {
    return byProduct;
  }
  if (!policy.success) return byProduct;
  for (const r of policy.data) {
    if (r.shop !== shop) continue;
    const id = "gid://shopify/Product/" + r.product;
    // Duplicates are ambiguous, even when one entry has expired.
    byProduct.set(id, byProduct.has(id) ? null : r);
  }
  return byProduct;
}

function currentReview(review, family, when) {
  if (!review) return false;
  const approved = new Set(review.variants);
  const now = Date.now();
  return (
    now >= review.reviewed &&
    Math.max(now, when) < review.expires &&
    family.length === approved.size &&
    family.every(
      (row) =>
        approved.has(row.id) &&
        row.variant_count === family.length &&
        row.generation === review.generation &&
        row.template === review.template,
    )
  );
}

const reviewMembers =
  "SELECT i.product_gid,i.id,i.variant_count,c.template,t.generation FROM items i " +
  "JOIN installations t USING(shop) LEFT JOIN catalog_meta c USING(shop,id) " +
  "WHERE i.shop=? AND i.url IS NOT NULL";

// Dashboard hint only. Expose no channel inventory, reviewer evidence,
// installation keys, paths or other shops. Never use a client hint to write.
export function channelWindows(d, shop, env) {
  const reviews = reviewedFamilies(env.PILOT_CHANNEL_REVIEWS, shop);
  const windows = {};
  if (!reviews.size) return windows;
  const families = new Map();
  for (const row of d.all(reviewMembers, shop)) {
    const key = row.product_gid;
    if (!reviews.get(key)) continue;
    if (!families.has(key)) families.set(key, []);
    families.get(key).push(row);
  }
  const now = Date.now();
  for (const [key, family] of families) {
    const review = reviews.get(key);
    if (currentReview(review, family, now)) windows[key] = review.expires;
  }
  return windows;
}

export function requireChannelReview(
  d,
  shop,
  item,
  env,
  placement,
  when = Date.now(),
) {
  const raw = env.PILOT_CHANNEL_REVIEWS;
  if (raw === undefined && !["staging", "production"].includes(env.NODE_ENV))
    return;
  const review = reviewedFamilies(raw, shop).get(item.product_gid);
  if (
    !review ||
    !review.variants.includes(item.id) ||
    (placement && placement.theme !== review.theme)
  )
    fault("channel_review_required");
  // A prior review cannot cover untracked or replaced siblings.
  const family = d.all(
    reviewMembers + " AND i.product_gid=?",
    shop,
    item.product_gid,
  );
  if (!currentReview(review, family, when)) fault("channel_review_required");
}

export async function guardOffer(
  d,
  shop,
  item,
  body,
  env,
  transport,
  refresh,
  launchRun = null,
  // A timed launch (launches.js) with the channels feature on passes the
  // merchant's own channel check here. It stands in for the operator review
  // of that one launch, and must throw to refuse. Synchronous: it runs in
  // the transaction below. Nothing else may pass it.
  channelGate = null,
) {
  const approved = checkOffer(d, shop, item, body, launchRun);
  if (!approved) return false;
  const { fingerprint } = approved;
  const { id } = item;
  const { revision, action } = body;
  const { placement, nonce } = await inspectPlacement(
    d,
    shop,
    item,
    env,
    null,
    transport,
    launchRun,
  );
  if (placement.outcome !== "verified") fault("placement_required");
  if (refresh) await refresh();
  d.atomic(() => {
    // A new check may have begun while the second inventory read was in
    // flight. Require this exact live receipt, even for same-tick results.
    if (
      !d.one(
        `SELECT 1 FROM placement_receipts WHERE shop=? AND id=? AND surface='live'
       AND nonce=? AND theme=? AND checked=? AND outcome='verified'`,
        shop,
        id,
        nonce,
        placement.theme,
        placement.checked,
      )
    )
      fault("placement_required");
    if (checkOffer(d, shop, item, body, launchRun)?.fingerprint !== fingerprint)
      fault("draft_conflict");
    if (launchRun && channelGate) channelGate();
    else requireChannelReview(d, shop, item, env, placement);
    const now = Date.now();
    if (now < placement.checked || now >= placement.expires)
      fault("placement_required");
    d.run(
      "INSERT INTO offer_changes VALUES(?,?,?,?,'pending',?,NULL)",
      shop,
      id,
      revision,
      action,
      now,
    );
  });
  return true;
}
export function finishOffer(d, shop, id, body, before) {
  const actual = d.one(
    "select id,plan,eta,policy,url,planonly,product_gid,variant_count from items where shop=? and id=?",
    shop,
    id,
  );
  if (
    !actual?.url ||
    !actual.planonly ||
    !ownsFamily(d, shop, actual.product_gid) ||
    (body.action === "publish" &&
      (!actual.plan ||
        actual.eta !== body.date ||
        !(Date.parse(actual.eta + "T12:00Z") > Date.now()) ||
        actual.policy !== (fromStock(d, shop, id) ? "DENY" : "CONTINUE")))
  )
    fault("repair_required");
  const prior = before && new Map(before.map((row) => [row.id, row]));
  const family = d.all(
    `SELECT i.id,i.plan,i.groupid,i.eta,i.has_group,i.stock,i.policy,i.variant_count,
      i.planonly,c.group_ref,p.id pending FROM items i
      LEFT JOIN catalog_meta c USING(shop,id)
      LEFT JOIN pending_plans p USING(shop,id)
      WHERE i.shop=? AND i.product_gid=? AND i.url IS NOT NULL`,
    shop,
    actual.product_gid,
  );
  // A successful mutation response is insufficient if another size moved,
  // gained a foreign group, changed policy or returned to stock in flight.
  if (
    family.length !== actual.variant_count ||
    (prior && prior.size !== family.length) ||
    family.some((row) => {
      const earlier = prior?.get(row.id);
      const stocked = fromStock(d, shop, row.id);
      return (
        (prior &&
          (!earlier ||
            earlier.product_gid !== actual.product_gid ||
            earlier.policy !== row.policy ||
            (row.id !== id &&
              (earlier.plan !== row.plan ||
                earlier.groupid !== row.groupid ||
                earlier.eta !== row.eta)))) ||
        row.variant_count !== family.length ||
        !row.planonly ||
        !["DENY", "CONTINUE"].includes(row.policy) ||
        row.pending ||
        row.stock == null ||
        (row.stock > 0 && !stocked) ||
        row.has_group !== Number(Boolean(row.plan)) ||
        (row.plan &&
          (!row.groupid ||
            row.groupid !== row.group_ref ||
            row.policy !== (stocked ? "DENY" : "CONTINUE"))) ||
        (body.action === "protect" && (row.plan || row.policy !== "DENY"))
      );
    })
  )
    fault("repair_required");
  d.run(
    "update offer_changes set phase='verified',changed=?,plan=? where shop=? and id=? and revision=? and operation=? and phase='pending'",
    Date.now(),
    actual.plan,
    shop,
    id,
    body.revision,
    body.action,
  );
}

// A deliberate editor sync can finish a known, read-back publication. Never
// infer ownership from a product's requiresSellingPlan flag or from a date.
function knownOffer(d, shop, id, revision) {
  const now = Date.now();
  // A presale from stock (features/quantity-caps) denies overselling and
  // must still hold stock. fromStock is always false without that feature.
  const terms = fromStock(d, shop, id)
    ? "i.policy='DENY' AND i.stock>0"
    : "i.policy='CONTINUE'";
  const item = d.one(
    `SELECT i.id,i.product_gid,i.url,i.plan,i.groupid,i.eta,o.changed,h.fingerprint,
      h.revision,inst.generation,health.attempted,health.completed,p.checked,p.theme,p.nonce
     FROM offer_changes o
     JOIN draft_history h USING(shop,id,revision)
     JOIN items i USING(shop,id)
     JOIN plans a ON a.shop=i.shop AND a.plan=i.plan
     JOIN catalog_meta c USING(shop,id)
     JOIN catalog_health health USING(shop)
     JOIN installations inst USING(shop)
     JOIN stores s USING(shop)
     JOIN placement_receipts p USING(shop,id)
     WHERE o.shop=? AND o.id=? AND o.revision=? AND o.operation='publish'
       AND o.phase='pending' AND o.plan=i.plan AND i.groupid=c.group_ref
       AND i.has_group=1 AND i.eta=h.date AND ${terms} AND i.planonly=1
       AND s.dirty=0 AND health.state='ready' AND health.attempted>=o.changed
       AND health.completed>=health.attempted AND health.completed BETWEEN ? AND ?
       AND p.surface='live' AND p.outcome='verified' AND p.template=c.template
       AND p.product=i.product_gid AND p.checked>=h.saved AND p.checked>? AND p.checked<=?
       AND h.saved<=o.changed AND NOT EXISTS (
         SELECT 1 FROM draft_history newer WHERE newer.shop=o.shop AND newer.id=o.id
           AND newer.revision>h.revision)
       AND NOT EXISTS (
         SELECT 1 FROM offer_changes other JOIN items b USING(shop,id)
         WHERE other.shop=i.shop AND b.product_gid=i.product_gid AND other.phase='pending'
           AND (other.id<>o.id OR other.operation<>o.operation OR other.revision<>o.revision))
       AND NOT EXISTS (
         SELECT 1 FROM pending_plans pp JOIN items b USING(shop,id)
         WHERE pp.shop=i.shop AND b.product_gid=i.product_gid)
       AND NOT EXISTS (
         SELECT 1 FROM launches l JOIN items b USING(shop,id)
         WHERE l.shop=i.shop AND b.product_gid=i.product_gid AND l.state IN ('queued','checking'))
       AND NOT EXISTS (
         SELECT 1 FROM end_schedule e WHERE e.shop=i.shop AND e.id=i.id AND e.ends<=?)`,
    shop,
    id,
    revision,
    now - 600000,
    now,
    now - placementLifetime,
    now,
    now,
  );
  if (
    !item ||
    !/^[1-9]\d*$/.test(item.plan) ||
    !/^gid:\/\/shopify\/SellingPlanGroup\/[1-9]\d*$/.test(item.groupid) ||
    !(Date.parse(item.eta + "T12:00Z") > now)
  )
    return;
  // Reverse only the expected effects of the create on this variant. All
  // other catalog fields, ownership markers and siblings must still match.
  const { family, line } = snapshot(d, shop, item);
  Object.assign(line, {
    plan: null,
    groupid: null,
    group_ref: null,
    has_group: 0,
    eta: null,
  });
  if (familyFingerprint(family) === item.fingerprint) return item;
}

export async function reconcileKnownOffers(d, shop, g) {
  let recovered = 0;
  const candidates = d.all(
    `SELECT id,revision FROM offer_changes WHERE shop=? AND operation='publish'
      AND phase='pending' AND plan IS NOT NULL ORDER BY changed DESC,id LIMIT 10`,
    shop,
  );
  for (const { id, revision } of candidates) {
    try {
      const before = knownOffer(d, shop, id, revision);
      if (!before || !(await verifyOwnedGroup(g, before.groupid))) continue;
      await verifyPublished(g, before);
      d.atomic(() => {
        const after = knownOffer(d, shop, id, revision);
        if (!after || JSON.stringify(before) !== JSON.stringify(after))
          fault("repair_required");
        finishOffer(d, shop, id, {
          action: "publish",
          revision,
          date: after.eta,
        });
        d.run(
          `UPDATE launches SET state='published',reason=NULL WHERE shop=? AND id=?
           AND revision=? AND eta=? AND state='review' AND reason='check_shopify'
           AND starts<=? AND starts+120000>?`,
          shop,
          id,
          revision,
          after.eta,
          after.changed,
          after.changed,
        );
      });
      recovered++;
    } catch {
      // A failed read or a conflicting change leaves the review flag intact.
    }
  }
  return recovered;
}

export function operations(d, shop, owner = true, canReport = false) {
  const now = Date.now();
  // Project only verified transitions from their shop-scoped source records.
  // Each delay and mail job has a unique key. Retries update it in place.

  const recent = d.all(
    `SELECT kind,at,id FROM (
    SELECT ${draftEventKind} AS kind,h.saved AS at,h.id FROM draft_history h
    LEFT JOIN draft_events e USING(shop,id,revision) WHERE h.shop=?
    UNION ALL SELECT operation,changed,id FROM offer_changes WHERE shop=? AND phase='verified'
    UNION ALL SELECT kind,at,id FROM lifecycle WHERE shop=?
    UNION ALL SELECT 'placement',checked,id FROM placement_receipts WHERE shop=? AND outcome='verified' AND surface='live'
    UNION ALL SELECT 'sync',completed,NULL FROM catalog_health WHERE shop=? AND completed IS NOT NULL
    UNION ALL SELECT 'rescheduled',d.created,NULL FROM delays d JOIN delay_context c USING(shop,key)
      WHERE d.shop=? AND ? AND d.state='accepted' AND c.order_tag IS NOT NULL
    UNION ALL SELECT 'mail_'||j.state,j.updated,a.id FROM mail_jobs j
      LEFT JOIN alerts a ON j.shop=a.shop AND j.alert_code=a.code
      WHERE j.shop=? AND ? AND (j.kind='restock' OR (j.kind='delay' AND ?))
        AND j.state IN ('accepted','delayed','delivered','failed','suppressed','bounced','complained','uncertain')
    ) WHERE at BETWEEN ? AND ? ORDER BY at DESC,id,kind LIMIT 10`,
    shop,
    shop,
    shop,
    shop,
    shop,
    shop,
    Number(owner && canReport),
    shop,
    Number(owner),
    Number(canReport),
    now - 30 * 86400000,
    now,
  );
  const needsReview = d.all(
    `select distinct o.id from offer_changes o
    WHERE o.shop=? and o.phase='pending' and not exists(select 1 from offer_changes newer
    where newer.shop=o.shop and newer.id=o.id and newer.operation=o.operation and newer.phase='verified' and newer.changed>=o.changed) limit 25`,
    shop,
  );
  const demand = owner
    ? d
        .all(
          `WITH counts AS (
          SELECT i.product_gid product,i.id variant,i.title,count(*) requests,
            count(q.units) specified,sum(q.units) units
          FROM alerts a JOIN items i USING(shop,id)
          LEFT JOIN alert_quantities q ON q.code=a.code
          LEFT JOIN alert_preferences p USING(shop,id)
          WHERE a.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.created>? AND a.created<=?
            AND coalesce(p.enabled,1)=1 AND i.product_gid IS NOT NULL AND i.url IS NOT NULL
          GROUP BY i.product_gid,i.id,i.title
        )
        SELECT product,min(title) example,sum(requests) total,count(*) sizes,
          sum(specified) specified,sum(units) units,
          json_group_object(variant,requests) breakdown FROM counts GROUP BY product
          ORDER BY total DESC,length(product),product LIMIT 5`,
          shop,
          now - 90 * 86400000,
          now,
        )
        .map(({ breakdown, specified, units, ...row }) => ({
          ...(specified ? { specified, requestedUnits: units } : {}),
          ...row,
          breakdown: JSON.parse(breakdown),
        }))
    : [];
  const waiting = owner
    ? d.one(
        `select count(*) requests,count(distinct recipient) addresses from alerts
      where shop=? and sent is null and attempt<7 and created>? and created<=?`,
        shop,
        now - 90 * 86400000,
        now,
      )
    : null;
  return {
    recent,
    needsReview,
    demand,
    ...(waiting ? { waiting: { ...waiting } } : {}),
  };
}

// A preview can create drafts only. The signed digest covers actor, generation,
// eligibility, product and expected draft revision, not just the selected IDs.
// Only a campaign can be imported. Reject unknown permission and recipient
// columns before staging, even if an import also contains valid variants.
const batchInput = z.strictObject({
  action: z.literal("batchDrafts").optional(),
  rows: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[1-9][0-9]{0,23}$/),
        sku: z.string().max(120),
        date: z.iso.date(),
      }),
    )
    .min(1)
    .max(25),
  name: z.string().trim().min(1).max(120),
  proof: z
    .string()
    .regex(/^\d{13}\.[a-f0-9]{32}[a-zA-Z0-9_-]{43}$/)
    .optional(),
});
function reviewActor(shop, actor, key) {
  return createHmac("sha256", key)
    .update(JSON.stringify(["draft-review", shop, actor]))
    .digest("hex");
}
export function discardReview(d, shop, actor, key, body) {
  const input = z
    .strictObject({
      action: z.literal("discardReview"),
      proof: z.string().max(100),
    })
    .parse(body);
  const deleted = d.run(
    "delete from draft_reviews where shop=? and actor=? and proof=?",
    shop,
    reviewActor(shop, actor, key),
    input.proof,
  );
  if (!deleted.changes) fault("preview_changed");
  return { discarded: true };
}
// One row of a batch review. Shared with the catalog-scale job engine in
// features/catalog-rules so both paths apply identical local checks.
export function batchFact(d, shop, r, now) {
  const item = d.one(
    "select i.*,m.sku from items i join catalog_meta m using(shop,id) where i.shop=? and i.id=?",
    shop,
    r.id,
  );
  if (
    !item ||
    !item.url ||
    item.plan ||
    item.has_group !== 0 ||
    item.stock == null ||
    (item.stock > 0 && !fromStock(d, shop, item.id)) ||
    r.sku !== (item.sku || "") ||
    Date.parse(r.date + "T12:00Z") <= now ||
    d.one("select 1 from pending_plans where shop=? and id=?", shop, r.id)
  )
    return {
      ...r,
      reason: "Check SKU, stock, dispatch date and other plans",
    };
  const { family, fingerprint } = snapshot(d, shop, item);
  if (
    family.length !== item.variant_count ||
    family.some(
      (x) =>
        x.stock == null ||
        (x.stock > 0 && !fromStock(d, shop, x.id)) ||
        x.has_group === null ||
        (x.has_group && !x.plan),
    )
  )
    return { ...r, reason: "Review sibling eligibility" };
  return {
    ...r,
    revision: current(d, shop, item.id)?.revision || 0,
    fingerprint,
  };
}
// Append the reviewed draft revision for one eligible batch row.
export function writeBatchDraft(d, shop, fact, name, now) {
  d.run(
    "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,?,?,?,?,?,?)",
    shop,
    fact.id,
    fact.revision + 1,
    name,
    fact.date,
    now,
    fact.fingerprint,
  );
}
export function batchDrafts(d, shop, actor, body, secret, now = Date.now()) {
  const { rows, name, proof } = batchInput.parse(body);
  const gen = d.one("select generation from installations where shop=?", shop);
  if (!gen) fault("ineligible");
  if (new Set(rows.map((x) => x.id)).size !== rows.length)
    fault("duplicate_variant", 422);
  const expires = proof ? Number(proof.split(".")[0]) : now + 300000;
  if (!Number.isSafeInteger(expires) || expires <= now)
    fault("preview_changed");
  let response;
  d.atomic(() => {
    const facts = rows.map((r) => batchFact(d, shop, r, now));
    const nonce = proof
      ? proof.split(".")[1].slice(0, 32)
      : randomUUID().replaceAll("-", "");
    const digest =
      expires +
      "." +
      nonce +
      createHmac("sha256", secret)
        .update(
          JSON.stringify([
            "batch2",
            shop,
            actor,
            gen.generation,
            expires,
            nonce,
            name,
            facts,
          ]),
        )
        .digest("base64url");
    const who = reviewActor(shop, actor, secret);
    const selection = JSON.stringify(facts.map((f) => f.id));
    const eligible = facts.filter((x) => !x.reason);
    if (proof) {
      if (proof !== digest || !eligible.length) fault("preview_changed");
      const consumed = d.run(
        "delete from draft_reviews where shop=? and actor=? and proof=? and ids=? and staged>?",
        shop,
        who,
        proof,
        selection,
        now - 300000,
      );
      if (!consumed.changes) fault("preview_changed");
      for (const f of eligible) writeBatchDraft(d, shop, f, name, now);
    } else if (eligible.length) {
      d.run(
        "delete from draft_reviews where shop=? and staged<=?",
        shop,
        now - 300000,
      );
      d.run(
        "insert into draft_reviews values(?,?,?,?,?)",
        shop,
        who,
        digest,
        now,
        selection,
      );
      d.run(
        "delete from draft_reviews where rowid in (select rowid from draft_reviews where shop=? and actor=? order by staged desc,rowid desc limit -1 offset 15)",
        shop,
        who,
      );
    }
    response = {
      rows: facts.map(({ fingerprint, ...row }) => row),
      eligible: eligible.length,
      ...(proof ? { saved: eligible.length } : { proof: digest }),
    };
  });
  return response;
}

export function scheduleEnd(d, shop, body, now = Date.now()) {
  const { id, plan, end } = z
    .object({
      id: z.string().regex(/^\d+$/),
      plan: z.string().regex(/^\d+$/),
      end: z.int().positive().nullable(),
    })
    .parse(body);
  const item = d.one(
    "select * from items where shop=? and id=? and plan=?",
    shop,
    id,
    plan,
  );
  if (!item || !item.eta || !item.groupid) fault("draft_conflict");
  const prior = d.one(
    "select ends from end_schedule where shop=? and id=? and plan=?",
    shop,
    id,
    plan,
  );
  if (
    (prior?.ends ?? null) !== body.previousEnd ||
    (prior && prior.ends <= now)
  )
    fault("draft_conflict");
  if (end !== null) {
    if (!(end > now && end < Date.parse(item.eta + "T12:00Z")))
      fault("invalid_end", 422);
    d.run(
      "insert or replace into end_schedule values(?,?,?,?)",
      shop,
      id,
      plan,
      end,
    );
  } else
    d.run(
      "delete from end_schedule where shop=? and id=? and plan=?",
      shop,
      id,
      plan,
    );
  return { end };
}

// One indexed family read per storefront batch. Both status endpoints use this
// predicate, so an incompatible sibling also hides any collection badge.
export function publicPlans(d, shop, productIds, now) {
  const keys = productIds.map((id) => "gid://shopify/Product/" + id);
  if (!keys.length) return [];
  // Variants presold from stock (features/quantity-caps). The list is empty
  // unless FEATURE_QUANTITY_CAPS=1, and both predicates are then unchanged.
  const stocked = stockSourceIds(d, shop).filter((id) =>
    /^[1-9]\d{0,23}$/.test(id),
  );
  // One bound JSON list per use, never one placeholder per variant: a shop
  // with thousands of stock variants must not reach SQLite's variable limit.
  const listed = "(SELECT value FROM json_each(?))";
  const list = stocked.length ? [JSON.stringify(stocked)] : [];
  const soldOut = stocked.length
    ? `(i.stock<=0 OR i.id IN ${listed})`
    : "i.stock<=0";
  const sellable = stocked.length
    ? `((m.id NOT IN ${listed} AND m.policy='CONTINUE') OR (m.id IN ${listed} AND m.policy='DENY' AND m.stock>0))`
    : "m.policy='CONTINUE'";
  return d
    .all(
      `WITH members AS (
 SELECT i.product_gid,i.id,i.plan,i.eta,i.policy,i.variant_count,i.stock,e.ends,
 CASE WHEN ${soldOut} AND i.planonly=1 AND owner.id IS NOT NULL
 AND ((i.has_group=0 AND i.plan IS NULL) OR
     (i.has_group=1 AND i.plan IS NOT NULL AND i.groupid=c.group_ref))
 AND p.id IS NULL
 AND NOT EXISTS (
   SELECT 1 FROM offer_changes o
   WHERE o.shop=i.shop AND o.id=i.id AND o.phase='pending'
   AND NOT EXISTS (SELECT 1 FROM offer_changes newer
     WHERE newer.shop=o.shop AND newer.id=o.id AND newer.operation=o.operation
       AND newer.phase='verified' AND newer.changed>=o.changed)
 ) THEN 1 ELSE 0 END AS ready
 FROM items i JOIN catalog_health h ON h.shop=i.shop
 JOIN stores s ON s.shop=i.shop AND s.dirty=0
 LEFT JOIN protections owner ON owner.shop=i.shop AND owner.id=i.id
 LEFT JOIN pending_plans p ON p.shop=i.shop AND p.id=i.id
 LEFT JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id
 LEFT JOIN end_schedule e ON e.shop=i.shop AND e.id=i.id AND e.plan=i.plan
 WHERE i.shop=? AND i.url IS NOT NULL AND h.state='ready' AND h.completed BETWEEN ? AND ?
 AND i.product_gid IN (${keys.map(() => "?").join(",")})
 ), eligible AS (
 SELECT product_gid FROM members GROUP BY product_gid
 HAVING min(ready)=1 AND count(variant_count)=count(*) AND
 min(variant_count)=count(*) AND max(variant_count)=count(*))
 SELECT m.id,m.product_gid,m.variant_count,m.eta,m.ends FROM members m JOIN eligible USING(product_gid)
 WHERE m.plan IS NOT NULL AND ${sellable} AND (m.ends IS NULL OR m.ends>?)`,
      ...list,
      shop,
      now - 600000,
      now,
      ...keys,
      ...list,
      ...list,
      now,
    )
    .filter((row) => Date.parse(row.eta + "T12:00Z") > now);
}
export function collectionBadges(d, shop, body, serverNow = Date.now()) {
  const { products } = z
    .strictObject({
      version: z.literal(2),
      products: z
        .array(z.string().regex(/^[1-9]\d{0,23}$/))
        .min(1)
        .max(25)
        .refine((xs) => new Set(xs).size === xs.length),
    })
    .parse(body);
  const groups = new Map();
  for (const row of publicPlans(d, shop, products, serverNow)) {
    const product = row.product_gid.split("/").pop();
    const entry = groups.get(product) ?? {
      remaining: row.variant_count,
      ends: Infinity,
    };
    entry.remaining--;
    entry.ends = Math.min(
      entry.ends,
      Date.parse(row.eta + "T12:00Z"),
      row.ends ?? Infinity,
    );
    groups.set(product, entry);
  }
  return {
    serverNow,
    badges: products
      .filter((id) => groups.has(id))
      .map((product) => {
        const { remaining, ends } = groups.get(product);
        return { product, partial: remaining > 0, ends };
      }),
  };
}
