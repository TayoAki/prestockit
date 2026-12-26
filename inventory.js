import { z } from "zod";
export const listHooks = `query Hooks { webhookSubscriptions(first:100,topics:[INVENTORY_LEVELS_UPDATE]){nodes{id uri}} }`;
export const registerHook = `mutation Register($uri:String!){webhookSubscriptionCreate(topic:INVENTORY_LEVELS_UPDATE,webhookSubscription:{uri:$uri,format:JSON}){webhookSubscription{id topic uri} userErrors{message}}}`;
export const moveHook = `mutation Move($id:ID!,$uri:String!){webhookSubscriptionUpdate(id:$id,webhookSubscription:{uri:$uri}){webhookSubscription{id uri} userErrors{message}}}`;
// Only manage the dedicated inventory endpoint. Other subscriptions belong to TOML.
export async function ensureInventory(g, origin) {
  const url = new URL(origin);
  if (url.protocol !== "https:") throw Error("HTTPS required");
  const uri = url.origin + "/hooks/inventory";
  const {
    webhookSubscriptions: { nodes },
  } = await g(listHooks, {});
  const existing = nodes.find(
    (n) => new URL(n.uri).pathname === "/hooks/inventory",
  );
  if (existing?.uri === uri) return;
  const response = await g(
    existing ? moveHook : registerHook,
    existing ? { uri, id: existing.id } : { uri },
  );
  const result =
    response.webhookSubscriptionCreate || response.webhookSubscriptionUpdate;
  if (result.userErrors.length || result.webhookSubscription?.uri !== uri)
    throw Error("Inventory registration failed");
}

// Reconcile existing installations even if nobody reopens admin after a host change.
export function inventoryReconciler(origin, now = Date.now) {
  const next = new Map();
  return async (shop, g) => {
    if ((next.get(shop) ?? 0) > now()) return;
    try {
      await ensureInventory(g, origin);
      next.set(shop, now() + 6 * 60 * 60 * 1000);
    } catch {
      next.set(shop, now() + 60 * 1000);
      console.error("Inventory webhook reconciliation failed", shop);
    }
  };
}

// PS-01-15 / PS-14-01. A processed event confirms one received webhook
// reached the sync worker. It cannot establish future subscription health.
export function inventorySignal(d, shop, asOf = Date.now()) {
  const row = d.one(
    `SELECT recent.received latest, recent.processed processed,
      (SELECT min(received) FROM inventory_events
       WHERE shop=? AND processed IS NULL) pendingSince
      FROM (SELECT 1) LEFT JOIN
      (SELECT received,processed FROM inventory_events
       WHERE shop=? AND received>? ORDER BY received DESC,rowid DESC LIMIT 1) recent ON 1`,
    shop,
    shop,
    asOf - 7 * 86400000,
  );
  return { asOf, ...row };
}

// PS-03-06. Only the location ID is available with this app’s inventory scope.
export const catalogLevels = `query VariantLocationLevels($id:ID!,$after:String) {
 productVariant(id:$id){
  id sellableOnlineQuantity product{id}
  inventoryItem{
   id tracked inventoryLevels(first:50,after:$after){
    pageInfo{hasNextPage endCursor}
    nodes{
     location{id}
     quantities(names:["available","incoming","committed"]){name quantity}
    }
   }
  }
 }
}`;

const locationRequest = z.strictObject({
  action: z.literal("inventoryByLocation"),
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  product: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/),
});
const quantity = z.object({
  name: z.enum(["committed", "available", "incoming"]),
  quantity: z.int32(),
});
const levelPage = z.object({
  id: z.string(),
  product: z.object({ id: z.string() }),
  sellableOnlineQuantity: z.int32(),
  inventoryItem: z.object({
    id: z.string().regex(/^gid:\/\/shopify\/InventoryItem\/[1-9]\d{0,23}$/),
    tracked: z.literal(true),
    inventoryLevels: z.object({
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().min(1).max(2048).nullable(),
      }),
      nodes: z
        .array(
          z.object({
            location: z.object({
              id: z
                .string()
                .regex(/^gid:\/\/shopify\/Location\/[1-9]\d{0,23}$/),
            }),
            quantities: z.array(quantity).length(3),
          }),
        )
        .max(50),
    }),
  }),
});

// This report never updates the catalog or triggers notification work. Shopify
// computes the online total independently of per-location quantities.
export async function locationReport(d, shop, g, body, expires) {
  const { id, product } = locationRequest.parse(body);
  const gid = "gid://shopify/ProductVariant/" + id;
  const changed = { error: "catalog_changed" };
  const unavailable = { error: "locations_unavailable" };
  const binding = () =>
    d.one(
      `
   SELECT a.generation,h.attempted,h.completed
     FROM items i JOIN installations a USING(shop) JOIN catalog_health h USING(shop)
     JOIN stores s USING(shop)
     WHERE i.shop=? AND i.id=? AND i.product_gid=? AND i.url IS NOT NULL
       AND h.state='ready' AND h.completed>=h.attempted AND s.dirty=0
       AND NOT EXISTS (SELECT 1 FROM inventory_events e WHERE e.shop=i.shop AND e.processed IS NULL)`,
      shop,
      id,
      product,
    );
  const initial = binding();
  if (!initial) return changed;
  const current = () => {
    const now = binding();
    return (
      now?.generation === initial.generation &&
      now.attempted === initial.attempted &&
      now.completed === initial.completed
    );
  };
  const locations = new Set(),
    cursors = new Set(),
    levels = [];
  let after = null,
    online,
    inventoryId;
  const checkedAt = Date.now();
  // Bound work under the shop lock. Never present the first pages as complete.
  for (let page = 0; page < 20; page++) {
    if (Date.now() >= expires) return { error: "expired" };
    if (Date.now() - checkedAt >= 20000) return unavailable;
    let result;
    try {
      result = await g(catalogLevels, { id: gid, after });
    } catch {
      return unavailable;
    }
    if (Date.now() >= expires) return { error: "expired" };
    if (Date.now() - checkedAt >= 20000) return unavailable;
    if (!current()) return changed;
    const parsed = levelPage.safeParse(result?.productVariant);
    if (!parsed.success) return unavailable;
    const v = parsed.data;
    if (
      v.id !== gid ||
      v.product.id !== product ||
      (page > 0 &&
        (v.inventoryItem.id !== inventoryId ||
          v.sellableOnlineQuantity !== online))
    )
      return unavailable;
    online = v.sellableOnlineQuantity;
    inventoryId = v.inventoryItem.id;
    const { nodes, pageInfo } = v.inventoryItem.inventoryLevels;
    if (!nodes.length && (pageInfo.hasNextPage || page > 0)) return unavailable;
    for (const node of nodes) {
      const location = node.location.id.split("/").pop();
      const amounts = Object.fromEntries(
        node.quantities.map((q) => [q.name, q.quantity]),
      );
      if (locations.has(location) || Object.keys(amounts).length !== 3)
        return unavailable;
      locations.add(location);
      levels.push({ location, ...amounts });
    }
    if (!pageInfo.hasNextPage)
      return { id, product, online, levels, checkedAt };
    if (!pageInfo.endCursor || cursors.has(pageInfo.endCursor))
      return unavailable;
    after = pageInfo.endCursor;
    cursors.add(after);
  }
  return unavailable;
}
