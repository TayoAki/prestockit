import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { batchDrafts, CampaignError } from "./campaigns.js";

// The tag scan deliberately avoids Shopify search parsing and token matching.
// Refuse a partial source. A draft review is limited to one small product set.
export const productFields = `id title status handle templateSuffix publishedAt onlineStoreUrl
  variantsCount{count} requiresSellingPlan`;
export const targetTags = `query TargetTags {
  shop{currencyCode}
  products(first:250,sortKey:ID){pageInfo{hasNextPage} nodes{${productFields} tags vendor productType}}
}`;
export const targetCollection = `query TargetCollection($id:ID!) {
  shop{currencyCode}
  collection(id:$id){id title products(first:25){pageInfo{hasNextPage} nodes{${productFields}}}}
}`;
export const targetVariants = `query TargetVariants($ids:[ID!]!){
  nodes(ids:$ids){... on ProductVariant{id sku price displayName selectedOptions{name value}
    inventoryPolicy sellableOnlineQuantity inventoryItem{tracked} product{id}
    sellingPlanGroups(first:1){nodes{id}}}}
}`;

export function migrateTargeting(db) {
  // Keep product IDs for per-editor comparisons, no raw tag or staff ID.
  db.exec(`CREATE TABLE IF NOT EXISTS draft_targets(
    shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
    editor TEXT NOT NULL,source TEXT NOT NULL,checked INTEGER NOT NULL,
    members TEXT NOT NULL CHECK(json_valid(members)),
    selection TEXT,digest TEXT,batch TEXT,
    PRIMARY KEY(shop,editor,source));
    CREATE INDEX IF NOT EXISTS draft_target_age ON draft_targets(shop,checked);`);
}

const input = z.strictObject({
  action: z.literal("targetDrafts"),
  kind: z.enum(["tag", "collection", "vendor", "productType", "catalog"]),
  exclude: z
    .array(z.string().regex(/^[1-9]\d{0,23}$/))
    .max(25)
    .refine((ids) => new Set(ids).size === ids.length)
    .default([]),
  value: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}]+$/u),
  name: z.string().trim().min(1).max(120),
  date: z.iso.date(),
  mode: z.enum(["preview", "save"]),
  selection: z.uuid().optional(),
  reviewed: z.literal(true).optional(),
});
export const normalizeTag = (value) =>
  value.trim().normalize("NFC").toLowerCase();
const number = (gid) => gid.split("/").at(-1);
const stale = () => {
  throw new CampaignError("preview_changed", 409);
};
const unavailable = () => {
  throw new CampaignError("targeting_unavailable", 503);
};
const limit = () => {
  throw new CampaignError("targeting_limit", 422);
};
const textTag = (key, input) =>
  createHmac("sha256", key)
    .update(JSON.stringify(["draft-target-1", ...input]))
    .digest("base64url");
const maxAge = 300_000;
const day = 86_400_000;
async function read(reader, query, variables) {
  try {
    return await reader(query, variables);
  } catch {
    unavailable();
  }
}

// Validate one product node and decide whether it belongs to the source.
// Returns null for a non-member. A malformed node refuses the whole read.
// The catalog-scale job engine (features/catalog-rules) shares this parser.
export function targetProduct(p, kind, value) {
  if (
    !/^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/.test(p?.id) ||
    typeof p.title !== "string"
  )
    unavailable();
  if (kind === "tag") {
    if (!Array.isArray(p.tags) || p.tags.some((tag) => typeof tag !== "string"))
      unavailable();
    if (!p.tags.some((tag) => normalizeTag(tag) === value)) return null;
  }
  if (kind === "vendor" || kind === "productType") {
    if (typeof p[kind] !== "string") unavailable();
    if (normalizeTag(p[kind]) !== value) return null;
  }
  const {
    id,
    title,
    status,
    handle,
    templateSuffix,
    publishedAt,
    onlineStoreUrl,
    requiresSellingPlan,
  } = p;
  const count = p.variantsCount?.count;
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    typeof requiresSellingPlan !== "boolean"
  )
    unavailable();
  return {
    id,
    title,
    status,
    handle,
    templateSuffix,
    publishedAt,
    onlineStoreUrl,
    requiresSellingPlan,
    count,
  };
}

async function membership(reader, kind, value) {
  const byTag = kind === "tag",
    scan = kind !== "collection";
  const data = scan
    ? await read(reader, targetTags, {})
    : await read(reader, targetCollection, { id: value });
  if (
    !data?.shop?.currencyCode ||
    (!scan &&
      (data.collection?.id !== value ||
        typeof data.collection.title !== "string"))
  )
    unavailable();
  const source = scan ? data.products : data.collection.products;
  if (source?.pageInfo?.hasNextPage === true) limit();
  if (!Array.isArray(source?.nodes) || source.pageInfo?.hasNextPage !== false)
    unavailable();
  if (source.nodes.length > (scan ? 250 : 25)) limit();
  const found = [],
    seen = new Set();
  for (const p of source.nodes) {
    if (seen.has(p?.id)) unavailable();
    const product = targetProduct(p, kind, value);
    seen.add(p.id);
    if (product) found.push(product);
  }
  if (found.length > 25 || found.reduce((n, p) => n + p.count, 0) > 25) limit();
  return {
    label: !scan
      ? data.collection.title
      : kind === "catalog"
        ? "Entire catalog"
        : value,
    currency: data.shop.currencyCode,
    products: found.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function catalog(d, shop) {
  const info = d.one(
    `SELECT i.generation,h.completed FROM installations i JOIN catalog_health h USING(shop)
    WHERE i.shop=? AND h.state='ready'`,
    shop,
  );
  if (!info?.generation || !info.completed) unavailable();
  return info;
}
export function localFamily(d, shop, product, cap = 26) {
  // Name the family index: with ORDER BY and LIMIT the planner otherwise
  // walks every variant of the shop, which a catalog-scale job cannot afford.
  return d.all(
    `SELECT i.*,m.sku,m.price,m.currency,m.template,m.handle,m.options,
    (select h.name<>'' from draft_history h where h.shop=i.shop and h.id=i.id
     order by h.revision desc limit 1) drafted,
    exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending,
    exists(select 1 from protections x where x.shop=i.shop and x.id=i.id) owned
    FROM items i INDEXED BY catalog_family JOIN catalog_meta m USING(shop,id)
    WHERE i.shop=? AND i.product_gid=? AND i.url IS NOT NULL ORDER BY i.id LIMIT ?`,
    shop,
    product,
    cap,
  );
}
function mismatch(row, p, currency, node) {
  return (
    !node ||
    node.product?.id !== p.id ||
    node.inventoryItem?.tracked !== true ||
    node.displayName !== row.title ||
    !node.price ||
    node.price !== row.price ||
    currency !== row.currency ||
    (node.sku ?? null) !== row.sku ||
    JSON.stringify(node.selectedOptions) !== row.options ||
    node.inventoryPolicy !== row.policy ||
    node.sellableOnlineQuantity !== row.stock ||
    !Array.isArray(node.sellingPlanGroups?.nodes) ||
    Number(node.sellingPlanGroups.nodes.length > 0) !== row.has_group ||
    p.count !== row.variant_count ||
    p.handle !== row.handle ||
    Number(p.requiresSellingPlan) !== row.planonly ||
    "product" + (p.templateSuffix ? "." + p.templateSuffix : "") !==
      row.template
  );
}
export const targetReasons = {
  unpublished: "Publish online, track every variant and sync products.",
  changed: "Shopify details changed. Sync products and preview again.",
  conflict: "Review the existing purchase options or checkout restriction.",
  stock: "Every variant must be tracked and sold out.",
  oversell: "Disable overselling before applying checkout protection.",
  drafted: "Existing draft kept.",
  sku: "SKU exceeds the batch limit.",
};
// A product must be active, published and completely present in the local
// catalog before any of its variants is read from Shopify.
export function targetStructure(p, items) {
  return (
    p.status === "ACTIVE" &&
    Boolean(p.onlineStoreUrl || p.publishedAt) &&
    items.length > 0 &&
    items.length === p.count
  );
}
// Reasons that need only the synced catalog, in their review order.
export function familyReason(items) {
  if (
    items.some(
      (i) =>
        i.pending || i.has_group !== 0 || i.plan || (i.planonly && !i.owned),
    )
  )
    return targetReasons.conflict;
  if (items.some((i) => i.stock == null || i.stock > 0))
    return targetReasons.stock;
  if (items.some((i) => !i.planonly && i.policy !== "DENY"))
    return targetReasons.oversell;
}
// The per-product safety checks. `live` maps variant GIDs to the nodes just
// read from Shopify. `reason` is set when the whole product is excluded.
export function targetVerdict(p, items, currency, live) {
  const product = number(p.id);
  if (!targetStructure(p, items))
    return {
      reason: targetReasons.unpublished,
      rows: [{ product, title: p.title, reason: targetReasons.unpublished }],
    };
  const reason = items.some((i) =>
    mismatch(i, p, currency, live.get("gid://shopify/ProductVariant/" + i.id)),
  )
    ? targetReasons.changed
    : familyReason(items);
  return {
    reason,
    rows: items.map((i) => {
      const sku = i.sku || "";
      return {
        product,
        id: i.id,
        title: i.title,
        sku,
        price: i.price,
        currency: i.currency,
        reason:
          reason ||
          (i.drafted
            ? targetReasons.drafted
            : sku.length > 120
              ? targetReasons.sku
              : undefined),
      };
    }),
  };
}
async function candidates(d, shop, reader, source) {
  const groups = source.products.map((p) => ({
    p,
    items: localFamily(d, shop, p.id),
  }));
  const ids = groups.flatMap(({ items }) =>
    items.map((i) => "gid://shopify/ProductVariant/" + i.id),
  );
  if (ids.length > 25) limit();
  const nodes = ids.length
    ? (await read(reader, targetVariants, { ids }))?.nodes
    : [];
  if (
    !Array.isArray(nodes) ||
    nodes.length !== ids.length ||
    nodes.some((n, i) => n && n.id !== ids[i])
  )
    unavailable();
  const live = new Map(nodes.map((node, i) => [ids[i], node]));
  const rows = [];
  for (const { p, items } of groups)
    rows.push(...targetVerdict(p, items, source.currency, live).rows);
  return rows;
}

// Only explicit editor commands can create drafts. The worker has no rule to
// run. Each confirmation rereads membership and consumes one scoped preview.
export async function targetDrafts(d, shop, actor, key, reader, body) {
  const command = input.parse(body);
  const { kind, name, date, selection, mode, reviewed } = command;
  if (!actor || !key) unavailable();
  if (Date.parse(date + "T12:00Z") <= Date.now())
    throw new CampaignError("elapsed_date", 422);
  const value =
    kind === "catalog"
      ? z.literal("all").parse(command.value)
      : kind !== "collection"
        ? normalizeTag(command.value)
        : "gid://shopify/Collection/" +
          z
            .string()
            .regex(/^[1-9]\d{0,23}$/)
            .parse(command.value);
  const before = catalog(d, shop);
  const editor = textTag(key, [shop, before.generation, actor]);
  const sourceKey = textTag(key, [shop, kind, value]);
  const scope = [shop, editor, sourceKey];
  const previous = d.one(
    "SELECT * FROM draft_targets WHERE shop=? AND editor=? AND source=?",
    ...scope,
  );
  const saving = mode === "save";
  if (saving) {
    if (
      !reviewed ||
      !selection ||
      selection !== previous?.selection ||
      previous.checked <= Date.now() - maxAge
    )
      stale();
  } else if (selection || reviewed) stale();
  // Invalidate any older review for this same source before the next read.
  if (previous)
    d.run(
      "UPDATE draft_targets SET selection=NULL,digest=NULL,batch=NULL WHERE shop=? AND editor=? AND source=?",
      ...scope,
    );
  const source = await membership(reader, kind, value);
  const excluded = new Set(command.exclude);
  if (
    command.exclude.some(
      (id) => !source.products.some((p) => number(p.id) === id),
    )
  )
    throw new CampaignError("targeting_exclusion", 422);
  const rows = (await candidates(d, shop, reader, source)).map((row) =>
    excluded.has(row.product)
      ? { ...row, reason: "Excluded from this batch." }
      : row,
  );
  // A tag may be removed or a collection may change during the variant read.
  // Recheck the whole source immediately before saving any selected drafts.
  if (
    saving &&
    JSON.stringify(source) !==
      JSON.stringify(await membership(reader, kind, value))
  )
    stale();
  const now = Date.now(),
    current = catalog(d, shop);
  if (
    current.generation !== before.generation ||
    current.completed !== before.completed ||
    Date.parse(date + "T12:00Z") <= now
  )
    stale();
  const digest = textTag(key, [
    ...scope,
    current.completed,
    name,
    date,
    source,
    [...excluded].sort(),
    rows,
  ]);
  const selected = rows
    .filter((r) => !r.reason)
    .map((r) => ({ id: r.id, sku: r.sku, date }));
  const batch = { name, rows: selected };
  if (saving) {
    if (
      !selected.length ||
      digest !== previous.digest ||
      !previous.batch ||
      previous.checked <= now - maxAge
    )
      stale();
    const result = batchDrafts(
      d,
      shop,
      editor,
      { ...batch, proof: previous.batch },
      key,
      now,
    );
    return {
      saved: result.saved,
      ids: result.rows.filter((r) => !r.reason).map((r) => r.id),
    };
  }
  const preview = selected.length
    ? batchDrafts(d, shop, editor, batch, key, now)
    : null;
  if (preview && preview.eligible !== selected.length) unavailable();
  const token = preview ? randomUUID() : null;
  const members = source.products.map((p) => number(p.id));
  const prior =
    previous?.checked > now - day ? JSON.parse(previous.members) : [];
  const added = members.filter((id) => !prior.includes(id)),
    removed = prior.filter((id) => !members.includes(id));
  d.atomic(() => {
    d.run(
      "DELETE FROM draft_targets WHERE shop=? AND checked<=?",
      shop,
      now - day,
    );
    d.run(
      `INSERT OR REPLACE INTO draft_targets(shop,editor,source,checked,members,selection,digest,batch)
      VALUES(?,?,?,?,?,?,?,?)`,
      ...scope,
      now,
      JSON.stringify(members),
      token,
      digest,
      preview?.proof ?? null,
    );
    d.run(
      `DELETE FROM draft_targets WHERE shop=? AND editor=? AND source IN
      (SELECT source FROM draft_targets WHERE shop=? AND editor=? ORDER BY checked DESC,rowid DESC LIMIT -1 OFFSET 10)`,
      shop,
      editor,
      shop,
      editor,
    );
  });
  return {
    label: source.label,
    matched: members.length,
    rows,
    added,
    removed,
    eligible: selected.length,
    selection: token,
    expires: now + maxAge,
  };
}
