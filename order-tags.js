import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CampaignError } from "./campaigns.js";
import { delayOrderTag } from "./mail.js";

const tag = "PreStockIt:PaidPreorder";
const retention = 30 * 86400000;
const lifetime = 5 * 60000;
const base = "gid://shopify/Order/";
const id = z.string().regex(/^[1-9]\d{0,23}$/);
const instant = z.iso.datetime({ offset: true });
const action = z.literal("orderTags"),
  revision = z.int().min(0),
  proof = z.string().regex(/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
const command = z.discriminatedUnion("mode", [
  z.strictObject({ action, mode: z.literal("status") }),
  z.strictObject({ action, mode: z.literal("preview"), revision, order: id }),
  z.strictObject({
    action,
    mode: z.literal("enable"),
    revision,
    order: id,
    proof,
  }),
  z.strictObject({ action, mode: z.literal("disable"), revision, proof }),
]);

// https://shopify.dev/docs/api/usage/access-scopes
// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order
// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/LineItemSellingPlan
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/tagsAdd
// Never send the order's existing tags back to Shopify. tagsAdd merges one tag.
export const orderTagQueries = Object.freeze({
  access: `query OrderTagAccess {
    shop { myshopifyDomain }
    currentAppInstallation { id createdAt accessScopes { handle } }
  }`,
  order: `query OrderTagTarget($id:ID!,$after:String) {
    order(id:$id) {
      id createdAt updatedAt test cancelledAt displayFinancialStatus tags
      lineItems(first:100,after:$after) {
        nodes { id currentQuantity sellingPlan { sellingPlanId } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`,
  add: `mutation OrderTagApply($id:ID!,$tags:[String!]!) {
    tagsAdd(id:$id,tags:$tags) {
      node { id ... on Order { tags } }
      userErrors { field message }
    }
  }`,
});

export function migrateOrderTags(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS order_tag_rules(
    shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
    generation TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    active_from INTEGER,agreement TEXT,installation TEXT,
    CHECK(enabled=0 OR (active_from IS NOT NULL AND agreement IS NOT NULL AND installation IS NOT NULL)));
  CREATE TABLE IF NOT EXISTS order_tag_runs(
    shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
    order_tag TEXT NOT NULL,created INTEGER NOT NULL,revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','applied','present','review','rejected')),
    PRIMARY KEY(shop,order_tag));
  CREATE INDEX IF NOT EXISTS order_tag_age ON order_tag_runs(shop,created);
  CREATE TABLE IF NOT EXISTS order_tag_erasures(
    shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
    order_tag TEXT NOT NULL,until_ms INTEGER NOT NULL,PRIMARY KEY(shop,order_tag));
  CREATE INDEX IF NOT EXISTS order_tag_expiry ON order_tag_erasures(shop,until_ms);
 `);
}

function orderGid(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== "string") return null;
  const key = value.startsWith(base) ? value.slice(base.length) : value;
  return id.safeParse(key).success ? base + key : null;
}
const validKey = (env) =>
  typeof env?.DATA_KEY === "string" && env.DATA_KEY.length >= 32;
const enabled = (env) => env?.ORDER_TAGS === "1" && validKey(env);
const allowedAgreement = (value) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 512;
function digest(env, shop, ...parts) {
  return createHmac("sha256", env.DATA_KEY)
    .update(
      JSON.stringify([
        "order-tags-v1",
        shop,
        tag,
        env.NODE_ENV === "production",
        ...parts,
      ]),
    )
    .digest("hex");
}
function rule(d, shop) {
  return d.one(
    `SELECT i.generation,i.installed,coalesce(r.revision,0) revision,
  coalesce(r.enabled,0) enabled,r.active_from,r.agreement,r.installation
  FROM installations i LEFT JOIN order_tag_rules r ON i.shop=r.shop AND i.generation=r.generation
  WHERE i.shop=?`,
    shop,
  );
}
function settings(row) {
  return {
    enabled: Boolean(row?.enabled),
    revision: row?.revision ?? 0,
    activeFrom: row?.active_from ?? null,
    tag,
  };
}
export function tagSettings(d, shop, env) {
  return settings(enabled(env) ? rule(d, shop) : null);
}
export function cleanOrderTags(d, shop, now = Date.now()) {
  const expired = d.run(
    `DELETE FROM order_tag_runs WHERE rowid IN
   (SELECT rowid FROM order_tag_runs WHERE shop=? AND created<=? LIMIT 500)`,
    shop,
    now - retention,
  );
  const erased = d.run(
    `DELETE FROM order_tag_erasures WHERE rowid IN
   (SELECT rowid FROM order_tag_erasures WHERE shop=? AND until_ms<=? LIMIT 500)`,
    shop,
    now,
  );
  return expired.changes === 500 || erased.changes === 500;
}
export function tagErased(d, shop, env, orderId) {
  const gid = orderGid(orderId);
  if (!gid || !validKey(env)) return true;
  const marker = delayOrderTag(env.DATA_KEY, shop, gid),
    now = Date.now();
  if (
    d.one(
      "SELECT 1 FROM order_tag_erasures WHERE shop=? AND order_tag=? AND until_ms>?",
      shop,
      marker,
      now,
    )
  )
    return true;
  // Delay jobs can also have a short-lived unresolved erasure. They are
  // trimmed independently and cannot protect this queue through a replay.
  return Boolean(
    d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='delay_erasures'",
    ) &&
    d.one(
      "SELECT 1 FROM delay_erasures WHERE shop=? AND order_tag=? AND until_ms>?",
      shop,
      marker,
      now,
    ),
  );
}
// Called inside the caller's privacy transaction, including when the feature is off.
export function eraseOrderTags(d, shop, env, orderId) {
  const gid = orderGid(orderId);
  if (!gid || !validKey(env)) return;
  const marker = delayOrderTag(env.DATA_KEY, shop, gid);
  d.run(
    "DELETE FROM order_tag_runs WHERE shop=? AND order_tag=?",
    shop,
    marker,
  );
  if (tagSettings(d, shop, env).enabled)
    d.run(
      `INSERT INTO order_tag_erasures(shop,order_tag,until_ms) VALUES(?,?,?)
   ON CONFLICT(shop,order_tag) DO NOTHING`,
      shop,
      marker,
      Date.now() + retention,
    );
}

async function access(shop, g, env) {
  const { shop: store, currentAppInstallation: a } = await g(
    orderTagQueries.access,
    {},
  );
  if (
    store?.myshopifyDomain !== shop ||
    typeof a?.id !== "string" ||
    !/^gid:\/\/shopify\/AppInstallation\/[1-9]\d*$/.test(a?.id) ||
    !instant.safeParse(a.createdAt).success ||
    Date.parse(a.createdAt) > Date.now() ||
    !Array.isArray(a.accessScopes) ||
    !a.accessScopes.some((s) => s?.handle === "write_orders")
  )
    return null;
  return {
    created: Date.parse(a.createdAt),
    installation: digest(env, shop, "install", a.id, a.createdAt),
  };
}

const hasTag = (tags) =>
  Array.isArray(tags) &&
  tags.every((x) => typeof x === "string") &&
  tags.some((x) => x.toLowerCase() === tag.toLowerCase());
const isOwned = (d, shop, plans) =>
  plans.some((plan) =>
    d.one("SELECT 1 FROM plans WHERE shop=? AND plan=?", shop, plan),
  );
async function target(d, shop, g, env, gid, start, expiresAt = Infinity) {
  const lines = new Set(),
    cursors = new Set(),
    plans = new Set();
  let after = null,
    snapshot = null;
  const incomplete = { reason: "incomplete" };
  for (let page = 0; page < 10; page++) {
    if (
      Date.now() >= expiresAt ||
      !enabled(env) ||
      tagErased(d, shop, env, gid)
    )
      return { reason: "unavailable" };
    const { order: o } = await g(orderTagQueries.order, { id: gid, after });
    if (!o) return { reason: "unavailable" };
    if (
      o.id !== gid ||
      typeof o.test !== "boolean" ||
      !instant.safeParse(o.createdAt).success ||
      !instant.safeParse(o.updatedAt).success ||
      !Array.isArray(o.tags) ||
      !o.tags.every((x) => typeof x === "string")
    )
      return incomplete;
    if (o.test !== (env.NODE_ENV !== "production"))
      return { reason: o.test ? "test_order" : "live_order" };
    const created = Date.parse(o.createdAt);
    if (created < start || created > Date.now())
      return { reason: "outside_installation" };
    if (o.cancelledAt !== null) return { reason: "cancelled" };
    if (o.displayFinancialStatus !== "PAID") return { reason: "not_paid" };
    const connection = o.lineItems,
      info = connection?.pageInfo;
    if (
      !Array.isArray(connection?.nodes) ||
      connection.nodes.length > 100 ||
      typeof info?.hasNextPage !== "boolean"
    )
      return incomplete;
    const present = hasTag(o.tags);
    if (!snapshot) snapshot = { created, updated: o.updatedAt, present };
    if (
      created !== snapshot.created ||
      snapshot.updated !== o.updatedAt ||
      snapshot.present !== present ||
      Date.parse(o.updatedAt) < created
    )
      return incomplete;
    for (const l of connection.nodes) {
      if (
        typeof l?.id !== "string" ||
        !/^gid:\/\/shopify\/LineItem\/[1-9]\d*$/.test(l?.id) ||
        lines.has(l.id) ||
        !Number.isSafeInteger(l.currentQuantity) ||
        l.currentQuantity < 0
      )
        return incomplete;
      lines.add(l.id);
      if (!l.currentQuantity || l.sellingPlan === null) continue;
      if (typeof l.sellingPlan?.sellingPlanId !== "string") return incomplete;
      const id = /^gid:\/\/shopify\/SellingPlan\/([1-9]\d*)$/.exec(
        l.sellingPlan?.sellingPlanId,
      )?.[1];
      if (!id) return incomplete;
      plans.add(id);
    }
    if (!info.hasNextPage) {
      const ids = [...plans].sort();
      if (!isOwned(d, shop, ids)) return { reason: "not_preorder" };
      return {
        ...snapshot,
        plans: ids,
        reason: present ? "already_tagged" : "eligible",
      };
    }
    after = info.endCursor;
    if (typeof after !== "string" || !after || cursors.has(after))
      return incomplete;
    cursors.add(after);
  }
  return incomplete;
}

function stale() {
  throw new CampaignError("dry_run_stale", 409);
}
function intent(
  env,
  shop,
  actor,
  row,
  agreement,
  mode,
  gid,
  evidence,
  expires = Date.now() + lifetime,
) {
  const stamp = digest(
    env,
    shop,
    "intent",
    mode,
    row.generation,
    row.revision,
    actor,
    agreement ?? null,
    gid,
    evidence,
    expires,
  );
  return expires + "." + evidence + "." + stamp;
}
function verify(env, shop, actor, row, agreement, mode, gid, value) {
  const [deadline, evidence] = value.split("."),
    expires = Number(deadline);
  const expected = intent(
    env,
    shop,
    actor,
    row,
    agreement,
    mode,
    gid,
    evidence,
    expires,
  );
  if (
    expires <= Date.now() ||
    expires > Date.now() + lifetime ||
    value.length !== expected.length ||
    !timingSafeEqual(Buffer.from(value), Buffer.from(expected))
  )
    stale();
  return evidence;
}
function status(d, shop, env, actor, row, agreement, scope) {
  const runs = { applied: 0, present: 0, review: 0, rejected: 0 };
  for (const { state, n } of d.all(
    "SELECT state,count(*) n FROM order_tag_runs WHERE shop=? AND created>? GROUP BY state",
    shop,
    Date.now() - retention,
  ))
    runs[state === "pending" ? "review" : state] += n;
  const agreementCurrent =
    allowedAgreement(agreement) &&
    (!row.enabled || row.agreement === agreement);
  return {
    ...settings(row),
    writeAccess:
      !!scope && (!row.enabled || scope.installation === row.installation),
    agreementCurrent,
    runs,
    ...(row.enabled
      ? {
          disableProof: intent(
            env,
            shop,
            actor,
            row,
            agreement,
            "disable",
            null,
            digest(env, shop, "disable"),
          ),
        }
      : {}),
  };
}

// The server authenticates the owner and verifies that the current agreement
// is accepted. No owner action mutates Shopify, including preview and enable.
export async function orderTags(d, shop, g, actor, env, body, agreement) {
  if (!enabled(env)) throw new CampaignError("order_tags_disabled", 404);
  const req = command.parse(body);
  if (typeof actor !== "string" || !actor.trim() || actor.length > 100)
    throw new CampaignError("staff_access", 403);
  let row = rule(d, shop);
  if (!row?.generation) stale();
  if (req.mode === "status") {
    const scope = await access(shop, g, env).catch(() => null);
    const fresh = rule(d, shop);
    if (fresh?.generation !== row.generation || !enabled(env)) stale();
    return status(d, shop, env, actor, fresh, agreement, scope);
  }
  if (row.revision !== req.revision) stale();
  if (req.mode === "disable") {
    if (!row.enabled) stale();
    verify(env, shop, actor, row, agreement, "disable", null, req.proof);
    const change = d.run(
      `UPDATE order_tag_rules SET enabled=0,revision=revision+1,active_from=NULL,agreement=NULL,installation=NULL
    WHERE shop=? AND generation=? AND revision=? AND enabled=1`,
      shop,
      row.generation,
      row.revision,
    );
    if (!change.changes) stale();
    return orderTags(
      d,
      shop,
      g,
      actor,
      env,
      { action: "orderTags", mode: "status" },
      agreement,
    );
  }
  if (row.enabled) stale();
  if (!allowedAgreement(agreement))
    throw new CampaignError("agreement_required", 403);
  const gid = base + req.order;
  const expected =
    req.mode === "enable"
      ? verify(env, shop, actor, row, agreement, "enable", gid, req.proof)
      : null;
  const scope = await access(shop, g, env).catch(() => null);
  if (!scope) throw new CampaignError("write_orders_required", 403);
  const start = Math.max(row.installed ?? 0, scope.created);
  const result = await target(d, shop, g, env, gid, start).catch(() => {
    throw new CampaignError("order_unavailable", 502);
  });
  if (req.mode === "enable") {
    const current = await access(shop, g, env).catch(() => null);
    if (!current) throw new CampaignError("write_orders_required", 403);
    if (current.installation !== scope.installation) stale();
  }
  const fresh = rule(d, shop);
  if (
    !enabled(env) ||
    fresh?.generation !== row.generation ||
    fresh.revision !== row.revision ||
    fresh.installed !== row.installed ||
    tagErased(d, shop, env, gid)
  )
    stale();
  const evidence = digest(env, shop, "preview", scope, start, result);
  if (req.mode === "preview") {
    const matched = result.reason === "eligible" ? 1 : 0;
    return {
      ...status(d, shop, env, actor, row, agreement, scope),
      matched,
      reason: result.reason,
      ...(matched
        ? {
            proof: intent(
              env,
              shop,
              actor,
              row,
              agreement,
              "enable",
              gid,
              evidence,
            ),
          }
        : {}),
    };
  }
  if (result.reason !== "eligible" || evidence !== expected) stale();
  verify(env, shop, actor, row, agreement, "enable", gid, req.proof);
  const change = d.run(
    `INSERT INTO order_tag_rules(shop,generation,revision,enabled,active_from,agreement,installation)
   VALUES(?,?,?,1,?,?,?) ON CONFLICT(shop) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,enabled=1,
   active_from=excluded.active_from,agreement=excluded.agreement,installation=excluded.installation
   WHERE order_tag_rules.generation<>excluded.generation OR (order_tag_rules.revision=? AND order_tag_rules.enabled=0)`,
    shop,
    row.generation,
    row.revision + 1,
    Math.max(Date.now(), result.created + 1),
    agreement,
    scope.installation,
    row.revision,
  );
  if (!change.changes) stale();
  row = rule(d, shop);
  return { ...status(d, shop, env, actor, row, agreement, scope), matched: 1 };
}

// Only signed paid event processing calls this function. A duplicate or a
// merchant removing a tag never authorizes a second write. An abandoned
// pending claim stays quarantined for the entire replay window.
export async function tagPaidOrder(
  d,
  shop,
  g,
  env,
  orderId,
  agreement,
  expectedRuleRevision,
  expiresAt = Infinity,
) {
  const gid = orderGid(orderId);
  if (
    !gid ||
    (expiresAt !== Infinity && !Number.isSafeInteger(expiresAt)) ||
    Date.now() >= expiresAt
  )
    return { state: "ignored" };
  if (!enabled(env) || !allowedAgreement(agreement))
    return { state: "disabled" };
  const row = rule(d, shop);
  const allowed = (now) =>
    enabled(env) &&
    now?.enabled === 1 &&
    now.generation === row.generation &&
    now.revision === row.revision &&
    (expectedRuleRevision === undefined ||
      expectedRuleRevision === now.revision) &&
    now.agreement === agreement &&
    now.installation === row.installation &&
    now.active_from === row.active_from &&
    Number.isSafeInteger(now.active_from) &&
    now.active_from > 0;
  if (!allowed(row)) return { state: "disabled" };
  const marker = delayOrderTag(env.DATA_KEY, shop, gid);
  function prior() {
    if (tagErased(d, shop, env, gid)) return "ignored";
    const run = d.one(
      "SELECT state FROM order_tag_runs WHERE shop=? AND order_tag=?",
      shop,
      marker,
    );
    if (!run) return null;
    if (run.state === "pending" || run.state === "review") return "review";
    return run.state === "rejected" ? "rejected" : "ignored";
  }
  const previous = prior();
  if (previous) return { state: previous };
  let result, scope;
  try {
    scope = await access(shop, g, env);
    if (
      !scope ||
      scope.installation !== row.installation ||
      !allowed(rule(d, shop))
    )
      return { state: "disabled" };
    result = await target(
      d,
      shop,
      g,
      env,
      gid,
      Math.max(
        scope.created,
        row.installed ?? 0,
        row.active_from,
        Date.now() - retention + 1,
      ),
      expiresAt,
    );
    if (Date.now() >= expiresAt || tagErased(d, shop, env, gid))
      return { state: "ignored" };
    if (result.reason === "incomplete" || result.reason === "unavailable")
      return { state: "retry" };
    if (!result.plans) return { state: "ignored" };
    scope = await access(shop, g, env);
  } catch {
    return { state: Date.now() >= expiresAt ? "ignored" : "retry" };
  }
  let state;
  d.atomic(() => {
    const fresh = rule(d, shop);
    if (!allowed(fresh) || scope?.installation !== fresh.installation) {
      state = "disabled";
      return;
    }
    state = prior();
    if (state) return;
    const now = Date.now();
    if (
      result.created <= now - retention ||
      result.created < (fresh.installed ?? 0) ||
      !isOwned(d, shop, result.plans) ||
      // Scope verification, order pagination and the write lock can all
      // outlast the original inbox deadline.
      Date.now() >= expiresAt
    ) {
      state = "ignored";
      return;
    }
    state = result.present ? "present" : "pending";
    d.run(
      "INSERT INTO order_tag_runs(shop,order_tag,created,revision,state) VALUES(?,?,?,?,?)",
      shop,
      marker,
      now,
      row.revision,
      state,
    );
  });
  if (state !== "pending") return { state };
  // The GraphQL client retries reads only. Never infer a failed write from a
  // timeout, incomplete response, mismatched node or unconfirmed tag.
  state = "review";
  try {
    const { tagsAdd: r } = await g(orderTagQueries.add, {
      id: gid,
      tags: [tag],
    });
    if (Array.isArray(r?.userErrors)) {
      if (r.userErrors.length && r.node === null) state = "rejected";
      else if (
        !r.userErrors.length &&
        r.node?.id === gid &&
        hasTag(r.node.tags)
      )
        state = "applied";
    }
  } catch {
    /* Preserve review state without logging private provider details. */
  }
  const changed = d.run(
    `UPDATE order_tag_runs SET state=? WHERE shop=? AND order_tag=? AND revision=? AND state='pending'
    AND EXISTS (SELECT 1 FROM installations i WHERE i.shop=order_tag_runs.shop AND i.generation=?)`,
    state,
    shop,
    marker,
    row.revision,
    row.generation,
  );
  return { state: changed.changes ? state : "review" };
}
