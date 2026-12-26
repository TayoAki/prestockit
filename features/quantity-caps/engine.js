// Counter, reconciliation and enforcement for per-offer quantity caps.
// The reasoning, including the residual race window, is in DESIGN.md.
import { createHmac } from "node:crypto";
import { z } from "zod";
import { checkGroup, pause, verifyExclusive } from "../../shop.js";
import { wholesaleUnits } from "../channels/units.js";

export const namespace = "$app:prestockit";
export const key = "cap";
const day = 86400000;
// An order older than this is folded into an anonymous total and its record
// is deleted. Nothing older is ever counted again, so it cannot count twice.
export const horizon = 400 * day;
const idle = 30 * day;
// The shortest wait between two tries of one automatic pause.
export const retryPause = 20000;
// Orders read in one pass to confirm a count that has reached its cap.
const confirmBatch = 25;
const variantGid = "gid://shopify/ProductVariant/";
const planGid = "gid://shopify/SellingPlan/";
const orderGid = "gid://shopify/Order/";
const digits = /^[1-9]\d{0,23}$/;
// The handle of the validation Function in extensions/prestockit-cap-guard.
export const functionHandle = "prestockit-cap-guard";
// publicPlans (campaigns.js) binds every declared stock variant three times
// in one statement and SQLite accepts 32,766 bound values. This many declared
// variants leave room for the product IDs of the same statement.
export const maxStockSources = 10000;

export const queries = Object.freeze({
  order: `query QuantityCapsOrder($id:ID!,$after:String){order(id:$id){id createdAt cancelledAt lineItems(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{currentQuantity variant{id} sellingPlan{sellingPlanId}}}}}`,
  // Shopify refuses a single query whose requested cost is above 1,000
  // points. 25 orders of 10 lines with two objects each request about 850.
  // A longer order is counted from its own read (queries.order, about 300).
  sweep: `query QuantityCapsSweep($query:String!,$after:String){orders(first:25,after:$after,query:$query,sortKey:UPDATED_AT){pageInfo{hasNextPage endCursor} nodes{id createdAt cancelledAt lineItems(first:10){pageInfo{hasNextPage} nodes{currentQuantity variant{id} sellingPlan{sellingPlanId}}}}}}`,
  guard: `query QuantityCapsGuard($id:ID!){productVariant(id:$id){id inventoryPolicy inventoryItem{tracked} metafield(namespace:"${namespace}",key:"${key}"){value}}}`,
  reserve: `query QuantityCapsReserve($id:ID!){sellingPlanGroup(id:$id){id sellingPlans(first:2){nodes{id inventoryPolicy{reserve}}}}}`,
  // Validation needs the read_validations scope. Without it the request is
  // refused and the state stays unknown (detectCheckout).
  validations: `query QuantityCapsValidations{validations(first:50){pageInfo{hasNextPage} nodes{id enabled blockOnFailure shopifyFunction{handle}}}}`,
  contact: "query QuantityCapsContact{shop{email}}",
  set: `mutation QuantityCapsSet($metafields:[MetafieldsSetInput!]!){metafieldsSet(metafields:$metafields){metafields{key value} userErrors{message}}}`,
});

export function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quantity_caps_rules(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,
      cap INTEGER CHECK(cap IS NULL OR cap>0),
      per_order INTEGER CHECK(per_order IS NULL OR per_order>0),
      hold_back INTEGER NOT NULL DEFAULT 0 CHECK(hold_back>=0),
      source TEXT NOT NULL DEFAULT 'backorder' CHECK(source IN('backorder','stock')),
      started INTEGER NOT NULL,
      folded INTEGER NOT NULL DEFAULT 0 CHECK(folded>=0),
      wanted TEXT,sent TEXT,confirmed TEXT,
      sync TEXT NOT NULL DEFAULT 'idle' CHECK(sync IN('idle','sending','uncertain')),
      checked INTEGER NOT NULL DEFAULT 0,
      drift TEXT CHECK(drift IS NULL OR drift IN('policy','reserve','guard')),
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id));
    CREATE TABLE IF NOT EXISTS quantity_caps_orders(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_tag TEXT NOT NULL,ref TEXT,created INTEGER NOT NULL,
      dirty INTEGER NOT NULL DEFAULT 1 CHECK(dirty IN(0,1)),
      erased INTEGER NOT NULL DEFAULT 0 CHECK(erased IN(0,1)),
      attempts INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,order_tag));
    CREATE INDEX IF NOT EXISTS quantity_caps_orders_dirty ON quantity_caps_orders(shop,dirty,attempts,updated);
    CREATE INDEX IF NOT EXISTS quantity_caps_orders_age ON quantity_caps_orders(shop,created);
    CREATE TABLE IF NOT EXISTS quantity_caps_lines(
      shop TEXT NOT NULL,order_tag TEXT NOT NULL,id TEXT NOT NULL,
      units INTEGER NOT NULL CHECK(units>=0),
      PRIMARY KEY(shop,order_tag,id),
      FOREIGN KEY(shop,order_tag) REFERENCES quantity_caps_orders(shop,order_tag) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS quantity_caps_lines_variant ON quantity_caps_lines(shop,id);
    CREATE TABLE IF NOT EXISTS quantity_caps_pauses(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,plan TEXT NOT NULL,groupid TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN('cap','drift')),
      state TEXT NOT NULL CHECK(state IN('pending','sending','uncertain','done','blocked')),
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id,plan));
    CREATE TABLE IF NOT EXISTS quantity_caps_sweeps(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      since INTEGER NOT NULL,mark INTEGER NOT NULL,cursor TEXT,ran INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0);
  `);
  const add = (table, name, definition) => {
    if (
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((column) => column.name === name)
    )
      return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    return true;
  };
  add("quantity_caps_sweeps", "failed", "INTEGER NOT NULL DEFAULT 0");
  // A per-shop event counter. A read of Shopify that started before an
  // order's latest event must not overwrite what that event recorded.
  add("quantity_caps_orders", "seq", "INTEGER NOT NULL DEFAULT 0");
  db.exec(
    "CREATE INDEX IF NOT EXISTS quantity_caps_orders_seq ON quantity_caps_orders(shop,seq)",
  );
  // The merchant notice for an automatic pause: the frozen message fields,
  // and whether its one email has been settled.
  add("quantity_caps_pauses", "notice", "TEXT");
  if (add("quantity_caps_pauses", "notified", "INTEGER NOT NULL DEFAULT 0"))
    // Pauses from before this column existed are not announced after the fact.
    db.exec("UPDATE quantity_caps_pauses SET notified=1");
  // Per-shop facts kept on the shop's one sweep row, so no table is added:
  // the language of the merchant notice, and whether the validation Function
  // was found switched on (NULL: never asked).
  add("quantity_caps_sweeps", "language", "TEXT");
  add("quantity_caps_sweeps", "checkout", "TEXT");
  add("quantity_caps_sweeps", "checkout_block", "INTEGER NOT NULL DEFAULT 0");
  add("quantity_caps_sweeps", "checkout_checked", "INTEGER NOT NULL DEFAULT 0");
}

// Orders are keyed by a keyed digest. The readable order ID is kept sealed,
// only so the merchant can be shown which orders went past a cap.
export function orderTag(env, shop, order) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  return createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(["quantity-caps-order-v1", shop, String(order)]))
    .digest("hex");
}

const number = z.union([
  z.string().regex(digits),
  z.int().positive().transform(String),
]);
const orderPayload = z.looseObject({
  id: number,
  created_at: z.string().nullish(),
  cancelled_at: z.string().nullish(),
  line_items: z
    .array(
      z.looseObject({
        variant_id: number.nullish(),
        quantity: z.int().nonnegative().max(1000000),
      }),
    )
    .max(1000)
    .optional(),
});

function capped(d, shop) {
  return new Set(
    d
      .all("SELECT id FROM quantity_caps_rules WHERE shop=?", shop)
      .map((row) => row.id),
  );
}
function payloadUnits(lines, ids) {
  const units = new Map();
  for (const line of lines ?? [])
    if (line.variant_id && ids.has(line.variant_id))
      units.set(
        line.variant_id,
        (units.get(line.variant_id) ?? 0) + line.quantity,
      );
  return units;
}
// The next value of the shop's event counter, as an SQL expression with one
// bound value (the shop).
const nextSeq =
  "(SELECT coalesce(max(seq),0)+1 FROM quantity_caps_orders WHERE shop=?)";
// The counter as it stands. Take it before a read of Shopify starts and hand
// it to applyOrder with the answer.
export function clock(d, shop) {
  return d.one(
    "SELECT coalesce(max(seq),0) seq FROM quantity_caps_orders WHERE shop=?",
    shop,
  ).seq;
}
function insertOrder({ d, v, shop, now }, tag, order, created) {
  return d.run(
    `INSERT OR IGNORE INTO quantity_caps_orders(shop,order_tag,ref,created,dirty,updated,seq)
     SELECT shop,?,?,?,1,?,${nextSeq} FROM stores WHERE shop=?`,
    tag,
    v.seal(shop, { order }),
    created,
    now,
    shop,
    shop,
  ).changes;
}
function writeLines(d, shop, tag, units) {
  d.run(
    "DELETE FROM quantity_caps_lines WHERE shop=? AND order_tag=?",
    shop,
    tag,
  );
  for (const [id, count] of units)
    d.run(
      "INSERT INTO quantity_caps_lines(shop,order_tag,id,units) VALUES(?,?,?,?)",
      shop,
      tag,
      id,
      count,
    );
}

// orders/create. The payload is a provisional signal, counted at once so the
// limit moves before any network request. A read of the order confirms it.
// A replay, or a create that arrives after its own cancellation, changes
// nothing: only the first event for an order may insert it.
export function recordCreated(ctx, payload) {
  const parsed = orderPayload.safeParse(payload);
  // A payload whose lines cannot be read still names an order. Mark it for
  // a read, so it is counted now and not at the next sweep.
  if (!parsed.success) return recordTouched(ctx, payload?.id, true);
  const { d, shop, now, env } = ctx;
  const { id, created_at, cancelled_at, line_items } = parsed.data;
  const time = Date.parse(created_at ?? "");
  const created = Number.isFinite(time) ? time : now;
  if (created < now - horizon) return false;
  const units = payloadUnits(line_items, capped(d, shop));
  if (!units.size) return false;
  let counted = false;
  d.atomic(() => {
    const tag = orderTag(env, shop, id);
    if (!insertOrder(ctx, tag, id, created)) return;
    if (cancelled_at) for (const variant of units.keys()) units.set(variant, 0);
    writeLines(d, shop, tag, units);
    counted = true;
  });
  return counted;
}

// orders/cancelled. Releases the units at once and asks for a confirming read.
export function recordCancelled(ctx, payload) {
  const parsed = orderPayload.safeParse(payload);
  if (!parsed.success) return false;
  const { d, shop, now, env } = ctx;
  const { id, created_at, line_items } = parsed.data;
  const tag = orderTag(env, shop, id);
  let changed = false;
  d.atomic(() => {
    const row = d.one(
      "SELECT erased FROM quantity_caps_orders WHERE shop=? AND order_tag=?",
      shop,
      tag,
    );
    if (row?.erased) return;
    if (!row) {
      const units = payloadUnits(line_items, capped(d, shop));
      const time = Date.parse(created_at ?? "");
      const created = Number.isFinite(time) ? time : now;
      if (!units.size || created < now - horizon) return;
      if (!insertOrder(ctx, tag, id, created)) return;
      for (const variant of units.keys()) units.set(variant, 0);
      writeLines(d, shop, tag, units);
    } else {
      d.run(
        "UPDATE quantity_caps_lines SET units=0 WHERE shop=? AND order_tag=?",
        shop,
        tag,
      );
      d.run(
        `UPDATE quantity_caps_orders SET dirty=1,attempts=0,updated=?,seq=${nextSeq} WHERE shop=? AND order_tag=?`,
        now,
        shop,
        shop,
        tag,
      );
    }
    changed = true;
  });
  return changed;
}

// orders/edited and refunds/create carry no line detail we can trust. They
// only mark the order for a read. An edit can add a capped line to an order
// we have never seen, so that topic may create the record.
export function recordTouched(ctx, order, create = false) {
  const id = number.safeParse(order);
  if (!id.success) return false;
  const { d, shop, now, env } = ctx;
  const tag = orderTag(env, shop, id.data);
  const known = d.run(
    `UPDATE quantity_caps_orders SET dirty=1,attempts=0,updated=?,seq=${nextSeq} WHERE shop=? AND order_tag=? AND erased=0`,
    now,
    shop,
    shop,
    tag,
  ).changes;
  if (known) return true;
  if (
    !create ||
    !capped(d, shop).size ||
    d.one(
      "SELECT 1 FROM quantity_caps_orders WHERE shop=? AND order_tag=?",
      shop,
      tag,
    )
  )
    return false;
  return insertOrder(ctx, tag, id.data, now) === 1;
}

// The authoritative count for one order, from a read of Shopify. node is
// null when Shopify no longer has the order. since is the event counter
// (clock) taken before the read started: when an event for this order was
// recorded after that, the answer may predate the event, so it is dropped
// and the order stays marked for another read. Returns whether it applied.
export function applyOrder(ctx, order, node, since = Infinity) {
  const { d, shop, now, env } = ctx;
  const ids = capped(d, shop);
  const owned = new Set(
    d
      .all("SELECT plan FROM plans WHERE shop=?", shop)
      .map((row) => planGid + row.plan),
  );
  const units = new Map();
  if (node && !node.cancelledAt)
    for (const line of node.lines) {
      const variant = line.variant?.id?.startsWith(variantGid)
        ? line.variant.id.slice(variantGid.length)
        : null;
      if (
        !variant ||
        !ids.has(variant) ||
        !owned.has(line.sellingPlan?.sellingPlanId) ||
        !Number.isSafeInteger(line.currentQuantity) ||
        line.currentQuantity <= 0
      )
        continue;
      units.set(variant, (units.get(variant) ?? 0) + line.currentQuantity);
    }
  const time = Date.parse(node?.createdAt ?? "");
  const tag = orderTag(env, shop, order);
  let applied = false;
  d.atomic(() => {
    const row = d.one(
      "SELECT erased,created,seq FROM quantity_caps_orders WHERE shop=? AND order_tag=?",
      shop,
      tag,
    );
    if (row?.erased || row?.seq > since) return;
    if (!row) {
      if (!units.size || !Number.isFinite(time) || time < now - horizon) return;
      if (!insertOrder(ctx, tag, order, time)) return;
    }
    applied = true;
    writeLines(d, shop, tag, units);
    d.run(
      "UPDATE quantity_caps_orders SET created=?,dirty=0,attempts=0,updated=? WHERE shop=? AND order_tag=?",
      Number.isFinite(time) ? time : row.created,
      now,
      shop,
      tag,
    );
  });
  return applied;
}

async function readOrder(g, order) {
  const lines = [];
  let after = null;
  let head;
  for (let page = 0; page < 10; page++) {
    const { order: node } = await g(queries.order, {
      id: orderGid + order,
      after,
    });
    if (!node) return null;
    head ??= node;
    lines.push(...node.lineItems.nodes);
    if (!node.lineItems.pageInfo.hasNextPage) return { ...head, lines };
    after = node.lineItems.pageInfo.endCursor;
    if (!after) break;
  }
  throw Error("Order has too many lines");
}

// Confirm provisional counts by reading each marked order.
// With a variant, only the orders that hold units of it.
export async function confirmOrders(ctx, limit = 10, variant = null) {
  const { d, v, shop, now, g } = ctx;
  const rows = d.all(
    `SELECT o.order_tag,o.ref FROM quantity_caps_orders o
     WHERE o.shop=? AND o.dirty=1 AND o.erased=0 AND (? IS NULL OR EXISTS(
       SELECT 1 FROM quantity_caps_lines l WHERE l.shop=o.shop
         AND l.order_tag=o.order_tag AND l.id=? AND l.units>0))
     ORDER BY o.attempts,o.updated LIMIT ?`,
    shop,
    variant,
    variant,
    limit,
  );
  let failed = false;
  for (const row of rows) {
    try {
      const { order } = v.open(shop, row.ref);
      const since = clock(d, shop);
      applyOrder(ctx, order, await readOrder(g, order), since);
    } catch {
      failed = true;
      d.run(
        "UPDATE quantity_caps_orders SET attempts=attempts+1,updated=? WHERE shop=? AND order_tag=?",
        now,
        shop,
        row.order_tag,
      );
    }
  }
  return { read: rows.length, failed };
}

// Catch what webhooks missed: walk orders by update time, a few pages per
// pass, and count them from the same read. A failed attempt is recorded, so
// a persistent failure is retried on the sweep's own schedule and not on
// every worker pass.
export async function sweep(ctx, pages = 3, every = 600000) {
  const { d, shop, now, g } = ctx;
  const first = d.one(
    "SELECT min(started) started FROM quantity_caps_rules WHERE shop=?",
    shop,
  )?.started;
  if (first == null) return false;
  const state = shopRow(d, shop, now);
  if (state.failed && now - state.failed < every) return false;
  if (!state.cursor) {
    if (now - state.ran < every) return false;
    state.mark = now;
  }
  let after = state.cursor;
  try {
    for (let page = 0; page < pages; page++) {
      const since = clock(d, shop);
      const { orders } = await g(queries.sweep, {
        query: "updated_at:>='" + new Date(state.since).toISOString() + "'",
        after,
      });
      for (const node of orders.nodes) {
        const order = node.id?.startsWith(orderGid)
          ? node.id.slice(orderGid.length)
          : "";
        if (!digits.test(order)) continue;
        if (node.lineItems.pageInfo.hasNextPage) {
          // Too long for the list read, and the lines we were not shown may
          // be the capped ones. Mark it for its own read.
          if (!recordTouched(ctx, order)) {
            const time = Date.parse(node.createdAt);
            if (Number.isFinite(time) && time >= now - horizon)
              insertOrder(ctx, orderTag(ctx.env, shop, order), order, time);
          }
          continue;
        }
        applyOrder(ctx, order, { ...node, lines: node.lineItems.nodes }, since);
      }
      after = orders.pageInfo.hasNextPage ? orders.pageInfo.endCursor : null;
      if (!after) break;
      // Keep the place page by page, so a later failure repeats one page.
      d.run(
        "UPDATE quantity_caps_sweeps SET cursor=?,mark=?,failed=0 WHERE shop=?",
        after,
        state.mark,
        shop,
      );
    }
  } catch (error) {
    d.run("UPDATE quantity_caps_sweeps SET failed=? WHERE shop=?", now, shop);
    throw error;
  }
  if (!after)
    d.run(
      "UPDATE quantity_caps_sweeps SET cursor=NULL,since=?,mark=?,ran=?,failed=0 WHERE shop=?",
      // Overlap the next pass so an order updated during this one is not lost.
      state.mark - 300000,
      state.mark,
      now,
      shop,
    );
  return true;
}
// The shop's one row of sweep state, created on first use. The sweep starts
// a minute before the oldest rule.
export function shopRow(d, shop, now) {
  d.run(
    `INSERT OR IGNORE INTO quantity_caps_sweeps(shop,since,mark,cursor,ran)
     SELECT s.shop,coalesce((SELECT min(started) FROM quantity_caps_rules r WHERE r.shop=s.shop),?)-60000,?,NULL,0
     FROM stores s WHERE s.shop=?`,
    now,
    now,
    shop,
  );
  return d.one("SELECT * FROM quantity_caps_sweeps WHERE shop=?", shop);
}
export function setLanguage(d, shop, now, language) {
  if (shopRow(d, shop, now))
    d.run(
      "UPDATE quantity_caps_sweeps SET language=? WHERE shop=?",
      language,
      shop,
    );
}
export function requestSweep(d, shop) {
  d.run(
    `UPDATE quantity_caps_sweeps SET ran=0,failed=0,cursor=NULL,
       since=(SELECT min(started)-60000 FROM quantity_caps_rules r WHERE r.shop=quantity_caps_sweeps.shop)
     WHERE shop=? AND EXISTS(SELECT 1 FROM quantity_caps_rules r WHERE r.shop=quantity_caps_sweeps.shop)`,
    shop,
  );
}

// confirmed leaves out every order whose count has not been read back from
// Shopify since its last webhook.
export function sold(d, shop, rule, confirmed = false) {
  return (
    rule.folded +
    // Wholesale preorders are draft orders without a selling plan, so the
    // order count below cannot see them (features/channels).
    wholesaleUnits(d, shop, rule.id, rule.started) +
    d.one(
      `SELECT coalesce(sum(l.units),0) units FROM quantity_caps_lines l
       JOIN quantity_caps_orders o USING(shop,order_tag)
       WHERE l.shop=? AND l.id=? AND o.created>=? AND (o.dirty=0 OR NOT ?)`,
      shop,
      rule.id,
      rule.started,
      confirmed ? 1 : 0,
    ).units
  );
}
// Units still for sale, or null when the rule has no cap.
export function left(rule, units) {
  return rule.cap == null ? null : rule.cap - rule.hold_back - units;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((name) => [name, canonical(value[name])]),
    );
  return value;
}
function same(a, b) {
  if (a == null || b == null) return a == null && b == null;
  try {
    return (
      JSON.stringify(canonical(JSON.parse(a))) ===
      JSON.stringify(canonical(JSON.parse(b)))
    );
  } catch {
    return false;
  }
}
// What the checkout Function should read for this variant. With no live
// offer there is nothing to limit, so ordinary sales are never blocked.
export function guardValue(rule, item, units) {
  const remaining = left(rule, units);
  if (!item?.plan || (remaining == null && rule.per_order == null))
    return JSON.stringify({ v: 1 });
  return JSON.stringify({
    v: 1,
    plan: item.plan,
    left: remaining == null ? null : Math.max(0, remaining),
    max: rule.per_order,
  });
}

// After an automatic pause the plan is gone from Shopify, but a cart that was
// filled before the pause may still carry it. Until a new offer is published
// the Function keeps refusing that plan. Ordinary sales are not affected.
export function closedValue(plan) {
  return JSON.stringify({ v: 1, plan, left: 0, max: null });
}
function pausedPlan(d, shop, rule) {
  if (rule.cap == null && rule.per_order == null && rule.source === "backorder")
    return null;
  return (
    d.one(
      `SELECT plan FROM quantity_caps_pauses WHERE shop=? AND id=? AND state<>'blocked'
       ORDER BY created DESC,plan DESC LIMIT 1`,
      shop,
      rule.id,
    )?.plan ?? null
  );
}

function setRule(d, shop, id, fields) {
  const names = Object.keys(fields);
  d.run(
    `UPDATE quantity_caps_rules SET ${names.map((name) => name + "=?").join(",")} WHERE shop=? AND id=?`,
    ...names.map((name) => fields[name]),
    shop,
    id,
  );
}

// Intent first, one request, then proof. An unanswered request is never
// repeated: reconcileGuard reads the metafield and decides from what it finds.
async function syncGuard(ctx, rule, wanted) {
  const { d, shop, g } = ctx;
  if (rule.sync !== "idle") return;
  if (same(rule.confirmed, wanted)) {
    if (rule.wanted !== wanted) setRule(d, shop, rule.id, { wanted });
    return;
  }
  setRule(d, shop, rule.id, {
    wanted,
    sent: wanted,
    sync: "sending",
    updated: Date.now(),
  });
  let result;
  try {
    ({ metafieldsSet: result } = await g(queries.set, {
      metafields: [
        {
          ownerId: variantGid + rule.id,
          namespace,
          key,
          type: "json",
          value: wanted,
        },
      ],
    }));
  } catch {
    setRule(d, shop, rule.id, { sync: "uncertain" });
    return;
  }
  if (result?.userErrors?.length)
    // A definite refusal. Nothing was written.
    return setRule(d, shop, rule.id, { sync: "idle", drift: "guard" });
  if (same(result?.metafields?.[0]?.value, wanted))
    return setRule(d, shop, rule.id, {
      sync: "idle",
      confirmed: wanted,
      drift: rule.drift === "guard" ? null : rule.drift,
    });
  setRule(d, shop, rule.id, { sync: "uncertain" });
}
async function reconcileGuard(ctx, rule) {
  const { d, shop, g, now } = ctx;
  const { productVariant } = await g(queries.guard, {
    id: variantGid + rule.id,
  });
  // A deleted variant has no checkout to guard.
  const actual = productVariant
    ? (productVariant.metafield?.value ?? null)
    : rule.wanted;
  setRule(d, shop, rule.id, { sync: "idle", confirmed: actual, checked: now });
  return productVariant;
}

function liveItem(d, shop, id) {
  return d.one(
    `SELECT i.*,exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending
     FROM items i WHERE i.shop=? AND i.id=?`,
    shop,
    id,
  );
}
function forget(d, shop, item) {
  // The same statement expirePlans uses once Shopify confirms the group is gone.
  d.run(
    "update items set plan=null,groupid=null,eta=null,has_group=null where shop=? and id=? and groupid=?",
    shop,
    item.id,
    item.groupid,
  );
}

// Automatic pause. The offer's selling plan group is deleted, exactly as the
// merchant's own Pause does, so on a plan-only product nothing can be bought.
// first runs once per offer, when the decision to pause it is recorded.
// facts ({ cap, units }) are frozen with the decision for the merchant notice.
async function autoPause(ctx, item, reason, first, facts = {}) {
  const { d, shop, g, now } = ctx;
  if (!item?.plan || !item.groupid || item.pending) return;
  const decided = d.run(
    `INSERT OR IGNORE INTO quantity_caps_pauses(shop,id,plan,groupid,reason,state,created,updated,notice)
     VALUES(?,?,?,?,?,'pending',?,?,?)`,
    shop,
    item.id,
    item.plan,
    item.groupid,
    reason,
    now,
    now,
    JSON.stringify(facts),
  ).changes;
  if (decided) first?.();
  const row = d.one(
    "SELECT state,attempts,updated FROM quantity_caps_pauses WHERE shop=? AND id=? AND plan=?",
    shop,
    item.id,
    item.plan,
  );
  // One failed try is repeated at once, since a single lost request is the
  // common case and the offer is still selling. After that, wait between
  // tries: a burst of order webhooks during an outage then costs one try per
  // interval. The pause is retried for as long as it takes. Only a definite
  // refusal ends it.
  if (
    row.state !== "pending" ||
    (row.attempts > 1 && now - row.updated < retryPause)
  )
    return;
  const mark = (state) =>
    d.run(
      "UPDATE quantity_caps_pauses SET state=?,updated=? WHERE shop=? AND id=? AND plan=?",
      state,
      now,
      shop,
      item.id,
      item.plan,
    );
  d.run(
    "UPDATE quantity_caps_pauses SET state='sending',attempts=attempts+1,updated=? WHERE shop=? AND id=? AND plan=?",
    now,
    shop,
    item.id,
    item.plan,
  );
  try {
    await verifyExclusive(g, item);
  } catch (error) {
    // Nothing was written. A group that is no longer exactly ours is not
    // ours to delete: leave it for the merchant. Anything else is a failed
    // read, which says nothing about the group.
    return mark(
      error?.message === "Selling plan no longer matches this variant"
        ? "blocked"
        : "pending",
    );
  }
  try {
    await pause(d, shop, g, item);
  } catch (error) {
    // A refusal wrote nothing. An unanswered delete is settled by a read.
    return mark(error?.message === "Delete failed" ? "pending" : "uncertain");
  }
  mark("done");
}
async function reconcilePauses(ctx) {
  const { d, shop, g, now } = ctx;
  for (const row of d.all(
    `SELECT * FROM quantity_caps_pauses WHERE shop=? AND
       (state='uncertain' OR (state='sending' AND updated<?)) LIMIT 10`,
    shop,
    now - 60000,
  )) {
    const { sellingPlanGroup } = await g(checkGroup, { id: row.groupid });
    if (sellingPlanGroup === null) forget(d, shop, row);
    // A group that is still there proves the delete never landed, so it may
    // be sent once more.
    d.run(
      "UPDATE quantity_caps_pauses SET state=?,updated=? WHERE shop=? AND id=? AND plan=?",
      sellingPlanGroup === null ? "done" : "pending",
      now,
      shop,
      row.id,
      row.plan,
    );
  }
}

// A stock-source offer is only a hard limit while the variant denies
// overselling and its plan reserves inventory at sale. Read both.
async function verifyRule(ctx, rule, item) {
  const { d, shop, g, now } = ctx;
  const variant = await reconcileGuard(ctx, rule);
  let drift = null;
  if (rule.source === "stock" && item?.plan && variant) {
    // Shopify limits nothing on a variant whose inventory it does not track,
    // whatever its policy says.
    if (
      variant.inventoryPolicy !== "DENY" ||
      variant.inventoryItem?.tracked === false
    )
      drift = "policy";
    else {
      const { sellingPlanGroup } = await g(queries.reserve, {
        id: item.groupid,
      });
      const plan = sellingPlanGroup?.sellingPlans?.nodes?.find(
        (node) => node.id === planGid + item.plan,
      );
      if (plan && plan.inventoryPolicy?.reserve !== "ON_SALE")
        drift = "reserve";
    }
  }
  setRule(d, shop, rule.id, { drift, checked: now });
  return drift;
}

// One pass over a shop's rules: stop what must stop, then bring the checkout
// guard up to date. Callers hold the shop lock.
export async function enforce(ctx, verifyEvery = 600000) {
  const { d, shop, now } = ctx;
  await reconcilePauses(ctx);
  for (const stale of d.all(
    "SELECT * FROM quantity_caps_rules WHERE shop=? AND (sync='uncertain' OR (sync='sending' AND updated<?))",
    shop,
    now - 60000,
  ))
    await reconcileGuard(ctx, stale);
  for (const { id } of d.all(
    "SELECT id FROM quantity_caps_rules WHERE shop=? ORDER BY id",
    shop,
  )) {
    const read = () =>
      d.one(
        "SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?",
        shop,
        id,
      );
    let rule = read();
    let item = liveItem(d, shop, id);
    let units = sold(d, shop, rule);
    let remaining = left(rule, units);
    let drift = rule.drift;
    // The local catalog row is refreshed by the app's own sync. When it
    // says a stock-source variant stopped denying oversells, Shopify is
    // asked now, not at the next ten-minute check. The read is the proof.
    const suspect =
      rule.source === "stock" &&
      rule.drift !== "policy" &&
      item?.policy != null &&
      item.policy !== "DENY";
    if (
      item?.plan &&
      verifyEvery != null &&
      (now - rule.checked >= verifyEvery || suspect) &&
      (rule.source === "stock" || rule.cap != null || rule.per_order != null)
    ) {
      drift = await verifyRule(ctx, rule, item);
      rule = read();
    }
    let reached = false;
    if (item?.plan && remaining != null && remaining <= 0) {
      // Deleting the offer cannot be undone, so it never rests on a webhook
      // payload alone: a payload counts every line of the variant, with or
      // without our plan. The guard is reversible and moves first, on the
      // provisional count. Then the orders behind that count are read, and
      // the offer is paused only if the confirmed count still reaches the cap.
      if (sold(d, shop, rule, true) !== units) {
        await syncGuard(ctx, rule, guardValue(rule, item, units));
        await confirmOrders(ctx, confirmBatch, id);
        rule = read();
        units = sold(d, shop, rule);
        remaining = left(rule, units);
      }
      reached = left(rule, sold(d, shop, rule, true)) <= 0;
    }
    if (reached) {
      // Other features hear about it once per offer (registry "events"):
      // Shopify Flow starts "Preorder cap reached" from this.
      const facts = { cap: rule.cap, units: sold(d, shop, rule, true) };
      await autoPause(
        ctx,
        item,
        "cap",
        () =>
          ctx.emit?.(shop, "cap.reached", {
            variantId: String(id),
            ...facts,
          }),
        facts,
      );
    } else if (item?.plan && (drift === "policy" || drift === "reserve"))
      await autoPause(ctx, item, "drift");
    item = liveItem(d, shop, id);
    rule = read();
    const closed = item?.plan ? null : pausedPlan(d, shop, rule);
    await syncGuard(
      ctx,
      rule,
      closed ? closedValue(closed) : guardValue(rule, item, units),
    );
  }
}

// Whether the validation Function is switched on for this shop. Shopify
// lists a shop's validations to an app that holds read_validations. Without
// the scope, or when Shopify cannot be read, the state is unknown and the
// owner's declaration (QUANTITY_CAPS_CHECKOUT_RULE) stands alone. This never
// throws: a missing scope is not a worker failure.
export async function detectCheckout(ctx, every = 600000) {
  const { d, shop, g, now } = ctx;
  const last = shopRow(d, shop, now);
  if (!last || (last.checkout && now - last.checkout_checked < every)) return;
  let state = "unknown";
  let block = 0;
  try {
    const { validations } = await g(queries.validations, {});
    const ours = validations.nodes.filter(
      (node) => node?.shopifyFunction?.handle === functionHandle,
    );
    const live = ours.find((node) => node.enabled === true);
    if (live) {
      state = "active";
      block = live.blockOnFailure === true ? 1 : 0;
    } else if (!validations.pageInfo.hasNextPage) state = "inactive";
  } catch {
    // Unknown. Asked again after the interval.
  }
  d.run(
    "UPDATE quantity_caps_sweeps SET checkout=?,checkout_block=?,checkout_checked=? WHERE shop=?",
    state,
    block,
    now,
    shop,
  );
}
export function checkoutState(d, shop) {
  const row = d.one(
    "SELECT checkout,checkout_block FROM quantity_caps_sweeps WHERE shop=?",
    shop,
  );
  return { state: row?.checkout ?? "unknown", block: row?.checkout_block ?? 0 };
}

const notices = {
  en: {
    cap: (n) => ({
      subject: "Preorder offer paused: " + n.title,
      text:
        `${n.title} reached its preorder limit of ${n.cap} units (${n.units} counted), so PreStockIt paused the offer. It can no longer be bought.\n\n` +
        "Units from cancelled orders return to the count, but the offer is never published again automatically. To sell more, open PreStockIt in your Shopify admin, raise the limit or start a new count, and publish the offer again.",
    }),
    drift: (n) => ({
      subject: "Preorder offer paused: " + n.title,
      text:
        `PreStockIt paused the preorder offer for ${n.title}. It is sold from stock on hand, and the Shopify inventory settings no longer stop sales when the stock is gone.\n\n` +
        "Open PreStockIt in your Shopify admin to see which setting changed, correct it and publish the offer again.",
    }),
    blocked: (n) => ({
      subject: "Action needed: preorder limit reached for " + n.title,
      text:
        `${n.title} reached its preorder limit, but PreStockIt could not pause the offer: its purchase option in Shopify no longer belongs to this offer alone. The offer is still selling.\n\n` +
        "Pause the offer yourself, then open PreStockIt in your Shopify admin and save the limit again.",
    }),
  },
  fr: {
    cap: (n) => ({
      subject: "Offre de précommande mise en pause : " + n.title,
      text:
        `${n.title} a atteint sa limite de précommande de ${n.cap} unités (${n.units} comptées). PreStockIt a donc mis l’offre en pause. Elle ne peut plus être achetée.\n\n` +
        "Les unités des commandes annulées reviennent dans le compte, mais l’offre n’est jamais republiée automatiquement. Pour vendre davantage, ouvrez PreStockIt dans votre interface administrateur Shopify, augmentez la limite ou recommencez le comptage, puis publiez de nouveau l’offre.",
    }),
    drift: (n) => ({
      subject: "Offre de précommande mise en pause : " + n.title,
      text:
        `PreStockIt a mis en pause l’offre de précommande de ${n.title}. Elle est vendue depuis le stock disponible, et les réglages de stock Shopify n’arrêtent plus les ventes quand le stock est épuisé.\n\n` +
        "Ouvrez PreStockIt dans votre interface administrateur Shopify pour voir quel réglage a changé, corrigez-le et publiez de nouveau l’offre.",
    }),
    blocked: (n) => ({
      subject:
        "Action requise : limite de précommande atteinte pour " + n.title,
      text:
        `${n.title} a atteint sa limite de précommande, mais PreStockIt n’a pas pu mettre l’offre en pause : son option d’achat dans Shopify n’appartient plus à cette seule offre. L’offre se vend toujours.\n\n` +
        "Mettez l’offre en pause vous-même, puis ouvrez PreStockIt dans votre interface administrateur Shopify et enregistrez de nouveau la limite.",
    }),
  },
  es: {
    cap: (n) => ({
      subject: "Oferta de reserva en pausa: " + n.title,
      text:
        `${n.title} alcanzó su límite de reserva de ${n.cap} unidades (${n.units} contadas), así que PreStockIt pausó la oferta. Ya no se puede comprar.\n\n` +
        "Las unidades de los pedidos cancelados vuelven al recuento, pero la oferta nunca se publica de nuevo automáticamente. Para vender más, abre PreStockIt en tu panel de control de Shopify, sube el límite o empieza un recuento nuevo y publica la oferta otra vez.",
    }),
    drift: (n) => ({
      subject: "Oferta de reserva en pausa: " + n.title,
      text:
        `PreStockIt pausó la oferta de reserva de ${n.title}. Se vende desde las existencias disponibles, y la configuración de inventario de Shopify ya no detiene las ventas cuando se agotan.\n\n` +
        "Abre PreStockIt en tu panel de control de Shopify para ver qué ajuste cambió, corrígelo y publica la oferta otra vez.",
    }),
    blocked: (n) => ({
      subject: "Acción necesaria: límite de reserva alcanzado para " + n.title,
      text:
        `${n.title} alcanzó su límite de reserva, pero PreStockIt no pudo pausar la oferta: su opción de compra en Shopify ya no pertenece solo a esta oferta. La oferta sigue vendiéndose.\n\n` +
        "Pausa la oferta tú, luego abre PreStockIt en tu panel de control de Shopify y guarda el límite de nuevo.",
    }),
  },
};
export function noticeMail(notice) {
  return (notices[notice.language] ?? notices.en)[notice.kind](notice);
}

// One email to the store's contact address for each automatic pause, once
// the pause has taken effect or been refused for good. The key holds the
// variant and plan IDs only. The message fields are frozen on the pause row
// first, so a retry carries the identical message, and the outcome is
// recorded so no later pass sends it again. Runs in tick, never in a webhook.
export async function notify(ctx, limit = 5) {
  const { d, v, shop, g, now } = ctx;
  if (!ctx.mail?.send) return;
  const rows = d.all(
    `SELECT * FROM quantity_caps_pauses WHERE shop=? AND notified=0
       AND state IN('done','blocked') ORDER BY created LIMIT ?`,
    shop,
    limit,
  );
  if (!rows.length) return;
  const settle = (row, notice) =>
    d.run(
      "UPDATE quantity_caps_pauses SET notice=? WHERE shop=? AND id=? AND plan=?",
      notice,
      shop,
      row.id,
      row.plan,
    );
  let contact;
  for (const row of rows) {
    let notice;
    try {
      notice = row.notice ? JSON.parse(row.notice) : null;
    } catch {
      notice = null;
    }
    if (!notice?.kind) {
      if (contact === undefined)
        try {
          contact = (await g(queries.contact, {})).shop?.email ?? null;
        } catch {
          // Shopify is unreachable. Try on a later pass.
          return;
        }
      const title = String(
        d.one("SELECT title FROM items WHERE shop=? AND id=?", shop, row.id)
          ?.title ?? "",
      )
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .trim()
        .slice(0, 120);
      notice = {
        kind: row.state === "blocked" ? "blocked" : row.reason,
        title: title || "#" + row.id,
        cap: Number.isSafeInteger(notice?.cap) ? notice.cap : 0,
        units: Number.isSafeInteger(notice?.units) ? notice.units : 0,
        language:
          d.one("SELECT language FROM quantity_caps_sweeps WHERE shop=?", shop)
            ?.language ?? "en",
        // The store's contact address as it was when the message was first
        // composed, sealed, and dropped as soon as the message is settled.
        to: contact ? v.seal(shop, { to: contact }) : null,
      };
      settle(row, JSON.stringify(notice));
    }
    let outcome = "failed";
    if (notice.to)
      try {
        outcome = await ctx.mail.send(shop, {
          key: ["pause", row.id, row.plan].join("-"),
          to: v.open(shop, notice.to).to,
          ...noticeMail(notice),
        });
      } catch {
        // No usable address. Do not loop on it.
      }
    // The provider forgets its idempotency key after about a day, and the
    // sender then answers "uncertain" for good. Stop asking.
    if (
      (outcome === "retry" || outcome === "uncertain") &&
      now - row.updated < day
    )
      continue;
    d.run(
      "UPDATE quantity_caps_pauses SET notified=1,notice=? WHERE shop=? AND id=? AND plan=?",
      JSON.stringify({ ...notice, to: null }),
      shop,
      row.id,
      row.plan,
    );
  }
}

// customers/redact for one order. The record goes, the units stay counted in
// an anonymous total, and a keyed tombstone stops a replay counting it again.
export function eraseOrder(ctx, order) {
  const { d, shop, env, now } = ctx;
  if (!digits.test(String(order))) return;
  const tag = orderTag(env, shop, order);
  d.atomic(() => {
    if (
      !d.one(
        "SELECT 1 FROM quantity_caps_orders WHERE shop=? AND order_tag=? AND erased=0",
        shop,
        tag,
      )
    )
      return;
    fold(d, shop, tag);
    d.run(
      "UPDATE quantity_caps_orders SET erased=1,ref=NULL,dirty=0,updated=? WHERE shop=? AND order_tag=?",
      now,
      shop,
      tag,
    );
  });
}
function fold(d, shop, tag) {
  d.run(
    `UPDATE quantity_caps_rules SET folded=folded+coalesce((
       SELECT l.units FROM quantity_caps_lines l JOIN quantity_caps_orders o USING(shop,order_tag)
       WHERE l.shop=quantity_caps_rules.shop AND l.id=quantity_caps_rules.id
         AND l.order_tag=? AND o.created>=quantity_caps_rules.started),0)
     WHERE shop=?`,
    tag,
    shop,
  );
  d.run(
    "DELETE FROM quantity_caps_lines WHERE shop=? AND order_tag=?",
    shop,
    tag,
  );
}

// Retention. Local deletes only, bounded, safe to repeat.
export function expire(ctx) {
  const { d, shop, now } = ctx;
  let more = false;
  d.atomic(() => {
    // Records that no current rule counts, untouched for 30 days.
    const unused = d.run(
      `DELETE FROM quantity_caps_orders WHERE shop=? AND rowid IN (
         SELECT o.rowid FROM quantity_caps_orders o WHERE o.shop=? AND o.erased=0 AND o.updated<=?
           AND NOT EXISTS (SELECT 1 FROM quantity_caps_lines l JOIN quantity_caps_rules r
             ON r.shop=l.shop AND r.id=l.id
             WHERE l.shop=o.shop AND l.order_tag=o.order_tag AND o.created>=r.started)
         LIMIT 500)`,
      shop,
      shop,
      now - idle,
    ).changes;
    // Everything past the horizon, counted or not, tombstones included.
    const old = d.all(
      "SELECT order_tag FROM quantity_caps_orders WHERE shop=? AND created<=? LIMIT 500",
      shop,
      now - horizon,
    );
    for (const { order_tag } of old) {
      fold(d, shop, order_tag);
      d.run(
        "DELETE FROM quantity_caps_orders WHERE shop=? AND order_tag=?",
        shop,
        order_tag,
      );
    }
    const pauses = d.run(
      `DELETE FROM quantity_caps_pauses WHERE shop=? AND rowid IN (
         SELECT rowid FROM quantity_caps_pauses WHERE shop=? AND state IN('done','blocked') AND updated<=? LIMIT 500)`,
      shop,
      shop,
      now - 90 * day,
    ).changes;
    more = unused === 500 || old.length === 500 || pauses === 500;
  });
  return more;
}

// Orders past the cap, oldest first, so the merchant can see which buyers
// came after the last unit. Readable IDs are opened only here.
export function overOrders(ctx, rule, limit = 50) {
  const { d, v, shop } = ctx;
  if (rule.cap == null) return [];
  let running = rule.folded;
  const over = [];
  for (const row of d.all(
    `SELECT o.ref,l.units FROM quantity_caps_lines l JOIN quantity_caps_orders o USING(shop,order_tag)
     WHERE l.shop=? AND l.id=? AND o.created>=? AND l.units>0 ORDER BY o.created,o.order_tag`,
    shop,
    rule.id,
    rule.started,
  )) {
    running += row.units;
    if (running > rule.cap && row.ref && over.length < limit)
      over.push({
        order: v.open(shop, row.ref).order,
        units: row.units,
        over: Math.min(row.units, running - rule.cap),
      });
  }
  return over;
}
