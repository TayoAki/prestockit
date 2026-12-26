// Fulfillment control for preorder lines: hold, release, split, reschedule
// and mark as fulfilled, on Shopify fulfillment orders, one order at a time
// inside a recorded job.
//
// Safety model (features/README.md rule 3, shop.js pending_plans):
//   1. A fulfillment_writes row is stored before each mutation.
//   2. The mutation is sent exactly once.
//   3. The result counts only after a fresh read of the order shows it.
//   4. A write without that proof is never sent again. It is settled later
//      by reading, from the next run or from the worker tick.
// Deciding what to do is a pure function of a fresh read, so repeating a
// whole job after any failure finds the finished parts already done.
//
// What is never done, whatever the job:
//   - a release without hold IDs (Shopify would release every hold), or of
//     a hold this feature did not place;
//   - a split of a fulfillment order that carries a hold;
//   - an open outside "release" and the documented first step of "hold" on
//     a scheduled fulfillment order that Shopify does not let us hold;
//   - a fulfillment without named line items (Shopify would fulfill every
//     item of the fulfillment order), or of one that is scheduled or on hold.
import { createHash, randomBytes } from "node:crypto";

const day = 86400000;
export const retention = 30 * day;
// A lost response may still be applied a moment later. Wait this long before
// a negative read counts as proof that the write never happened.
export const settleWindow = 5 * 60000;
const giveUp = day;

// The order's own line items are read as well: a fulfillment order assigned
// to a fulfillment service is not returned without the third-party scope,
// so a preorder line that is in no visible fulfillment order is the only
// sign that someone else ships it.
//
// Shapes checked against the Admin GraphQL 2026-10 reference:
//   Order.fulfillmentOrders, FulfillmentOrder { status fulfillAt updatedAt
//   requestStatus supportedActions{action} fulfillmentHolds{id handle
//   heldByRequestingApp} assignedLocation{location{fulfillmentService{type}}}
//   lineItems{nodes{id remainingQuantity lineItem{id}}} } and the root
//   fulfillmentOrder(id:) query. Page sizes keep one query under the
//   1000-point single-query limit; larger orders are read page by page.
const orderLine = `id currentQuantity unfulfilledQuantity variant{id} sellingPlan{sellingPlanId}`;
const groupLine = `id remainingQuantity lineItem{id variant{id} sellingPlan{sellingPlanId}}`;
const page = `pageInfo{hasNextPage endCursor}`;
const groupFields = (
  location,
) => `id status fulfillAt updatedAt requestStatus supportedActions{action}
  fulfillmentHolds{id handle heldByRequestingApp}${
    location ? " assignedLocation{location{fulfillmentService{type}}}" : ""
  }
  lineItems(first:20){${page} nodes{${groupLine}}}`;
const stateFields = (
  location,
) => `id name cancelledAt updatedAt displayFinancialStatus
 lineItems(first:50){${page} nodes{${orderLine}}}
 fulfillmentOrders(first:8){${page} nodes{${groupFields(location)}}}`;
const groupsPage = (name, location) =>
  `query ${name}($id:ID!,$after:String!){order(id:$id){id updatedAt fulfillmentOrders(first:8,after:$after){${page} nodes{${groupFields(location)}}}}}`;
// userErrors: every payload here has its own typed error with a code,
// except fulfillmentOrderOpen, whose userErrors are plain UserError
// (field and message only). Asking it for a code would fail the request.
const typed = `userErrors{field message code}`;
export const queries = {
  state: `query FulfillmentState($id:ID!){order(id:$id){${stateFields(true)}}}`,
  // Used only when the staff token may not read locations. Third-party
  // detection then relies on the request status and supported actions.
  stateWithoutLocation: `query FulfillmentStateBasic($id:ID!){order(id:$id){${stateFields(false)}}}`,
  groups: groupsPage("FulfillmentStatePage", true),
  groupsWithoutLocation: groupsPage("FulfillmentStatePageBasic", false),
  groupLines: `query FulfillmentStateLines($id:ID!,$after:String!){fulfillmentOrder(id:$id){id status updatedAt lineItems(first:50,after:$after){${page} nodes{${groupLine}}}}}`,
  orderLines: `query FulfillmentStateOrderLines($id:ID!,$after:String!){order(id:$id){id updatedAt lineItems(first:50,after:$after){${page} nodes{${orderLine}}}}}`,
  open: `mutation FulfillmentOpen($id:ID!){fulfillmentOrderOpen(id:$id){fulfillmentOrder{id status} userErrors{field message}}}`,
  hold: `mutation FulfillmentHold($id:ID!,$hold:FulfillmentOrderHoldInput!){fulfillmentOrderHold(id:$id,fulfillmentHold:$hold){fulfillmentHold{id handle} fulfillmentOrder{id status} remainingFulfillmentOrder{id} ${typed}}}`,
  // holdIds is nullable in Shopify, and leaving it out releases EVERY hold.
  // It is required here so that can never be sent by accident.
  releaseHold: `mutation FulfillmentReleaseHold($id:ID!,$holds:[ID!]!){fulfillmentOrderReleaseHold(id:$id,holdIds:$holds){fulfillmentOrder{id status} ${typed}}}`,
  split: `mutation FulfillmentSplit($splits:[FulfillmentOrderSplitInput!]!){fulfillmentOrderSplit(fulfillmentOrderSplits:$splits){fulfillmentOrderSplits{fulfillmentOrder{id} remainingFulfillmentOrder{id} replacementFulfillmentOrder{id}} ${typed}}}`,
  reschedule: `mutation FulfillmentReschedule($id:ID!,$at:DateTime!){fulfillmentOrderReschedule(id:$id,fulfillAt:$at){fulfillmentOrder{id fulfillAt} ${typed}}}`,
  // fulfillmentCreate(fulfillment: FulfillmentInput!): plain UserError, like
  // fulfillmentOrderOpen. FulfillmentInput { lineItemsByFulfillmentOrder!
  // [{ fulfillmentOrderId!, fulfillmentOrderLineItems [{ id!, quantity! }] }],
  // notifyCustomer (default false), trackingInfo { company number url } }.
  // Leaving fulfillmentOrderLineItems out fulfills the whole fulfillment
  // order, so the lines are always named (see unsafe below).
  fulfill: `mutation FulfillmentCreate($fulfillment:FulfillmentInput!){fulfillmentCreate(fulfillment:$fulfillment){fulfillment{id status} userErrors{field message}}}`,
};
const payloadField = {
  open: "fulfillmentOrderOpen",
  hold: "fulfillmentOrderHold",
  releaseHold: "fulfillmentOrderReleaseHold",
  split: "fulfillmentOrderSplit",
  reschedule: "fulfillmentOrderReschedule",
  fulfill: "fulfillmentCreate",
};
// Every hold this feature places carries this handle prefix. Only such
// holds are ever released here.
export const holdPrefix = "prestockit-";
// Reading stops at these sizes and the order is refused as too large.
export const limits = { groupPages: 6, groupLinePages: 5, orderLinePages: 5 };

const finished = new Set(["CLOSED", "CANCELLED", "INCOMPLETE"]);
const serviceActions = new Set([
  "REQUEST_FULFILLMENT",
  "REQUEST_CANCELLATION",
  "EXTERNAL",
]);

const jobsTable = (name) => `
    CREATE TABLE IF NOT EXISTS ${name}(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN('hold','release','split','reschedule','fulfill')),
      fulfill_at INTEGER,variant TEXT,release TEXT,digest TEXT NOT NULL,
      total INTEGER NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      notify INTEGER NOT NULL DEFAULT 0,tracking TEXT,
      PRIMARY KEY(shop,id));`;
const writesTable = (name) => `
    CREATE TABLE IF NOT EXISTS ${name}(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,job TEXT NOT NULL,seq INTEGER NOT NULL,
      order_tag TEXT NOT NULL,op TEXT NOT NULL CHECK(op IN
        ('open','hold','releaseHold','split','reschedule','fulfill')),
      payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN
        ('sending','confirmed','rejected','uncertain','absent','unknown')),
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id),
      FOREIGN KEY(shop,job,seq) REFERENCES fulfillment_targets(shop,job,seq) ON DELETE CASCADE);`;
const indexes = `
    CREATE INDEX IF NOT EXISTS fulfillment_jobs_age ON fulfillment_jobs(shop,updated);
    CREATE INDEX IF NOT EXISTS fulfillment_targets_order ON fulfillment_targets(shop,order_tag);
    CREATE INDEX IF NOT EXISTS fulfillment_writes_open ON fulfillment_writes(shop,state);
    CREATE INDEX IF NOT EXISTS fulfillment_writes_order ON fulfillment_writes(shop,order_tag);`;

// SQLite cannot alter a CHECK. A table created before "mark as fulfilled"
// existed is copied once into the current definition, keeping every row.
// fulfillment_jobs is referred to by fulfillment_targets, and dropping it
// with foreign keys on would cascade into the rows that refer to it, so
// they are switched off for the copy (possible because migrations run
// outside a transaction) and checked before the copy is committed.
function widen(db, table, definition, word) {
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
    .get(table);
  if (sql.includes(word)) return;
  const list = db
    .prepare("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .map(({ name }) => name)
    .join(",");
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`DROP TABLE IF EXISTS ${table}_copy;
        ${definition(table + "_copy")}
        INSERT INTO ${table}_copy(${list}) SELECT ${list} FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE ${table}_copy RENAME TO ${table};`);
      if (db.prepare("PRAGMA foreign_key_check").all().length)
        throw Error("Fulfillment migration left a broken reference");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

export function migrate(db) {
  db.exec(`
    ${jobsTable("fulfillment_jobs")}
    CREATE TABLE IF NOT EXISTS fulfillment_targets(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      job TEXT NOT NULL,seq INTEGER NOT NULL,
      order_tag TEXT NOT NULL,payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN
        ('planned','done','already','refused','failed','uncertain','review')),
      reason TEXT,applied INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,job,seq),
      FOREIGN KEY(shop,job) REFERENCES fulfillment_jobs(shop,id) ON DELETE CASCADE);
    ${writesTable("fulfillment_writes")}
  `);
  const columns = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('fulfillment_jobs')")
      .all()
      .map(({ name }) => name),
  );
  for (const [name, type] of [
    // Mark as fulfilled: whether Shopify notifies the buyer, and the sealed
    // tracking details of a one-order job.
    ["notify", "INTEGER NOT NULL DEFAULT 0"],
    ["tracking", "TEXT"],
  ])
    if (!columns.has(name))
      db.exec(`ALTER TABLE fulfillment_jobs ADD COLUMN ${name} ${type}`);
  widen(db, "fulfillment_jobs", jobsTable, "'fulfill'");
  widen(db, "fulfillment_writes", writesTable, "'fulfill'");
  db.exec(indexes);
}

// A keyed tag lets erasure and the one-write-at-a-time guard find an order
// without storing its ID in the clear.
export const orderTag = (ctx, id) => ctx.token.sign(["order", ctx.shop, id]);
const orderGid = (id) => "gid://shopify/Order/" + id;
const tail = (gid) => String(gid ?? "").replace(/^.*\//, "");

function ownedPlans(ctx) {
  return new Set(
    ctx.d
      .all("SELECT plan FROM plans WHERE shop=?", ctx.shop)
      .map((row) => "gid://shopify/SellingPlan/" + row.plan),
  );
}

const changed = () =>
  Object.assign(Error("Order changed while it was read"), {
    name: "FulfillmentReadChanged",
  });

// One complete picture of an order, read page by page where it is large.
// The pages are separate requests, so a change between two of them could
// hide or repeat a line. Every page therefore repeats a timestamp (the
// order's, or the fulfillment order's with its status) and the read is
// thrown away when one moved or an ID shows up twice.
async function readPages(ctx, id, location) {
  const gid = orderGid(id);
  const { order } = await ctx.g(
    queries[location ? "state" : "stateWithoutLocation"],
    { id: gid },
  );
  if (!order) return null;
  const same = (next) => {
    if (!next || next.updatedAt !== order.updatedAt) throw changed();
    return next;
  };
  const groups = order.fulfillmentOrders;
  for (let n = 1; groups?.pageInfo?.hasNextPage && n < limits.groupPages; n++) {
    const next = same(
      (
        await ctx.g(queries[location ? "groups" : "groupsWithoutLocation"], {
          id: gid,
          after: groups.pageInfo.endCursor,
        })
      ).order,
    ).fulfillmentOrders;
    groups.nodes.push(...next.nodes);
    groups.pageInfo = next.pageInfo;
  }
  const lines = order.lineItems;
  for (
    let n = 0;
    lines?.pageInfo?.hasNextPage && n < limits.orderLinePages;
    n++
  ) {
    const next = same(
      (
        await ctx.g(queries.orderLines, {
          id: gid,
          after: lines.pageInfo.endCursor,
        })
      ).order,
    ).lineItems;
    lines.nodes.push(...next.nodes);
    lines.pageInfo = next.pageInfo;
  }
  for (const node of groups?.nodes ?? []) {
    const own = node.lineItems;
    for (
      let n = 0;
      own?.pageInfo?.hasNextPage && n < limits.groupLinePages;
      n++
    ) {
      const { fulfillmentOrder: next } = await ctx.g(queries.groupLines, {
        id: node.id,
        after: own.pageInfo.endCursor,
      });
      if (
        !next ||
        next.updatedAt !== node.updatedAt ||
        next.status !== node.status
      )
        throw changed();
      own.nodes.push(...next.lineItems.nodes);
      own.pageInfo = next.lineItems.pageInfo;
    }
  }
  const seen = new Set();
  for (const node of groups?.nodes ?? [])
    for (const key of [
      node.id,
      ...(node.lineItems?.nodes ?? []).map((l) => l.id),
    ]) {
      if (seen.has(key)) throw changed();
      seen.add(key);
    }
  return order;
}

// Part of the order could not be read within the limits above.
export const incomplete = (order) =>
  Boolean(
    order.lineItems?.pageInfo?.hasNextPage ||
    order.fulfillmentOrders?.pageInfo?.hasNextPage ||
    (order.fulfillmentOrders?.nodes ?? []).some(
      (node) => node.lineItems?.pageInfo?.hasNextPage,
    ),
  );

// Read one order's fulfillment orders. Returns { order } (order may be null)
// or { denied: true } when the token may not read fulfillment orders.
// Other failures throw: the caller leaves the target untouched for a retry.
export async function readOrder(ctx, id, memo = {}) {
  for (const location of memo.basic ? [false] : [true, false]) {
    for (let attempt = 0; ; attempt++) {
      try {
        return { order: await readPages(ctx, id, location) };
      } catch (error) {
        // Changed between two pages: read it all once more, then give up
        // for now. Nothing is decided from a picture that may be mixed.
        if (error?.name === "FulfillmentReadChanged" && attempt < 1) continue;
        if (error?.name !== "ShopifyScopeDenied") throw error;
        if (location) memo.basic = true;
        break;
      }
    }
  }
  return { denied: true };
}

// Normalize a fulfillment order from the read for one job's selection.
function view(node, owned, job) {
  const lines = (node.lineItems?.nodes ?? []).filter(
    (line) => line.remainingQuantity > 0,
  );
  const chosen = (line) =>
    owned.has(line.lineItem?.sellingPlan?.sellingPlanId) &&
    (!job.variant || tail(line.lineItem?.variant?.id) === job.variant);
  const actions = new Set(
    (node.supportedActions ?? []).map((entry) => entry.action),
  );
  const service = node.assignedLocation?.location?.fulfillmentService;
  return {
    id: node.id,
    status: node.status,
    at: Number.isFinite(Date.parse(node.fulfillAt))
      ? Date.parse(node.fulfillAt)
      : null,
    actions,
    holds: node.fulfillmentHolds ?? [],
    selected: lines.filter(chosen),
    others: lines.filter((line) => !chosen(line)),
    // Merchant-managed only. A fulfillment service location, a submitted
    // fulfillment request, or a service-only action all mean someone else
    // ships this, and changing it here could contradict their system.
    thirdParty:
      (service != null && service.type !== "MANUAL") ||
      (node.requestStatus != null && node.requestStatus !== "UNSUBMITTED") ||
      [...actions].some((action) => serviceActions.has(action)),
  };
}

// Shopify can merge an unrelated OPEN shipment into a SCHEDULED one when
// we mark the latter open. Even splitting the lines again can change the
// other shipment's date. Check the entire order BEFORE filtering by variant,
// ownership or date, and repeat after every write. An app's grant may hide
// a fulfillment order, so account for every outstanding order-line unit too.
function canOpenSeparately(order) {
  const complete = (page) =>
    Array.isArray(page?.nodes) && page.pageInfo?.hasNextPage === false;
  if (!complete(order.lineItems) || !complete(order.fulfillmentOrders))
    return false;
  const units = new Map();
  for (const line of order.lineItems.nodes) {
    if (
      !line?.id ||
      units.has(line.id) ||
      !Number.isSafeInteger(line.currentQuantity) ||
      !Number.isSafeInteger(line.unfulfilledQuantity) ||
      line.unfulfilledQuantity < 0 ||
      line.unfulfilledQuantity > line.currentQuantity
    )
      return false;
    units.set(line.id, line.unfulfilledQuantity);
  }
  for (const group of order.fulfillmentOrders.nodes) {
    if (!group?.id || !complete(group.lineItems)) return false;
    if (finished.has(group.status)) continue;
    if (
      !["SCHEDULED", "ON_HOLD"].includes(group.status) ||
      !Array.isArray(group.fulfillmentHolds) ||
      (group.status === "ON_HOLD") !== Boolean(group.fulfillmentHolds.length) ||
      (group.status === "SCHEDULED" &&
        !Number.isFinite(Date.parse(group.fulfillAt)))
    )
      return false;
    for (const line of group.lineItems.nodes) {
      const id = line?.lineItem?.id;
      const qty = line?.remainingQuantity;
      if (
        !Number.isSafeInteger(qty) ||
        qty < 0 ||
        !units.has(id) ||
        units.get(id) < qty
      )
        return false;
      units.set(id, units.get(id) - qty);
    }
  }
  return [...units.values()].every((count) => count === 0);
}

export function relevant(order, owned, job) {
  const canOpen = canOpenSeparately(order);
  return (order.fulfillmentOrders?.nodes ?? [])
    .filter((node) => !finished.has(node.status))
    .map((node) => ({ ...view(node, owned, job), canOpen }))
    .filter(
      (fo) =>
        fo.selected.length > 0 &&
        (!job.release ||
          (fo.at !== null &&
            new Date(fo.at).toISOString().slice(0, 10) === job.release) ||
          // Already moved by this job (or an earlier attempt of it): keep it
          // in view so a repeat reports it as done, not as missing.
          (job.kind === "reschedule" && fo.at === job.fulfill_at)),
    );
}

// Preorder lines of the selection that still have units to ship but appear
// in no fulfillment order this token can read.
export function hidden(order, owned, job) {
  const seen = new Set();
  for (const node of order.fulfillmentOrders?.nodes ?? [])
    for (const line of node.lineItems?.nodes ?? []) seen.add(line.lineItem?.id);
  return (order.lineItems?.nodes ?? []).some(
    (line) =>
      line.unfulfilledQuantity > 0 &&
      (line.currentQuantity ?? 1) > 0 &&
      owned.has(line.sellingPlan?.sellingPlanId) &&
      (!job.variant || tail(line.variant?.id) === job.variant) &&
      !seen.has(line.id),
  );
}

const lineInput = (fo) =>
  fo.selected.map((line) => ({
    id: line.id,
    quantity: line.remainingQuantity,
  }));
const orderLines = (fo) => fo.selected.map((line) => line.lineItem.id);

// Open, release and reschedule act on a whole fulfillment order. When it
// also carries lines outside the selection (another preorder variant with
// the same ship date, or items that are not preorders), the selected lines
// are first moved to their own fulfillment order. The next step then acts
// on that one, decided again from a fresh read.
function apart(fo, base) {
  // A fulfillment order that carries a hold is never split here. Shopify's
  // reference does not say which part keeps the holds, and a part that lost
  // one would be ready to ship although nobody released it.
  if (fo.status === "ON_HOLD" || fo.holds.length)
    return { refuse: "held_together" };
  if (!fo.actions.has("SPLIT")) return { refuse: "mixed_fulfillment_order" };
  return {
    op: "split",
    variables: {
      splits: [
        {
          fulfillmentOrderId: fo.id,
          fulfillmentOrderLineItems: lineInput(fo),
        },
      ],
    },
    record: base,
  };
}

// What one fulfillment order needs for this kind of job, from a fresh read:
//   { already: true }            nothing to do
//   { refuse: reason }           not allowed, with a fixed reason code
//   { op, variables, record }    one mutation and what to remember about it
// The same intent always gets the same handle. Shopify refuses a second hold
// with a handle this app already uses on the fulfillment order, so even a
// repeated request could not stack a duplicate hold.
const holdHandle = (job, lines) =>
  holdPrefix +
  createHash("sha256")
    .update(JSON.stringify([job.id ?? "", [...lines].sort()]))
    .digest("hex")
    .slice(0, 24);

// Holds placed by this feature: by this app, with this feature's handle.
export const ownHolds = (holds) =>
  (holds ?? []).filter(
    (hold) =>
      hold.heldByRequestingApp === true &&
      typeof hold.handle === "string" &&
      hold.handle.startsWith(holdPrefix),
  );

export function decide(job, fo, now = Date.now()) {
  if (fo.thirdParty) return { refuse: "third_party" };
  const mine = ownHolds(fo.holds);
  const base = { fo: fo.id, lines: orderLines(fo) };
  if (job.kind === "release") {
    if (fo.status === "ON_HOLD") {
      if (!mine.length) return { refuse: "held_by_other" };
      if (!fo.actions.has("RELEASE_HOLD")) return { refuse: "not_supported" };
      // Releasing a hold frees every line of the fulfillment order, so
      // lines outside the selection would ship with it.
      if (fo.others.length) return { refuse: "held_together" };
      // Only this app's holds. Releasing every hold could ship an order
      // that another app or the merchant stopped for a different reason.
      const holds = mine.map((hold) => hold.id);
      return {
        op: "releaseHold",
        variables: { id: fo.id, holds },
        record: { ...base, holds },
      };
    }
    if (fo.status !== "SCHEDULED") return { already: true };
    if (!fo.canOpen) return { refuse: "open_merge_risk" };
    if (!fo.actions.has("MARK_AS_OPEN")) return { refuse: "not_supported" };
    if (fo.others.length) return apart(fo, base);
    return {
      op: "open",
      variables: { id: fo.id },
      record: { ...base, was: fo.at },
    };
  }
  if (job.kind === "hold") {
    if (mine.length) return { already: true };
    if (!fo.actions.has("HOLD")) {
      if (fo.status !== "SCHEDULED") return { refuse: "not_supported" };
      // A scheduled fulfillment order opens by itself on its date, so it is
      // not held until release. Where Shopify offers no hold on it, take it
      // off its schedule first. The hold is the next recorded step, decided
      // from the read that confirms this one.
      if (!fo.actions.has("MARK_AS_OPEN")) return { refuse: "scheduled" };
      if (!fo.canOpen) return { refuse: "open_merge_risk" };
      if (fo.others.length) return apart(fo, base);
      return {
        op: "open",
        variables: { id: fo.id },
        record: { ...base, was: fo.at },
      };
    }
    // Shopify cannot hold part of a fulfillment order that is already held.
    if (fo.others.length && fo.status === "ON_HOLD")
      return { refuse: "held_by_other" };
    const handle = holdHandle(job, base.lines);
    return {
      op: "hold",
      variables: {
        id: fo.id,
        hold: {
          reason: "INVENTORY_OUT_OF_STOCK",
          reasonNotes: "Preorder held until release (PreStockIt)",
          notifyMerchant: false,
          handle,
          // Naming the preorder lines splits the fulfillment order: the
          // other items move to their own one and can ship now.
          ...(fo.others.length
            ? { fulfillmentOrderLineItems: lineInput(fo) }
            : {}),
        },
      },
      record: { ...base, handle },
    };
  }
  if (job.kind === "split") {
    if (!fo.others.length) return { already: true };
    if (fo.status === "ON_HOLD" || fo.holds.length)
      return { refuse: "held_together" };
    if (!fo.actions.has("SPLIT")) return { refuse: "not_supported" };
    return apart(fo, base);
  }
  if (job.kind === "fulfill") {
    // Only what is ready to fulfill. Nothing is released or opened for it:
    // a hold or a schedule is lifted by "release", deliberately.
    if (fo.status === "ON_HOLD") return { refuse: "on_hold" };
    if (fo.status === "SCHEDULED") return { refuse: "still_scheduled" };
    if (!fo.actions.has("CREATE_FULFILLMENT"))
      return { refuse: "not_supported" };
    const shipping = job.shipping;
    return {
      op: "fulfill",
      variables: {
        fulfillment: {
          // Always named, so other items of the fulfillment order stay.
          lineItemsByFulfillmentOrder: [
            {
              fulfillmentOrderId: fo.id,
              fulfillmentOrderLineItems: lineInput(fo),
            },
          ],
          notifyCustomer: Boolean(job.notify),
          ...(shipping?.number
            ? {
                trackingInfo: {
                  number: shipping.number,
                  ...(shipping.company ? { company: shipping.company } : {}),
                  ...(shipping.url ? { url: shipping.url } : {}),
                },
              }
            : {}),
        },
      },
      record: base,
    };
  }
  if (fo.status !== "SCHEDULED") return { refuse: "not_scheduled" };
  if (fo.at === job.fulfill_at) return { already: true };
  // Shopify only accepts a future time. A job continued after its date has
  // passed is refused here, before anything is separated for it.
  if (!(job.fulfill_at > now)) return { refuse: "date_passed" };
  if (fo.others.length) return apart(fo, base);
  return {
    op: "reschedule",
    variables: { id: fo.id, at: new Date(job.fulfill_at).toISOString() },
    record: { ...base, time: job.fulfill_at },
  };
}

// Does a fresh read prove the recorded write happened?
// true: yes. false: no. null: this read cannot tell.
// Order line IDs are used where possible because fulfillment order IDs
// change when Shopify splits or merges fulfillment orders.
export function verify(op, record, order) {
  if (!order) return null;
  const nodes = order.fulfillmentOrders?.nodes ?? [];
  if (incomplete(order)) return null;
  const wanted = new Set(record.lines);
  const remaining = (node) =>
    (node.lineItems?.nodes ?? []).filter((line) => line.remainingQuantity > 0);
  const has = (node) =>
    remaining(node).some((line) => wanted.has(line.lineItem?.id));
  const same = nodes.find((node) => node.id === record.fo);
  // The handle is the same for every attempt of one intent, so it only
  // counts on a fulfillment order that still carries the recorded lines.
  if (op === "hold")
    return nodes.some(
      (node) =>
        !finished.has(node.status) &&
        has(node) &&
        (node.fulfillmentHolds ?? []).some(
          (hold) =>
            hold.handle === record.handle && hold.heldByRequestingApp !== false,
        ),
    );
  if (op === "reschedule")
    return nodes.some(
      (node) => Date.parse(node.fulfillAt) === record.time && has(node),
    );
  if (op === "split")
    return !nodes.some(
      (node) =>
        !finished.has(node.status) &&
        has(node) &&
        remaining(node).some((line) => !wanted.has(line.lineItem?.id)),
    );
  if (op === "fulfill") {
    // Fulfilling keeps the fulfillment order's ID. A cancelled order also
    // has nothing left to ship, so it proves nothing either way.
    if (!same || order.cancelledAt) return null;
    if (same.status === "CANCELLED") return false;
    return !has(same);
  }
  if (op === "releaseHold") {
    if (!Array.isArray(same?.fulfillmentHolds)) return null;
    return !same.fulfillmentHolds.some((hold) =>
      record.holds.includes(hold.id),
    );
  }
  // An Open can race another change. A missing group, a closed old ID
  // or a newly merged unrelated line is not proof that the selection
  // opened on its own. Stop before a follow-up hold can split it again.
  const containing = nodes.filter(
    (node) => !finished.has(node.status) && has(node),
  );
  if (!containing.length) return null;
  if (containing.some((node) => node.status === "SCHEDULED")) return false;
  const found = new Set();
  for (const node of containing) {
    if (node.status !== "OPEN") return null;
    for (const line of remaining(node)) {
      const id = line.lineItem?.id;
      if (!wanted.has(id)) return null;
      found.add(id);
    }
  }
  return found.size === wanted.size ? true : null;
}

// Only these failures prove that Shopify did not run the mutation.
function definite(error) {
  const name = error?.name ?? "";
  if (name === "ShopifyScopeDenied") return "scope";
  if (name === "ShopifyThrottled" || name === "ShopifyHttp429")
    return "throttled";
  if (/^ShopifyHttp4\d\d$/.test(name)) return "shopify_refused";
  return null;
}

function setWrite(ctx, id, state) {
  ctx.d.run(
    "UPDATE fulfillment_writes SET state=?,updated=? WHERE shop=? AND id=?",
    state,
    Date.now(),
    ctx.shop,
    id,
  );
}
function setTarget(ctx, target, state, reason = null, applied = 0) {
  ctx.d.run(
    `UPDATE fulfillment_targets SET state=?,reason=?,applied=applied+?,updated=?
     WHERE shop=? AND job=? AND seq=?`,
    state,
    reason,
    applied,
    Date.now(),
    ctx.shop,
    target.job,
    target.seq,
  );
  ctx.d.run(
    "UPDATE fulfillment_jobs SET updated=? WHERE shop=? AND id=?",
    Date.now(),
    ctx.shop,
    target.job,
  );
}

// Record intent, send once, then confirm by reading.
// Returns { state: "confirmed", order } | { state: "rejected", reason }
//       | { state: "uncertain" }.
// What a typed user error says about the fulfillment order. Shopify changed
// nothing in each of these cases.
const moved = new Set([
  "FULFILLMENT_ORDER_NOT_FOUND",
  "FULFILLMENT_ORDER_NOT_SPLITTABLE",
  "INVALID_LINE_ITEM_QUANTITY",
]);
const refusal = (errors) =>
  errors.some((error) => moved.has(error?.code))
    ? "changed_meanwhile"
    : errors.some(
          (error) => error?.code === "FULFILLMENT_ORDER_HOLD_LIMIT_REACHED",
        )
      ? "hold_limit"
      : "shopify_refused";

// A plan that must never leave this process, whatever produced it.
export function unsafe(plan) {
  if (plan.op === "releaseHold") {
    // Without hold IDs Shopify releases every hold, also those of other
    // apps and of the merchant.
    const { holds } = plan.variables;
    return !Array.isArray(holds) || !holds.length || holds.some((h) => !h);
  }
  if (plan.op === "split")
    return plan.variables.splits.some(
      (split) =>
        !split.fulfillmentOrderLineItems.length ||
        split.fulfillmentOrderLineItems.some((line) => !(line.quantity > 0)),
    );
  if (plan.op === "hold") return !plan.variables.hold.handle;
  if (plan.op === "fulfill") {
    // Without named line items Shopify fulfills the whole fulfillment order.
    const groups = plan.variables.fulfillment?.lineItemsByFulfillmentOrder;
    return (
      !Array.isArray(groups) ||
      !groups.length ||
      groups.some(
        (group) =>
          !group.fulfillmentOrderId ||
          !Array.isArray(group.fulfillmentOrderLineItems) ||
          !group.fulfillmentOrderLineItems.length ||
          group.fulfillmentOrderLineItems.some(
            (line) => !line.id || !(line.quantity > 0),
          ),
      )
    );
  }
  return false;
}

async function write(ctx, target, id, plan, memo) {
  if (unsafe(plan)) return { state: "rejected", reason: "not_supported" };
  const writeId = randomBytes(12).toString("hex");
  ctx.d.run(
    `INSERT INTO fulfillment_writes(shop,id,job,seq,order_tag,op,payload,state,created,updated)
     VALUES(?,?,?,?,?,?,?,'sending',?,?)`,
    ctx.shop,
    writeId,
    target.job,
    target.seq,
    target.order_tag,
    plan.op,
    ctx.v.seal(ctx.shop, plan.record),
    Date.now(),
    Date.now(),
  );
  try {
    const data = await ctx.g(queries[plan.op], plan.variables);
    const result = data?.[payloadField[plan.op]];
    if (!result) throw Error("Missing mutation payload");
    if (result.userErrors?.length) {
      // This exact hold is already there: an earlier attempt of the same
      // intent was applied. The read below proves it.
      const duplicate =
        plan.op === "hold" &&
        result.userErrors.every(
          (error) => error?.code === "DUPLICATE_FULFILLMENT_HOLD_HANDLE",
        );
      if (!duplicate) {
        setWrite(ctx, writeId, "rejected");
        return { state: "rejected", reason: refusal(result.userErrors) };
      }
    }
  } catch (error) {
    const reason = definite(error);
    if (reason) {
      setWrite(ctx, writeId, "rejected");
      return { state: "rejected", reason };
    }
    setWrite(ctx, writeId, "uncertain");
    return { state: "uncertain" };
  }
  let read;
  try {
    read = await readOrder(ctx, id, memo);
  } catch {
    read = {};
  }
  if (read.order && verify(plan.op, plan.record, read.order) === true) {
    setWrite(ctx, writeId, "confirmed");
    return { state: "confirmed", order: read.order };
  }
  setWrite(ctx, writeId, "uncertain");
  return { state: "uncertain" };
}

const open = (ctx, target) => ctx.v.open(ctx.shop, target.payload);
const jobOf = (ctx, id) =>
  ctx.d.one(
    "SELECT * FROM fulfillment_jobs WHERE shop=? AND id=?",
    ctx.shop,
    id,
  );

// Settle writes that have no proof yet, by reading only. Never sends.
// Returns true when every such write of the order is settled.
export async function reconcile(ctx, tag, memo = {}) {
  const pending = ctx.d.all(
    `SELECT w.*,t.payload target_payload FROM fulfillment_writes w
     JOIN fulfillment_targets t USING(shop,job,seq)
     WHERE w.shop=? AND w.order_tag=? AND w.state IN('sending','uncertain')
     ORDER BY w.created`,
    ctx.shop,
    tag,
  );
  if (!pending.length) return true;
  const { id } = ctx.v.open(ctx.shop, pending[0].target_payload);
  let read = null;
  try {
    read = await readOrder(ctx, id, memo);
  } catch {
    read = null;
  }
  let settled = true;
  for (const row of pending) {
    const age = Date.now() - row.created;
    const target = { job: row.job, seq: row.seq };
    const proof =
      read && !read.denied
        ? verify(row.op, ctx.v.open(ctx.shop, row.payload), read.order)
        : null;
    if (proof === true) {
      setWrite(ctx, row.id, "confirmed");
      // The rest of the order is decided again from a fresh read.
      setTarget(ctx, target, "planned", null, 1);
    } else if (proof === false && age >= settleWindow) {
      setWrite(ctx, row.id, "absent");
      setTarget(ctx, target, "failed", "not_applied");
    } else if (proof === null && age >= giveUp) {
      setWrite(ctx, row.id, "unknown");
      setTarget(ctx, target, "review", "check_in_shopify");
    } else {
      settled = false;
      // Checked now: the worker looks at the longest-unchecked ones first.
      ctx.d.run(
        "UPDATE fulfillment_writes SET updated=? WHERE shop=? AND id=?",
        Date.now(),
        ctx.shop,
        row.id,
      );
    }
  }
  return settled;
}

// Removing our hold can return the item to SCHEDULED. A confirmed removal
// is a change, but it is not proof that those lines are ready to ship. Bind
// this warning to this job's actual released lines, including after recovery.
function releaseStillScheduled(ctx, target, job, order) {
  if (job.kind !== "release") return false;
  const scheduled = new Set();
  for (const fo of order.fulfillmentOrders?.nodes ?? [])
    if (fo.status === "SCHEDULED")
      for (const line of fo.lineItems?.nodes ?? [])
        if (line.remainingQuantity > 0) scheduled.add(line.lineItem?.id);
  if (!scheduled.size) return false;
  return ctx.d
    .all(
      `SELECT payload FROM fulfillment_writes WHERE shop=? AND job=? AND seq=?
     AND op='releaseHold' AND state='confirmed'`,
      ctx.shop,
      target.job,
      target.seq,
    )
    .some((row) =>
      ctx.v.open(ctx.shop, row.payload).lines.some((id) => scheduled.has(id)),
    );
}

// After a confirmed write found by the worker, finish the target when a
// read shows nothing else is needed, so a closed browser tab does not leave
// a completed job looking unfinished. Reads only.
export async function closeIfComplete(ctx, target, memo = {}) {
  const job = jobOf(ctx, target.job);
  if (!job) return;
  const read = await readOrder(ctx, open(ctx, target).id, memo);
  if (!read.order || read.order.cancelledAt) return;
  if (incomplete(read.order)) return;
  const groups = relevant(read.order, ownedPlans(ctx), job);
  const choices = groups.map((fo) => decide(job, fo));
  if (
    choices.every(
      (choice) => choice.already || choice.refuse === "open_merge_risk",
    ) &&
    releaseStillScheduled(ctx, target, job, read.order)
  )
    setTarget(ctx, target, "done", "hold_removed_scheduled");
  else if (groups.length && choices.every((choice) => choice.already))
    setTarget(ctx, target, "done");
}

export class Stall extends Error {}

// Work through one order. Every decision comes from a fresh read.
export async function processTarget(ctx, stored, target, memo = {}) {
  // The tracking details of a "mark as fulfilled" job are sealed at rest.
  const job = stored.tracking
    ? { ...stored, shipping: ctx.v.open(ctx.shop, stored.tracking) }
    : stored;
  const { id } = open(ctx, target);
  if (!(await reconcile(ctx, target.order_tag, memo))) {
    const own = ctx.d.one(
      `SELECT 1 FROM fulfillment_writes WHERE shop=? AND job=? AND seq=?
       AND state IN('sending','uncertain')`,
      ctx.shop,
      target.job,
      target.seq,
    );
    return own
      ? setTarget(ctx, target, "uncertain", "awaiting_confirmation")
      : setTarget(ctx, target, "refused", "unconfirmed_write");
  }
  // reconcile may have settled this target as failed or for review.
  const current = ctx.d.one(
    "SELECT state,applied FROM fulfillment_targets WHERE shop=? AND job=? AND seq=?",
    ctx.shop,
    target.job,
    target.seq,
  );
  if (!["planned", "uncertain"].includes(current.state)) return;
  let read;
  try {
    read = await readOrder(ctx, id, memo);
  } catch (error) {
    throw new Stall(
      definite(error) === "throttled" ? "throttled" : "shopify_unavailable",
    );
  }
  if (read.denied) return setTarget(ctx, target, "refused", "scope");
  let order = read.order;
  if (!order) return setTarget(ctx, target, "refused", "order_not_found");
  ctx.d.run(
    "UPDATE fulfillment_targets SET payload=? WHERE shop=? AND job=? AND seq=?",
    ctx.v.seal(ctx.shop, { id, label: String(order.name ?? "").slice(0, 40) }),
    ctx.shop,
    target.job,
    target.seq,
  );
  if (order.cancelledAt)
    return setTarget(ctx, target, "refused", "order_cancelled");
  // The batch worksheet keeps unpaid orders out of batches. Releasing marks
  // items ready to ship, so it has the same rule wherever the order was
  // picked from.
  // Marking as fulfilled ships them, so the rule is the same.
  if (
    (job.kind === "release" || job.kind === "fulfill") &&
    order.displayFinancialStatus !== "PAID"
  )
    return setTarget(ctx, target, "refused", "payment_pending");
  const tooLarge = incomplete;
  if (tooLarge(order)) return setTarget(ctx, target, "refused", "too_large");
  const owned = ownedPlans(ctx);
  const first = relevant(order, owned, job);
  if (!first.length) {
    if (current.applied && releaseStillScheduled(ctx, target, job, order))
      return setTarget(ctx, target, "done", "hold_removed_scheduled");
    if (current.applied) return setTarget(ctx, target, "done");
    return setTarget(
      ctx,
      target,
      "refused",
      hidden(order, owned, job) ? "not_visible" : "nothing_to_do",
    );
  }
  let applied = 0;
  let refused = null;
  // A hold job that opened a scheduled fulfillment order and has not held
  // it yet. If the job stops here, the result must say so.
  let opened = false;
  // The same, found again after an interruption between the two steps.
  const openedBefore = () =>
    Boolean(
      ctx.d.one(
        `SELECT 1 FROM fulfillment_writes WHERE shop=? AND job=? AND seq=?
         AND op='open' AND state='confirmed'`,
        ctx.shop,
        target.job,
        target.seq,
      ),
    );
  const skip = new Set();
  // One fulfillment order needs at most three steps (separate, release its
  // hold or open it, then open or hold it). Every step is decided from the
  // read that confirmed the one before, because a split changes IDs.
  const most = 3 * first.length + 3;
  for (let step = 0; ; step++) {
    let plan = null;
    for (const fo of relevant(order, owned, job)) {
      if (skip.has(fo.id)) continue;
      const choice = decide(job, fo);
      if (choice.already) continue;
      if (choice.refuse) {
        refused ??= choice.refuse;
        skip.add(fo.id);
        continue;
      }
      plan = choice;
      break;
    }
    if (!plan) break;
    if (step >= most) {
      refused ??= "too_large";
      break;
    }
    const result = await write(ctx, target, id, plan, memo);
    if (result.state === "uncertain")
      return setTarget(
        ctx,
        target,
        "uncertain",
        "awaiting_confirmation",
        applied,
      );
    if (result.state === "rejected") {
      // A throttle proves nothing was changed, so the same step is safe
      // to plan again later.
      if (result.reason === "throttled") {
        setTarget(ctx, target, "planned", null, applied);
        throw new Stall("throttled");
      }
      return setTarget(
        ctx,
        target,
        "failed",
        opened || (plan.op === "hold" && openedBefore())
          ? "opened_not_held"
          : result.reason,
        applied,
      );
    }
    applied++;
    if (job.kind === "hold") opened = plan.op === "open";
    order = result.order;
    if (tooLarge(order)) {
      refused ??= "too_large";
      break;
    }
  }
  if (opened) refused = "opened_not_held";
  if (releaseStillScheduled(ctx, target, job, order))
    refused = "hold_removed_scheduled";
  const total =
    applied +
    ctx.d.one(
      "SELECT applied FROM fulfillment_targets WHERE shop=? AND job=? AND seq=?",
      ctx.shop,
      target.job,
      target.seq,
    ).applied;
  // Something changed and something else could not: report the change and
  // keep the reason, so the merchant sees both.
  if (refused)
    return setTarget(ctx, target, total ? "done" : "refused", refused, applied);
  return setTarget(ctx, target, total ? "done" : "already", null, applied);
}

const adminUrl = (shop, id) =>
  "https://admin.shopify.com/store/" + shop.split(".")[0] + "/orders/" + id;

export function counts(ctx, job) {
  const result = {
    planned: 0,
    done: 0,
    already: 0,
    refused: 0,
    failed: 0,
    uncertain: 0,
    review: 0,
  };
  for (const row of ctx.d.all(
    "SELECT state,count(*) n FROM fulfillment_targets WHERE shop=? AND job=? GROUP BY state",
    ctx.shop,
    job,
  ))
    result[row.state] = row.n;
  return result;
}

export function progress(ctx, job, detail = true) {
  const tally = counts(ctx, job.id);
  const summary = {
    job: job.id,
    kind: job.kind,
    date: job.fulfill_at
      ? new Date(job.fulfill_at).toISOString().slice(0, 10)
      : null,
    total: job.total,
    created: job.created,
    counts: tally,
    // An uncertain target is still waiting for proof from a read.
    finished: tally.planned === 0 && tally.uncertain === 0,
  };
  if (!detail) return summary;
  return {
    ...summary,
    results: ctx.d
      .all(
        "SELECT seq,payload,state,reason,applied FROM fulfillment_targets WHERE shop=? AND job=? ORDER BY seq",
        ctx.shop,
        job.id,
      )
      .map((row) => {
        const { id, label } = ctx.v.open(ctx.shop, row.payload);
        return {
          order: id,
          label: label ?? null,
          adminUrl: adminUrl(ctx.shop, id),
          state: row.state,
          reason: row.reason,
          applied: row.applied,
        };
      }),
  };
}

// Advance a job within a short budget. The per-shop lock is held while an
// action runs, so the browser calls again until the job is finished.
export async function run(ctx, job, { budget = 6000, limit = 5 } = {}) {
  const started = Date.now();
  const memo = {};
  let stalled;
  let handled = 0;
  const seen = new Set();
  try {
    while (handled < limit && Date.now() - started < budget) {
      const target = ctx.d
        .all(
          `SELECT * FROM fulfillment_targets WHERE shop=? AND job=?
           AND state IN('planned','uncertain') ORDER BY seq`,
          ctx.shop,
          job.id,
        )
        .find((row) => !seen.has(row.seq));
      if (!target) break;
      seen.add(target.seq);
      handled++;
      await processTarget(ctx, job, target, memo);
    }
  } catch (error) {
    if (!(error instanceof Stall)) throw error;
    stalled = error.message;
  }
  return { ...progress(ctx, job), ...(stalled ? { stalled } : {}) };
}

// One order's fulfillment orders and what each action would do, for the
// order list. Reads only.
export async function inspect(ctx, id) {
  const read = await readOrder(ctx, id);
  if (read.denied) return { ok: false, reason: "scope" };
  const order = read.order;
  if (!order) return { ok: false, reason: "order_not_found" };
  const owned = ownedPlans(ctx);
  const units = (lines) =>
    lines.reduce((sum, line) => sum + line.remainingQuantity, 0);
  const sample = Date.now() + 365 * day;
  return {
    ok: true,
    order: id,
    label: String(order.name ?? "").slice(0, 40),
    adminUrl: adminUrl(ctx.shop, id),
    cancelled: Boolean(order.cancelledAt),
    complete: !incomplete(order),
    paid: order.displayFinancialStatus === "PAID",
    // Preorder items no visible fulfillment order carries: most likely a
    // fulfillment service ships them.
    hidden: hidden(order, owned, {}),
    groups: relevant(order, owned, {}).map((fo) => ({
      status: fo.status,
      fulfillAt: fo.at,
      preorderUnits: units(fo.selected),
      otherUnits: units(fo.others),
      heldByApp: ownHolds(fo.holds).length > 0,
      thirdParty: fo.thirdParty,
      can: Object.fromEntries(
        ["hold", "release", "split", "reschedule", "fulfill"].map((kind) => {
          const plan = decide({ kind, fulfill_at: sample }, fo);
          if (!plan.op) return [kind, plan.already ? "already" : plan.refuse];
          return [
            kind,
            (kind === "release" || kind === "fulfill") &&
            order.displayFinancialStatus !== "PAID"
              ? "payment_pending"
              : "ok",
          ];
        }),
      ),
    })),
  };
}
