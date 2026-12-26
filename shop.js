import { randomUUID } from "node:crypto";
import { z } from "zod";
import "@shopify/shopify-api/adapters/node";
import { shopifyApi, RequestedTokenType } from "@shopify/shopify-api";
export const version = "2026-10";
export const domain = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
export function client(env) {
  return shopifyApi({
    apiKey: env.SHOPIFY_API_KEY,
    apiSecretKey: env.SHOPIFY_API_SECRET,
    hostName: new URL(env.APP_URL).host,
    apiVersion: version,
    isEmbeddedApp: true,
    scopes: env.SCOPES?.split(",") || [],
  });
}
export function sessionManager(api, d, v) {
  function save(session, expectedShop) {
    if (session.shop !== expectedShop || session.isOnline)
      throw Error("Invalid offline session binding");
    const { shop, accessToken, refreshToken, expires } = session;
    if (!refreshToken || !accessToken || !expires)
      throw Error("Missing credentials");
    d.run(
      "insert into stores(shop,token) values(?,?) on conflict(shop) do update set token=excluded.token",
      shop,
      v.seal(shop, { accessToken, refreshToken, expires: +expires }),
    );
    return accessToken;
  }
  return async (shop, sessionToken, { rotate = false } = {}) => {
    const row = d.one("select token from stores where shop=?", shop);
    if (row) {
      const token = v.open(shop, row.token);
      if (!rotate && token.expires > Date.now() + 120000)
        return token.accessToken;
      try {
        return save(
          (
            await api.auth.refreshToken({
              shop,
              refreshToken: token.refreshToken,
            })
          ).session,
          shop,
        );
      } catch (e) {
        if (!sessionToken) throw e;
      }
    }
    if (!sessionToken) throw Error("Reopen app");
    return save(
      (
        await api.auth.tokenExchange({
          shop,
          sessionToken,
          requestedTokenType: RequestedTokenType.OfflineAccessToken,
          expiring: true,
        })
      ).session,
      shop,
    );
  };
}
// The HTTP middleware logs only error names. Keep categories static and free
// of Shopify payloads, IDs and customer or staff details.
function operationError(name, message) {
  return Object.assign(new Error(message), { name });
}

export function graphql(
  shop,
  token,
  transport = fetch,
  delay = (ms) => new Promise((done) => setTimeout(done, ms)),
) {
  if (!domain.test(shop)) throw Error("Invalid domain");
  return async (query, variables) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const retry = attempt < 3 && /^\s*query\b/.test(query);
      const r = await transport(
        "https://" + shop + "/admin/api/" + version + "/graphql.json",
        {
          method: "POST",
          headers: {
            "X-Shopify-Access-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(15000),
        },
      );
      if (retry && [429, 502, 503, 504].includes(r.status)) {
        await delay(
          Math.max(
            500 * 2 ** attempt,
            Math.min(10000, Number(r.headers.get("Retry-After")) * 1000 || 0),
          ),
        );
        continue;
      }
      if (!r.ok)
        throw operationError(
          "ShopifyHttp" + r.status,
          "Admin HTTP " + r.status,
        );
      const { data, errors } = await r.json();
      if (
        retry &&
        errors?.length &&
        errors.every((e) => e.extensions?.code === "THROTTLED")
      ) {
        await delay(1000 * 2 ** attempt);
        continue;
      }
      if (errors?.length || !data) {
        const code = errors?.[0]?.extensions?.code;
        const type =
          code === "THROTTLED"
            ? "ShopifyThrottled"
            : code === "ACCESS_DENIED"
              ? "ShopifyScopeDenied"
              : "ShopifyGraphQL";
        throw operationError(type, "Admin GraphQL error");
      }
      return data;
    }
  };
}
const catalogVariantFields = `id sellingPlanGroups(first:2){nodes{id}} displayName sku price selectedOptions{name value} sellableOnlineQuantity inventoryPolicy inventoryItem{tracked}`;
const catalogProductFields = `id variantsCount{count} requiresSellingPlan onlineStoreUrl publishedAt handle templateSuffix`;
export const catalog = `query Catalog($after:String){ shop{currencyCode} productVariants(first:100,after:$after,query:"product_status:active"){pageInfo{hasNextPage endCursor} nodes{${catalogVariantFields} product{${catalogProductFields}}}}}`;
export const catalogFamily = `query CatalogFamily($id:ID!,$first:Int!){
  shop{currencyCode}
  product(id:$id){
    ${catalogProductFields} status
    variants(first:$first){pageInfo{hasNextPage} nodes{${catalogVariantFields} product{id}}}
  }
}`;
export const create = `mutation Create($input:SellingPlanGroupInput!,$resources:SellingPlanGroupResourceInput!){sellingPlanGroupCreate(input:$input,resources:$resources){userErrors{message} sellingPlanGroup{id sellingPlans(first:1){nodes{id}}}}}`;
export const remove = `mutation Remove($id:ID!){sellingPlanGroupDelete(id:$id){deletedSellingPlanGroupId userErrors{message}}}`;
export async function sync(d, shop, g) {
  const scan = randomUUID();
  d.atomic(() => {
    const started = Date.now();
    d.run(
      "INSERT INTO catalog_health(shop,attempted,state) VALUES(?,?,'syncing') ON CONFLICT(shop) DO UPDATE SET attempted=excluded.attempted,state='syncing'",
      shop,
      started,
    );
    const binding = d.run(
      `INSERT INTO catalog_binding(shop,generation,scan,attempted)
       SELECT shop,generation,?,? FROM installations WHERE shop=?
       ON CONFLICT(shop) DO UPDATE SET generation=excluded.generation,
         scan=excluded.scan,attempted=excluded.attempted,completed=NULL`,
      scan,
      started,
      shop,
    );
    if (!binding.changes) throw Error("No catalog installation");
  });
  try {
    return await syncSnapshot(d, shop, g, true, scan);
  } catch (error) {
    d.run(
      `UPDATE catalog_health SET state='failed' WHERE shop=?
      AND EXISTS (SELECT 1 FROM catalog_binding b
        WHERE b.shop=catalog_health.shop AND b.scan=? AND b.completed IS NULL)`,
      shop,
      scan,
    );
    throw error;
  }
}

// Product search can lag behind a publication webhook. Use the direct
// product connection once per sync, bounded to one catalog page, before
// writing any rows. Never splice data from two versions of a family.
const repairRow = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d*$/),
  product: z.object({ id: z.string() }),
  displayName: z.string(),
  sku: z.string().nullable(),
  price: z.string().min(1),
  selectedOptions: z.array(z.object({ name: z.string(), value: z.string() })),
  sellableOnlineQuantity: z.int(),
  inventoryPolicy: z.enum(["DENY", "CONTINUE"]),
  inventoryItem: z.object({ tracked: z.boolean() }),
  sellingPlanGroups: z.object({
    nodes: z.array(z.object({ id: z.string().min(1) })).max(2),
  }),
});
const repairProduct = z.object({
  id: z.string(),
  status: z.literal("ACTIVE"),
  variantsCount: z.object({ count: z.int() }),
  requiresSellingPlan: z.boolean(),
  onlineStoreUrl: z.string().nullable(),
  publishedAt: z.string().nullable(),
  handle: z.string().min(1),
  templateSuffix: z.string().nullable(),
  variants: z.object({
    pageInfo: z.object({ hasNextPage: z.literal(false) }),
    nodes: z.array(repairRow).max(100),
  }),
});
async function repairFamily(g, items, owners, counts, currency) {
  const candidate = items.find(({ product: p }) => {
    const expected = p.variantsCount?.count;
    return (
      Number.isSafeInteger(expected) &&
      expected > 1 &&
      expected <= 100 &&
      counts.get(p.id) < expected &&
      /^gid:\/\/shopify\/Product\/[1-9]\d*$/.test(p.id)
    );
  });
  if (!candidate || !currency) return items;
  const {
    id,
    variantsCount: { count: first },
  } = candidate.product;
  let data;
  try {
    data = await g(catalogFamily, { id, first });
  } catch {
    // A failed optional read must not keep the worker dirty indefinitely.
    // The original variant_count still prevents launching this family.
    return items;
  }
  if (data?.shop?.currencyCode !== currency) return items;
  const parsed = repairProduct.safeParse(data?.product);
  if (!parsed.success) return items;
  const { variants, ...product } = parsed.data;
  if (
    product.id !== id ||
    !(product.onlineStoreUrl || product.publishedAt) ||
    product.variantsCount.count !== first ||
    variants.nodes.length !== first
  )
    return items;
  const ids = new Set();
  for (const node of variants.nodes) {
    if (
      node.product.id !== id ||
      ids.has(node.id) ||
      (owners.has(node.id) && owners.get(node.id) !== id)
    )
      return items;
    ids.add(node.id);
  }
  for (const [variant, owner] of owners)
    if (owner === id && !ids.has(variant)) return items;
  return items
    .filter((n) => n.product.id !== id)
    .concat(
      variants.nodes
        .filter((n) => n.inventoryItem.tracked)
        .map((n) => ({ ...n, product })),
    );
}

async function syncSnapshot(d, shop, g, retry, scan) {
  let after = null;
  let items = [];
  const owners = new Map(),
    counts = new Map();
  let currency = null;
  const cursors = new Set();
  do {
    const {
      shop: info,
      productVariants: { nodes, pageInfo },
    } = await g(catalog, { after });
    if (currency && currency !== info?.currencyCode)
      throw Error("Currency changed mid-sync");
    currency = info?.currencyCode ?? null;
    for (const n of nodes) {
      // variantsCount includes untracked siblings, including on other pages.
      if (!owners.has(n.id)) {
        owners.set(n.id, n.product.id);
        counts.set(n.product.id, (counts.get(n.product.id) ?? 0) + 1);
      }
      if (
        (n.product.onlineStoreUrl || n.product.publishedAt) &&
        n.inventoryItem.tracked
      )
        items.push(n);
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    if (pageInfo.hasNextPage && (!after || cursors.has(after))) {
      // Shopify search can temporarily lose a cursor during bulk deletion.
      if (!retry) throw Error("Invalid catalog cursor");
      await new Promise((resolve) => setTimeout(resolve, 750));
      return syncSnapshot(d, shop, g, false, scan);
    }
    cursors.add(after);
  } while (after);
  items = await repairFamily(g, items, owners, counts, currency);
  d.atomic(() => {
    if (
      !d.one(
        `SELECT 1 FROM catalog_binding b
      JOIN installations i USING(shop,generation)
      JOIN catalog_health h USING(shop,attempted)
      WHERE b.shop=? AND b.scan=? AND b.completed IS NULL AND h.state='syncing'`,
        shop,
        scan,
      )
    )
      throw Error("Catalog sync superseded");
    d.run("update items set url=null where shop=?", shop);
    for (const n of items)
      d.run(
        `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,product_gid,has_group) values(?,?,?,?,?,?,?,?,?,?) on conflict(shop,id) do update set title=excluded.title,url=excluded.url,stock=excluded.stock,policy=excluded.policy,planonly=excluded.planonly,variant_count=excluded.variant_count,has_group=excluded.has_group,product_gid=excluded.product_gid`,
        shop,
        n.id.split("/").pop(),
        n.displayName,
        n.product.onlineStoreUrl ||
          "https://" + shop + "/products/" + n.product.handle,
        n.sellableOnlineQuantity,
        n.inventoryPolicy,
        Number(n.product.requiresSellingPlan === true),
        // During publication, an earlier page can still describe an only
        // child. An impossible count must never allow a single-variant launch.
        n.product.id &&
          n.product.variantsCount?.count < counts.get(n.product.id)
          ? null
          : (n.product.variantsCount?.count ?? null),
        n.product.id ?? null,
        n.sellingPlanGroups
          ? Number(n.sellingPlanGroups.nodes.length > 0)
          : null,
      );
    // A merchant may have released checkout protection in Shopify. A new
    // external restriction must never inherit authority from the old one.
    d.run(
      "delete from protections where shop=? and id in (select id from items where shop=? and url is not null and planonly=0)",
      shop,
      shop,
    );
    d.run("delete from catalog_meta where shop=?", shop);
    for (const n of items)
      d.run(
        "insert into catalog_meta(shop,id,sku,price,currency,template,handle,options,group_ref) values(?,?,?,?,?,?,?,?,?)",
        shop,
        n.id.split("/").pop(),
        n.sku ?? null,
        n.price ?? null,
        currency,
        "product" +
          (n.product.templateSuffix ? "." + n.product.templateSuffix : ""),
        n.product.handle ?? null,
        JSON.stringify(n.selectedOptions || []),
        n.sellingPlanGroups?.nodes.length === 1
          ? n.sellingPlanGroups.nodes[0].id
          : null,
      );
    d.run(
      `DELETE FROM placement_checks AS p WHERE p.shop=? AND NOT EXISTS (
      SELECT 1 FROM catalog_meta c JOIN items i USING(shop,id)
      WHERE c.shop=p.shop AND c.id=p.id AND c.template=p.template AND i.product_gid=p.product AND i.url IS NOT NULL)`,
      shop,
    );
    const completed = Date.now();
    d.run(
      "UPDATE catalog_binding SET completed=? WHERE shop=? AND scan=?",
      completed,
      shop,
      scan,
    );
    d.run(
      "update catalog_health set state='ready',completed=? where shop=?",
      completed,
      shop,
    );
  });
}
export const lookupPlans = `query VariantPlans($id:ID!){productVariant(id:$id){sellingPlanGroups(first:20){pageInfo{hasNextPage} nodes{id merchantCode sellingPlans(first:2){nodes{id category deliveryPolicy{... on SellingPlanFixedDeliveryPolicy{fulfillmentExactTime}}}}}}}}`;
export const recoveryOwner = `query RecoverOwner($filter:String!){sellingPlanGroups(first:2,query:$filter){nodes{id merchantCode} pageInfo{hasNextPage}}}`;

// Liquid appId is optional and can be null. Only an exact group returned
// under the authenticated app's CURRENT filter proves this association.
// It does not grant permission to change product-wide purchase protection.
export async function verifyOwnedGroup(g, groupid, code) {
  const match = /^gid:\/\/shopify\/SellingPlanGroup\/([1-9]\d{0,23})$/.exec(
    groupid,
  );
  if (!match || (code !== undefined && !code)) return false;
  const { sellingPlanGroups } = await g(recoveryOwner, {
    filter: "app_id:CURRENT AND id:" + match[1],
  });
  const rows = sellingPlanGroups?.nodes;
  return (
    sellingPlanGroups?.pageInfo?.hasNextPage === false &&
    rows?.length === 1 &&
    rows[0].id === groupid &&
    (code === undefined || rows[0].merchantCode === code)
  );
}
// Deposit terms come from features/deposits. Without a registered lookup, or
// when the lookup has no Shopify-confirmed deposit terms for the exact plan,
// every path below stays on the pay-in-full default.
let depositTerms = null;
export function registerDepositTerms(lookup) {
  depositTerms = typeof lookup === "function" ? lookup : null;
}
export async function recoverPlan(d, shop, g, pending, terms) {
  const { productVariant } = await g(lookupPlans, {
    id: "gid://shopify/ProductVariant/" + pending.id,
  });
  if (!productVariant || productVariant.sellingPlanGroups.pageInfo.hasNextPage)
    return false;
  const groups = productVariant.sellingPlanGroups.nodes.filter(
    (n) => n.merchantCode === pending.code,
  );
  if (!groups.length) {
    // Require a separate deliberate publish after a fresh negative lookup.
    if (Date.now() - pending.created > 300000)
      d.run(
        "delete from pending_plans where shop=? and code=?",
        shop,
        pending.code,
      );
    return false;
  }
  if (groups.length !== 1 || groups[0].sellingPlans.nodes.length !== 1)
    return false;
  if (
    productVariant.sellingPlanGroups.nodes.length !== 1 ||
    !pending.code ||
    !(await verifyOwnedGroup(g, groups[0].id, pending.code))
  )
    return false;
  const plan = groups[0].sellingPlans.nodes[0];
  if (
    plan.category !== "PRE_ORDER" ||
    Date.parse(plan.deliveryPolicy?.fulfillmentExactTime) !==
      Date.parse(pending.eta + "T12:00Z")
  )
    return false;
  // Only reconcile a guarded publish for the exact revision that created this
  // pending write. A later date-change recovery is not a second publication.
  const offer = d.one(
    `SELECT o.revision FROM offer_changes o
    JOIN draft_history h USING(shop,id,revision)
    JOIN items i USING(shop,id)
    WHERE o.shop=? AND o.id=? AND o.operation='publish' AND o.phase='pending'
      AND i.plan IS NULL AND o.changed<=? AND h.date=?
    ORDER BY o.changed DESC,o.revision DESC LIMIT 1`,
    shop,
    pending.id,
    pending.created,
    pending.eta,
  );
  if (offer)
    await (terms ? terms.verify : verifyPublished)(g, {
      ...pending,
      groupid: groups[0].id,
      plan: plan.id.split("/").pop(),
    });
  recordPlan(d, shop, pending, pending.eta, groups[0], offer?.revision);
  return true;
}
// Stock sources (parity rows 18 and 29). features/quantity-caps registers a
// resolver for one database handle, and only while FEATURE_QUANTITY_CAPS=1.
// Without a resolver nothing below changes: every variant of the product must
// be sold out before a preorder, exactly as before. With one, a variant the
// merchant declared as "presold from stock on hand" may hold stock. It must
// then DENY overselling and its plan reserves inventory at sale, so Shopify's
// own inventory decrement is the hard, atomic limit.
const stockSources = new WeakMap();
export function registerStockSources(d, resolver) {
  if (typeof resolver?.has !== "function" || typeof resolver.ids !== "function")
    throw Error("Invalid stock source resolver");
  stockSources.set(d, resolver);
}
export function fromStock(d, shop, id) {
  return stockSources.get(d)?.has(shop, id) === true;
}
export function stockSourceIds(d, shop) {
  return stockSources.get(d)?.ids(shop) ?? [];
}
function markSources(d, shop, rows) {
  const resolver = stockSources.get(d);
  if (resolver)
    for (const row of rows) if (resolver.has(shop, row.id)) row.presold = true;
  return rows;
}
export function family(d, shop, item) {
  if (item.variant_count === 1) return markSources(d, shop, [item]);
  if (!item.product_gid || !(item.variant_count > 1)) return [];
  const rows = markSources(d, shop, familyRows(d, shop, item));
  return rows.length === item.variant_count &&
    rows.every((r) => r.variant_count === item.variant_count) &&
    rows.some((r) => r.id === item.id)
    ? rows
    : [];
}
function familyRows(d, shop, item) {
  return d.all(
    "select i.*,exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending from items i where shop=? and product_gid=? and url is not null",
    shop,
    item.product_gid,
  );
}
// terms is optional and comes from the deposit plan builder. Leaving it out
// sends exactly the pay-in-full request below.
export async function publish(
  d,
  shop,
  g,
  item,
  date,
  verify = false,
  terms = null,
) {
  const eta = new Date(date + "T12:00:00Z");
  const available = item.planonly ? family(d, shop, item) : [];
  const stocked = fromStock(d, shop, item.id);
  if (
    !(eta > Date.now()) ||
    eta.toISOString().slice(0, 10) !== date ||
    item.plan ||
    !item.planonly ||
    !available.length ||
    available.some((s) => s.stock == null || (s.stock > 0 && !s.presold)) ||
    !item.url ||
    item.policy !== (stocked ? "DENY" : "CONTINUE") ||
    (stocked ? !(item.stock > 0) : item.stock > 0)
  )
    throw Error("Ineligible");
  const pending = d.one(
    "select * from pending_plans where shop=? and id=?",
    shop,
    item.id,
  );
  if (pending) {
    if (await recoverPlan(d, shop, g, pending, terms)) return;
    throw Error("Publication awaiting reconciliation");
  }
  if (item.has_group !== 0)
    throw Error("Check existing Shopify purchase options before publishing");
  const code = "Preorder " + randomUUID();
  d.run(
    "insert into pending_plans values(?,?,?,?,?)",
    shop,
    item.id,
    code,
    date,
    Date.now(),
  );
  const name = "Preorder · ships " + date;
  // Deposit path only: the builder substitutes its policies in this request.
  const write = terms ? (query, input) => g(query, terms.shape(input)) : g;
  const {
    sellingPlanGroupCreate: { sellingPlanGroup: group, userErrors },
  } = await write(create, {
    resources: {
      productVariantIds: ["gid://shopify/ProductVariant/" + item.id],
    },
    input: {
      name,
      merchantCode: code,
      options: ["Shipping date"],
      sellingPlansToCreate: [
        {
          name,
          options: [date],
          category: "PRE_ORDER",
          billingPolicy: {
            fixed: {
              checkoutCharge: {
                type: "PERCENTAGE",
                value: { percentage: 100 },
              },
              remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
            },
          },
          deliveryPolicy: {
            fixed: {
              fulfillmentTrigger: "EXACT_TIME",
              fulfillmentExactTime: eta.toISOString(),
            },
          },
          inventoryPolicy: { reserve: stocked ? "ON_SALE" : "ON_FULFILLMENT" },
        },
      ],
    },
  });
  if (userErrors.length && !group)
    d.run("delete from pending_plans where shop=? and id=?", shop, item.id);
  if (userErrors.length || !group) throw Error("Plan rejected");
  if (verify)
    await (terms ? terms.verify : verifyPublished)(g, {
      ...item,
      groupid: group.id,
      plan: group.sellingPlans.nodes[0].id.split("/").pop(),
      eta: date,
    });
  recordPlan(d, shop, item, date, group);
}
function recordPlan(d, shop, item, date, group, recoveredRevision) {
  d.atomic(() => {
    d.run("delete from pending_plans where shop=? and id=?", shop, item.id);
    d.run(
      "update catalog_meta set group_ref=? where shop=? and id=?",
      group.id,
      shop,
      item.id,
    );
    // An attributed plan is still on hold until a subsequent explicit sync
    // has independently validated the whole family and current placement.
    if (recoveredRevision)
      d.run(
        "update offer_changes set changed=?,plan=? where shop=? and id=? and revision=? and operation='publish' and phase='pending'",
        Date.now(),
        group.sellingPlans.nodes[0].id.split("/").pop(),
        shop,
        item.id,
        recoveredRevision,
      );
    d.run(
      "insert or ignore into plans(shop,plan) values(?,?)",
      shop,
      group.sellingPlans.nodes[0].id.split("/").pop(),
    );
    d.run(
      "update items set plan=?,groupid=?,eta=?,has_group=1 where shop=? and id=?",
      group.sellingPlans.nodes[0].id.split("/").pop(),
      group.id,
      date,
      shop,
      item.id,
    );
  });
}
export async function pause(d, shop, g, item) {
  const { sellingPlanGroupDelete: r } = await g(remove, { id: item.groupid });
  if (r.userErrors.length || r.deletedSellingPlanGroupId !== item.groupid)
    throw Error("Delete failed");
  d.run(
    "update items set plan=null,groupid=null,eta=null,has_group=null where shop=? and id=?",
    shop,
    item.id,
  );
}

export const protectProduct = `mutation Protect($product:ProductUpdateInput!){productUpdate(product:$product){product{id requiresSellingPlan} userErrors{message}}}`;
export const inspectProduct = `query Inspect($id:ID!){
  productVariant(id:$id){
    inventoryPolicy sellableOnlineQuantity
    product {
      id requiresSellingPlan variantsCount{count}
      sellingPlanGroupsCount{count}
      sellingPlanGroups(first:2){nodes{id}}
    }
    sellingPlanGroups(first:2){nodes{id}}
  }
}`;

// A sibling's new plan can already appear in product.sellingPlanGroups
// while the count is still zero and this variant's connection is empty.
// A product-wide checkout change needs all three fresh reads to agree.
function checkoutProductMatches(variant, item, size) {
  const product = variant?.product;
  const groups = product?.sellingPlanGroups?.nodes;
  return (
    variant?.inventoryPolicy === "DENY" &&
    typeof product?.id === "string" &&
    product.id.length > 0 &&
    ((size === 1 && item.product_gid == null) ||
      product.id === item.product_gid) &&
    typeof product.requiresSellingPlan === "boolean" &&
    product.variantsCount?.count === size &&
    product.sellingPlanGroupsCount?.count === 0 &&
    Array.isArray(groups) &&
    groups.length === 0 &&
    Array.isArray(variant.sellingPlanGroups?.nodes)
  );
}

export async function protect(g, item, siblings = [item]) {
  const { productVariant: variant } = await g(inspectProduct, {
    id: "gid://shopify/ProductVariant/" + item.id,
  });
  const presold = siblings.some((s) => s.id === item.id && s.presold);
  if (
    !siblings.length ||
    !checkoutProductMatches(variant, item, siblings.length) ||
    variant.sellableOnlineQuantity == null ||
    (siblings.length > 1 &&
      siblings.some(
        (s) =>
          (s.stock > 0 && !s.presold) ||
          s.has_group !== 0 ||
          s.plan ||
          s.pending ||
          s.policy !== "DENY",
      )) ||
    (variant.sellableOnlineQuantity > 0 && !presold) ||
    !item.url ||
    variant.sellingPlanGroups.nodes.some(
      (group) => !group?.id || group.id !== item.groupid,
    )
  )
    throw Error("Product is not eligible for plan-only checkout");
  if (variant.product.requiresSellingPlan) return false;
  const id = variant.product.id;
  const { productUpdate: result } = await g(protectProduct, {
    product: { id, requiresSellingPlan: true },
  });
  if (
    result.userErrors.length ||
    result.product?.id !== id ||
    !result.product.requiresSellingPlan
  )
    throw Error("Shopify did not confirm checkout protection");
  return true;
}

export async function restoreSales(d, shop, g, item) {
  if (
    item.plan ||
    item.groupid ||
    !d.one("select 1 from protections where shop=? and id=?", shop, item.id) ||
    d.one("select 1 from pending_plans where shop=? and id=?", shop, item.id)
  )
    throw operationError(
      "RestoreOwnershipConflict",
      "Protection not managed here or publication active",
    );
  const siblings = item.variant_count > 1 ? family(d, shop, item) : [item];
  if (
    !siblings.length ||
    (siblings.length > 1 &&
      siblings.some(
        (s) =>
          s.policy !== "DENY" ||
          s.plan ||
          s.has_group !== 0 ||
          s.pending ||
          !d.one("select 1 from protections where shop=? and id=?", shop, s.id),
      ))
  )
    throw operationError(
      "RestoreVariantConflict",
      "Check every variant before restoring sales",
    );
  const { productVariant: v } = await g(inspectProduct, {
    id: "gid://shopify/ProductVariant/" + item.id,
  });
  if (
    !checkoutProductMatches(v, item, siblings.length) ||
    v.sellingPlanGroups.nodes.length
  )
    throw operationError(
      "RestoreInventoryConflict",
      "Check inventory and purchase options",
    );
  if (v.product.requiresSellingPlan) {
    const id = v.product.id;
    const { productUpdate: r } = await g(protectProduct, {
      product: { id, requiresSellingPlan: false },
    });
    if (
      r.userErrors.length ||
      r.product?.id !== id ||
      r.product.requiresSellingPlan !== false
    )
      throw operationError(
        "RestoreMutationUnconfirmed",
        "Restoration not confirmed",
      );
  }
  d.atomic(() => {
    for (const s of siblings)
      d.run("delete from protections where shop=? and id=?", shop, s.id);
  });
}

export const checkGroup = `query CheckGroup($id:ID!){sellingPlanGroup(id:$id){id productVariants(first:2){nodes{id}} products(first:1){nodes{id}} sellingPlans(first:2){nodes{id category deliveryPolicy{... on SellingPlanFixedDeliveryPolicy{fulfillmentExactTime}}}}}}`;
export async function expirePlans(d, shop, g, now = Date.now()) {
  const due = d.all(
    "select * from items where shop=? and plan is not null and groupid is not null and not exists(select 1 from pending_plans p where p.shop=items.shop and p.id=items.id) and (eta||'T12:00:00.000Z'<=? or exists(select 1 from end_schedule e where e.shop=items.shop and e.id=items.id and e.plan=items.plan and e.ends<=?)) order by eta",
    shop,
    new Date(now).toISOString(),
    now,
  );
  for (const item of due) {
    try {
      const { sellingPlanGroup: group } = await g(checkGroup, {
        id: item.groupid,
      });
      if (group === null) {
        d.run(
          "update items set plan=null,groupid=null,eta=null,has_group=null where shop=? and id=? and groupid=?",
          shop,
          item.id,
          item.groupid,
        );
        continue;
      }
      assertExclusive(group, item);
      await pause(d, shop, g, item);
    } catch {
      console.error("Expired plan needs reconciliation", shop, item.id);
    }
  }
}

// Never persist interactive tokens or fall back to store credentials for staff requests.
export async function staffSession(api, shop, sessionToken, subject) {
  const { session } = await api.auth.tokenExchange({
    shop,
    sessionToken,
    requestedTokenType: RequestedTokenType.OnlineAccessToken,
  });
  const info = session.onlineAccessInfo;
  if (
    !session.isOnline ||
    session.shop !== shop ||
    !session.accessToken ||
    !subject ||
    String(info?.associated_user?.id) !== String(subject)
  )
    return null;
  const scopes = new Set(
    (info.associated_user_scope || "").split(",").map((s) => s.trim()),
  );
  const read = (name) =>
    scopes.has("read_" + name) || scopes.has("write_" + name);
  if (!read("products") || !read("inventory") || !read("purchase_options"))
    return null;
  return {
    ...(info.associated_user.account_owner === true &&
    info.associated_user.email_verified === true &&
    info.associated_user.email
      ? {
          owner: {
            id: String(subject),
            email: info.associated_user.email,
            name: [
              info.associated_user.first_name,
              info.associated_user.last_name,
            ]
              .filter(Boolean)
              .join(" "),
          },
        }
      : {}),
    token: session.accessToken,
    canEdit:
      scopes.has("write_products") && scopes.has("write_purchase_options"),
    canReport: read("orders"),
    canTagOrders: scopes.has("write_orders"),
    // For features/fulfillment: whether this staff member may hold, release
    // or move fulfillment orders. Shopify enforces the permission on the
    // write itself; this only lets a panel hide controls that cannot work.
    canFulfill: scopes.has("write_merchant_managed_fulfillment_orders"),
  };
}

export const planContents = `query PlanContents($id:ID!){ sellingPlanGroup(id:$id){id productVariants(first:2){nodes{id}} products(first:1){nodes{id}} sellingPlans(first:2){nodes{id category billingPolicy{... on SellingPlanFixedBillingPolicy{remainingBalanceChargeTrigger checkoutCharge{type value{... on SellingPlanCheckoutChargePercentageValue{percentage}}}}} deliveryPolicy{... on SellingPlanFixedDeliveryPolicy{fulfillmentExactTime}}}}}}`;
export const updateOffer = `mutation ChangeOffer($id:ID!,$input:SellingPlanGroupInput!){sellingPlanGroupUpdate(id:$id,input:$input){userErrors{message} sellingPlanGroup{id sellingPlans(first:2){nodes{id deliveryPolicy{... on SellingPlanFixedDeliveryPolicy{fulfillmentExactTime}}}}}}}`;
export async function verifyExclusive(g, item) {
  const { sellingPlanGroup: group } = await g(planContents, {
    id: item.groupid,
  });
  return assertExclusive(group, item);
}
function assertExclusive(group, item) {
  const plans = group?.sellingPlans?.nodes;
  if (
    !item.groupid ||
    group?.id !== item.groupid ||
    group.products.nodes.length ||
    group.productVariants.nodes.length !== 1 ||
    group.productVariants.nodes[0].id !==
      "gid://shopify/ProductVariant/" + item.id ||
    plans?.length !== 1 ||
    plans[0].id !== "gid://shopify/SellingPlan/" + item.plan ||
    plans[0].category !== "PRE_ORDER" ||
    Date.parse(plans[0].deliveryPolicy?.fulfillmentExactTime) !==
      Date.parse(item.eta + "T12:00Z")
  )
    throw Error("Selling plan no longer matches this variant");
  return plans[0];
}
export async function verifyPublished(g, item) {
  const plan = await verifyExclusive(g, item);
  const fixed = plan.billingPolicy;
  if (
    fixed?.remainingBalanceChargeTrigger !== "NO_REMAINING_BALANCE" ||
    fixed.checkoutCharge?.type !== "PERCENTAGE" ||
    fixed.checkoutCharge.value?.percentage !== 100
  )
    throw Error("Shopify checkout charge could not be confirmed");
}
export async function updateShipDate(d, shop, g, item, date) {
  const when = Date.parse(date + "T12:00Z");
  const siblings = family(d, shop, item);
  const stocked = fromStock(d, shop, item.id);
  const cutoff = d.one(
    "select ends from end_schedule where shop=? and id=? and plan=?",
    shop,
    item.id,
    item.plan,
  );
  if (
    !siblings.length ||
    siblings.some(
      (row) =>
        row.stock == null ||
        (row.stock > 0 && !row.presold) ||
        !row.planonly ||
        !d.one(
          "select 1 from protections where shop=? and id=?",
          shop,
          row.id,
        ) ||
        row.pending ||
        row.has_group !== Number(Boolean(row.plan)),
    ) ||
    (cutoff && (cutoff.ends >= when || cutoff.ends <= Date.now()))
  )
    throw Error("Ineligible");
  if (
    !(when > Date.now()) ||
    new Date(when).toISOString().slice(0, 10) !== date ||
    date === item.eta ||
    !item.planonly ||
    !item.plan ||
    (item.stock > 0 && !stocked) ||
    item.policy !== (stocked ? "DENY" : "CONTINUE") ||
    Date.parse(item.eta + "T12:00Z") <= Date.now()
  )
    throw Error("Ineligible");
  const terms = depositTerms?.(d, shop, item) ?? null;
  await (terms ? terms.verify : verifyPublished)(g, item);
  const name = "Preorder · ships " + date,
    code = "Preorder " + randomUUID(),
    plan = "gid://shopify/SellingPlan/" + item.plan;
  d.run(
    "insert into pending_plans values(?,?,?,?,?)",
    shop,
    item.id,
    code,
    date,
    Date.now(),
  );
  const {
    sellingPlanGroupUpdate: { sellingPlanGroup: group, userErrors },
  } = await g(updateOffer, {
    id: item.groupid,
    input: {
      name,
      merchantCode: code,
      options: ["Shipping date"],
      sellingPlansToUpdate: [
        {
          id: plan,
          name,
          options: [date],
          deliveryPolicy: {
            fixed: {
              fulfillmentTrigger: "EXACT_TIME",
              fulfillmentExactTime: new Date(when).toISOString(),
            },
          },
          ...(terms ? terms.reschedule(date) : {}),
        },
      ],
    },
  });
  if (userErrors.length && !group)
    d.run("delete from pending_plans where shop=? and code=?", shop, code);
  if (
    userErrors.length ||
    group?.id !== item.groupid ||
    group.sellingPlans.nodes.length !== 1 ||
    group.sellingPlans.nodes[0].id !== plan ||
    Date.parse(
      group.sellingPlans.nodes[0].deliveryPolicy?.fulfillmentExactTime,
    ) !== when
  )
    throw Error("Date change not confirmed");
  // A deposit whose balance follows the ship date moved with it. Read it back.
  if (terms) await terms.verify(g, { ...item, eta: date });
  recordPlan(d, shop, item, date, group);
}
