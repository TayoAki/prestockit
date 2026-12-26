// Buyer cancellation engine. Every decision is made from a fresh Shopify read.
// Intent is recorded before each Shopify write, the outcome is confirmed by
// reading the order, and an unconfirmed write is never sent a second time.
// The one exception is refundCreate, which carries Shopify's idempotency key:
// repeating it with the same key and the same input cannot refund twice.
//
// The merchant's cancel action (features/fulfillment/money.js) runs this same
// engine with source "merchant". Its line refund is refund.js.
//
// API shapes (Admin GraphQL 2026-10):
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderCancel
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderEditBegin
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderEditSetQuantity
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderEditCommit
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/refundCreate
import { randomUUID } from "node:crypto";
import { collecting } from "../deposits/collect.js";
import { wholesaleLines } from "../channels/units.js";

const money = "{presentmentMoney{amount currencyCode}}";
export const queries = Object.freeze({
  order: `query CancellationOrder($id:ID!,$after:String){
    shop{name}
    order(id:$id){
      id name test createdAt cancelledAt taxesIncluded presentmentCurrencyCode
      netPaymentSet${money} currentTotalPriceSet${money}
      transactions(first:50){id kind status gateway amountSet${money} parentTransaction{id}}
      lineItems(first:100,after:$after){
        nodes{
          id name quantity currentQuantity unfulfilledQuantity
          sellingPlan{sellingPlanId name}
          discountedUnitPriceAfterAllDiscountsSet${money}
          taxLines{priceSet${money}}
        }
        pageInfo{hasNextPage endCursor}
      }
    }
  }`,
  owner: `query CancellationOwner($id:ID!){order(id:$id){id customer{id}}}`,
  cancel: `mutation CancellationCancel($orderId:ID!,$staffNote:String){
    orderCancel(orderId:$orderId,reason:CUSTOMER,restock:true,notifyCustomer:true,refundMethod:{originalPaymentMethodsRefund:true},staffNote:$staffNote){
      job{id done} orderCancelUserErrors{code field}
    }
  }`,
  // The same request for a cancellation started by the merchant (source
  // "merchant", features/fulfillment), who chooses the reason.
  // OrderCancelReason: CUSTOMER, DECLINED, FRAUD, INVENTORY, OTHER, STAFF.
  cancelStaff: `mutation CancellationCancelStaff($orderId:ID!,$reason:OrderCancelReason!,$staffNote:String){
    orderCancel(orderId:$orderId,reason:$reason,restock:true,notifyCustomer:true,refundMethod:{originalPaymentMethodsRefund:true},staffNote:$staffNote){
      job{id done} orderCancelUserErrors{code field}
    }
  }`,
  job: `query CancellationJob($id:ID!){job(id:$id){id done}}`,
  begin: `mutation CancellationEditBegin($id:ID!){
    orderEditBegin(id:$id){
      calculatedOrder{id lineItems(first:250){nodes{id quantity}}}
      userErrors{field}
    }
  }`,
  quantity: `mutation CancellationEditQuantity($id:ID!,$line:ID!){
    orderEditSetQuantity(id:$id,lineItemId:$line,quantity:0,restock:true){
      calculatedOrder{id} userErrors{field}
    }
  }`,
  commit: `mutation CancellationEditCommit($id:ID!,$staffNote:String){
    orderEditCommit(id:$id,notifyCustomer:true,staffNote:$staffNote){
      order{id} userErrors{field}
    }
  }`,
  // The directive takes a literal. The key is a UUID generated here, checked
  // again before it is placed in the document. Shopify remembers a key for
  // 24 hours (docs/api/usage/idempotent-requests): every repeat below happens
  // within refundRetryWindow, far inside that. A repeat while the first
  // request is still running comes back as a userError and is tried again.
  refund: (key) => {
    if (!/^[a-f0-9-]{36}$/.test(key)) throw Error("Invalid refund key");
    return `mutation CancellationRefund($input:RefundInput!){
      refundCreate(input:$input) @idempotent(key:"${key}"){
        refund{id} userErrors{field}
      }
    }`;
  },
  shop: `query CancellationShop{shop{name contactEmail}}`,
  // Needs read_locales (or read_markets_home). Optional: callers fall back to
  // English when it is refused, so it is never part of a required read.
  locale: `query CancellationLocale{shopLocales{locale primary}}`,
});

const staffNote = "Cancelled by the buyer through PreStockIt";
const merchantNote = "Cancelled by the merchant through PreStockIt";
const noteOf = (row) => (row.source === "merchant" ? merchantNote : staffNote);
export const cancelReasons = Object.freeze(["CUSTOMER", "INVENTORY", "OTHER"]);
const minute = 60000;
// A write whose answer was lost is treated as not applied only after a fresh
// negative read this long after it was sent. The buyer must then ask again.
export const confirmWindow = 10 * minute;
const jobWindow = 24 * 60 * minute;
const refundRetryWindow = 30 * minute;
const refundCheckWindow = 24 * 60 * minute;
const refundAttempts = 3;

const requestsTable = (name) => `
    CREATE TABLE IF NOT EXISTS ${name}(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK(source IN('link','account','merchant')),
      mode TEXT NOT NULL CHECK(mode IN('full','partial')),
      state TEXT NOT NULL CHECK(state IN('pending','done','failed','review')),
      step TEXT NOT NULL CHECK(step IN('cancel_sent','cancel_job','edit','commit_sent','committed','refund_sent','complete')),
      reason TEXT,
      targets TEXT NOT NULL CHECK(json_valid(targets)),
      job TEXT,
      owed_before TEXT NOT NULL,
      refunded_before TEXT NOT NULL DEFAULT '0',
      total_before TEXT,
      removed TEXT,
      refund_amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      refund_state TEXT NOT NULL DEFAULT 'none' CHECK(refund_state IN('none','pending','verified')),
      refund_key TEXT,
      refund_plan TEXT,
      refund_attempts INTEGER NOT NULL DEFAULT 0,
      refund_started INTEGER,
      label TEXT NOT NULL,
      notice TEXT NOT NULL DEFAULT 'pending' CHECK(notice IN('pending','sent','skipped')),
      recheck INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      sent INTEGER NOT NULL,
      checked INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      announced INTEGER NOT NULL DEFAULT 0,
      authority_checked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,order_id));`;
const requestsIndex =
  "CREATE INDEX IF NOT EXISTS cancellation_requests_work ON cancellation_requests(shop,state,updated);";

export function migrateRequests(db) {
  db.exec(requestsTable("cancellation_requests") + requestsIndex);
  const info = (table) =>
    db.prepare(`SELECT * FROM pragma_table_info('${table}')`).all();
  const names = () => info("cancellation_requests").map(({ name }) => name);
  const columns = new Set(names());
  for (const [name, type] of [
    ["refunded_before", "TEXT NOT NULL DEFAULT '0'"],
    ["total_before", "TEXT"],
    ["removed", "TEXT"],
    // 1 once the other features were told (see announce below).
    ["announced", "INTEGER NOT NULL DEFAULT 0"],
    // Rotate requests with missing or suspended authority independently
    // from the refund verification clock.
    ["authority_checked", "INTEGER NOT NULL DEFAULT 0"],
  ])
    if (!columns.has(name))
      db.exec(`ALTER TABLE cancellation_requests ADD COLUMN ${name} ${type}`);
  // A table created before the merchant could cancel (features/fulfillment)
  // only accepts the two buyer sources. SQLite cannot alter a CHECK, so the
  // table is copied once into the current definition. Nothing refers to this
  // table by foreign key, and the copy is one transaction. The table may come
  // from another release line (the staging database had authority_checked
  // before this definition did), so a column the definition does not know is
  // added to the copy with its own type and default. Nothing is left behind.
  const { sql } = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='cancellation_requests'",
    )
    .get();
  if (!sql.includes("'merchant'")) {
    const old = info("cancellation_requests");
    const list = old.map(({ name }) => `"${name}"`).join(",");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`DROP TABLE IF EXISTS cancellation_requests_copy;
        ${requestsTable("cancellation_requests_copy")}`);
      const known = new Set(
        info("cancellation_requests_copy").map(({ name }) => name),
      );
      for (const column of old)
        if (!known.has(column.name))
          db.exec(
            `ALTER TABLE cancellation_requests_copy ADD COLUMN "${column.name}" ${column.type}` +
              (column.dflt_value === null
                ? ""
                : (column.notnull ? " NOT NULL" : "") +
                  " DEFAULT " +
                  column.dflt_value),
          );
      db.exec(`
        INSERT INTO cancellation_requests_copy(${list}) SELECT ${list} FROM cancellation_requests;
        DROP TABLE cancellation_requests;
        ALTER TABLE cancellation_requests_copy RENAME TO cancellation_requests;
        ${requestsIndex}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

// Decimal strings to thousandths, so no currency loses precision.
export function units(value) {
  const match = /^(-?)(\d+)(?:\.(\d{0,3})\d*)?$/.exec(String(value ?? ""));
  if (!match) throw Error("Invalid amount");
  return BigInt(match[1] + match[2] + (match[3] ?? "").padEnd(3, "0"));
}
export function decimal(value) {
  const sign = value < 0n ? "-" : "";
  const size = value < 0n ? -value : value;
  const fraction = (size % 1000n).toString().padStart(3, "0");
  return (
    sign +
    size / 1000n +
    "." +
    (fraction.endsWith("0") ? fraction.slice(0, 2) : fraction)
  );
}
export const amount = (bag) => units(bag?.presentmentMoney?.amount ?? "0");
export const positive = (value) => (value > 0n ? value : 0n);

// A mutation that Shopify certainly did not run: a throttle, a denied scope
// or a 4xx. Anything else is uncertain and is settled by reading: a timeout,
// a reset, a 5xx, and also a plain GraphQL-level error, which Shopify can
// return (INTERNAL_SERVER_ERROR on an HTTP 200) after the mutation ran.
export function refused(error) {
  return /^Shopify(?:ScopeDenied|Throttled|Http4\d\d)$/.test(error?.name ?? "");
}

export async function readOrder(g, orderId) {
  const id = "gid://shopify/Order/" + orderId;
  let after = null;
  let order;
  const lines = [];
  for (let page = 0; page < 5; page++) {
    const data = await g(queries.order, { id, after });
    if (!data?.order) return null;
    order ??= { ...data.order, shopName: data.shop?.name ?? "" };
    lines.push(...data.order.lineItems.nodes);
    if (!data.order.lineItems.pageInfo.hasNextPage)
      return { ...order, lines, incomplete: false };
    after = data.order.lineItems.pageInfo.endCursor;
  }
  return { ...order, lines, incomplete: true };
}

export function ownedPlan(d, shop, line) {
  const plan = /^gid:\/\/shopify\/SellingPlan\/(\d+)$/.exec(
    line.sellingPlan?.sellingPlanId ?? "",
  )?.[1];
  // plans holds every selling plan this app created for the shop. The plan
  // group may already be gone from Shopify when a late preorder is cancelled.
  if (
    !plan ||
    !d.one("SELECT 1 FROM plans WHERE shop=? AND plan=?", shop, plan)
  )
    return;
  return plan;
}

// A buyer may arrive before the confirmation worker. Older requests also
// predate order bindings. A committed edit leaves the original selling plan
// on a line with quantity zero, which still identifies the preorder.
//
// Buyers cancel without the merchant (App Store requirement 5.4.8), so by
// default nothing here refuses a buyer for the shop's agreement state (owner
// decision, docs/review-notes.md G6). Only with CANCELLATION_REQUIRE_GRANT=1
// (docs/flags.md) is the host's per-order authority required: an order can
// then be cancelled by its buyer only if it was placed under an accepted
// agreement that carries the cancellation and refund grant.
export const requiredAuthority = (ctx) =>
  ctx.env?.CANCELLATION_REQUIRE_GRANT === "1"
    ? ctx.cancellationAuthority
    : undefined;
export async function authorizeOrder(ctx, shop, id, g) {
  const authority = requiredAuthority(ctx);
  if (!authority) return true;
  if (authority.covers(shop, id)) return true;
  const order = await readOrder(g, id);
  if (!order || order.id !== "gid://shopify/Order/" + id || order.incomplete)
    return false;
  // A wholesale preorder has no selling plan (see assess below).
  const wholesale = wholesaleLines(ctx.d, shop, order.id);
  if (
    !order.lines.some(
      (line) => ownedPlan(ctx.d, shop, line) || wholesale.has(line.id),
    )
  )
    return false;
  return authority.bind(shop, id, order);
}
function shipDate(d, shop, line, plan) {
  const live = d.one(
    "SELECT eta FROM items WHERE shop=? AND plan=? AND eta IS NOT NULL",
    shop,
    plan,
  )?.eta;
  const named = /(\d{4}-\d{2}-\d{2})\s*$/.exec(line.sellingPlan?.name ?? "");
  const date = live ?? named?.[1];
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : null;
}
// The amount the buyer has overpaid: net payment above the current total.
function owed(order) {
  return positive(
    amount(order.netPaymentSet) - amount(order.currentTotalPriceSet),
  );
}
// Refund transactions on the order, by status.
export function refunds(order, statuses) {
  let sum = 0n;
  for (const tx of order.transactions ?? [])
    if (tx.kind === "REFUND" && statuses.includes(tx.status))
      sum += amount(tx.amountSet);
  return sum;
}
// A gateway may still complete any of these transactions. Reserve the
// amount against both the order and its original payment until resolved.
// Exported for the merchant's line refund (refund.js), which reserves the
// same amounts.
export const unsettledRefunds = ["PENDING", "AWAITING_RESPONSE", "UNKNOWN"];
const reservedRefunds = ["SUCCESS", ...unsettledRefunds];
export const credited = (order) => refunds(order, reservedRefunds);
// Overpaid and not already on its way back. The net payment is taken to
// leave out refunds that are still pending (to be proven on a dev store).
function outstanding(order) {
  return positive(owed(order) - refunds(order, unsettledRefunds));
}

// A pending credit reserves money against another refund. Only successful
// transactions can prove it arrived. Check the amount as well as the balance:
// an unrelated edit can absorb an overpayment without returning any money.
function refundEvidence(row, order) {
  const expected = units(row.refund_amount);
  const settled =
    row.mode === "full"
      ? amount(order.netPaymentSet) <= 0n
      : owed(order) <= units(row.owed_before);
  if (expected === 0n) return settled ? "none" : null;
  const target = units(row.refunded_before) + expected;
  if (settled && refunds(order, ["SUCCESS"]) >= target) return "verified";
  return credited(order) >= target ? "pending" : null;
}

export function lineValue(order, line) {
  let value =
    amount(line.discountedUnitPriceAfterAllDiscountsSet) *
    BigInt(line.currentQuantity);
  if (!order.taxesIncluded && line.quantity > 0)
    for (const tax of line.taxLines ?? [])
      value +=
        (amount(tax.priceSet) * BigInt(line.currentQuantity)) /
        BigInt(line.quantity);
  return value;
}

// Decide from one fresh read. Rule D1: a preorder line can be cancelled
// until any unit on that line is fulfilled.
//   { state: "cancelled" | "ineligible" | "eligible", reason?, mode?,
//     lines: [{ title, quantity, shipDate }], refund: { amount, currencyCode },
//     targets, owedBefore, name, shopName }
export function assess(d, env, shop, order) {
  if (!order)
    return {
      state: "ineligible",
      reason: "not_found",
      lines: [],
      refund: { amount: "0.00", currencyCode: "XXX" },
    };
  const currencyCode = order.presentmentCurrencyCode;
  const current = order.lines.filter((line) => line.currentQuantity > 0);
  // A wholesale preorder has no selling plan (Shopify allows none in B2B).
  // Its lines are the ones features/channels recorded for this order.
  const wholesale = wholesaleLines(d, shop, order.id);
  const ours = current
    .map((line) => ({
      line,
      plan: ownedPlan(d, shop, line),
      wholesale: wholesale.has(line.id),
    }))
    .filter((entry) => entry.plan || entry.wholesale);
  const view = (list) =>
    list.map(({ line, plan }) => ({
      title: String(line.name ?? ""),
      quantity: line.currentQuantity,
      shipDate: plan
        ? shipDate(d, shop, line, plan)
        : (wholesale.get(line.id) ?? null),
    }));
  const base = {
    name: String(order.name ?? ""),
    shopName: order.shopName,
    lines: view(ours),
    refund: { amount: "0.00", currencyCode },
  };
  if (order.cancelledAt) return { ...base, state: "cancelled" };
  const no = (reason) => ({ ...base, state: "ineligible", reason });
  if (order.incomplete) return no("unavailable");
  // As in the delay mail path: outside production only test orders may be
  // changed, so a staging deployment can never refund a real payment.
  if (env.NODE_ENV !== "production" && !order.test) return no("unavailable");
  if (!ours.length) return no("no_preorder");
  const open = (line) => line.unfulfilledQuantity >= line.currentQuantity;
  const eligible = ours.filter(({ line }) => open(line));
  if (!eligible.length) return no("fulfilled");
  const full = eligible.length === current.length && order.lines.every(open);
  const waiting = refunds(order, unsettledRefunds);
  const net = positive(amount(order.netPaymentSet) - waiting);
  const before = outstanding(order);
  const removed = eligible.reduce(
    (sum, { line }) => sum + lineValue(order, line),
    0n,
  );
  const refund = full
    ? net
    : positive(
        positive(net - (amount(order.currentTotalPriceSet) - removed)) - before,
      );
  return {
    ...base,
    state: "eligible",
    mode: full ? "full" : "partial",
    lines: view(eligible),
    refund: { amount: decimal(refund), currencyCode },
    owedBefore: decimal(before),
    // The baseline for the mixed-order refund, see refundDue() below.
    refundedBefore: decimal(credited(order)),
    totalBefore: decimal(amount(order.currentTotalPriceSet)),
    removed: decimal(removed),
    targets: eligible.map(({ line }) => ({
      id: line.id,
      quantity: line.currentQuantity,
    })),
  };
}

export function request(d, shop, orderId) {
  return d.one(
    "SELECT * FROM cancellation_requests WHERE shop=? AND order_id=?",
    shop,
    orderId,
  );
}
function set(d, row, fields, now = Date.now()) {
  const names = Object.keys(fields);
  d.run(
    `UPDATE cancellation_requests SET ${names.map((name) => name + "=?,").join("")}updated=?,checked=?,recheck=0 WHERE shop=? AND order_id=? AND id=?`,
    ...names.map((name) => fields[name]),
    now,
    now,
    row.shop,
    row.order_id,
    row.id,
  );
  return request(d, row.shop, row.order_id);
}
const fail = (d, row, reason) => set(d, row, { state: "failed", reason });
const touch = (d, row) => set(d, row, {});

// What the buyer is told. Contract of POST /f/cancellation/account/cancel.
export function outcome(row) {
  // A cancelled response shows a refund success banner in the account
  // block. An edit alone does not establish that money reached the buyer.
  if (row.state === "review")
    return { state: "pending", reason: "refund_review" };
  if (row.state === "pending" || row.refund_state === "pending")
    return { state: "pending" };
  if (row.state === "failed")
    return { state: "ineligible", reason: row.reason ?? "try_again" };
  return { state: "cancelled" };
}

// Call inside the shop's lock. One cancellation per order: an open request
// is reconciled, never started again. Only a request that definitely changed
// nothing ("failed") can be replaced by a new deliberate one.
//
// options, for a cancellation started by the merchant (source "merchant"):
//   reason  one of cancelReasons, recorded on a whole-order cancellation
//   expect  { mode, amount } as shown to the merchant before confirming. When
//           the fresh read decides anything else, nothing is changed and the
//           answer is { state: "ineligible", reason: "changed" }.
export async function cancelOrder(ctx, shop, orderId, source, g, options = {}) {
  try {
    return await begin(ctx, shop, orderId, source, g, options);
  } finally {
    announce(ctx, shop);
  }
}
async function begin(ctx, shop, orderId, source, g, options) {
  const { d, env, v } = ctx;
  let row = request(d, shop, orderId);
  if (row?.state === "pending") row = await reconcile(ctx, row, g);
  if (row && row.state !== "failed") return outcome(row);
  // A balance charge for this order is in flight (features/deposits). Its
  // money may still arrive, so the amount paid is not known yet. Nothing is
  // changed and the buyer is asked to try again in a moment.
  if (collecting(d, shop, orderId))
    return { state: "ineligible", reason: "try_again" };
  // A refund the merchant started for a line of this order is still being
  // confirmed (refund.js). The amount paid is not settled until it is.
  if (refunding(d, shop, orderId))
    return { state: "ineligible", reason: "try_again" };
  const verdict = assess(d, env, shop, await readOrder(g, orderId));
  if (verdict.state === "cancelled") return { state: "already_cancelled" };
  if (verdict.state !== "eligible")
    return { state: "ineligible", reason: verdict.reason };
  if (
    options.expect &&
    (options.expect.mode !== verdict.mode ||
      options.expect.amount !== verdict.refund.amount)
  )
    return { state: "ineligible", reason: "changed" };
  const now = Date.now();
  const full = verdict.mode === "full";
  d.atomic(() => {
    d.run(
      "DELETE FROM cancellation_requests WHERE shop=? AND order_id=? AND state='failed'",
      shop,
      orderId,
    );
    d.run(
      `INSERT INTO cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refunded_before,total_before,removed,refund_amount,currency,label,created,sent,checked,updated)
       VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      shop,
      orderId,
      randomUUID(),
      source,
      verdict.mode,
      full ? "cancel_sent" : "edit",
      JSON.stringify(verdict.targets),
      verdict.owedBefore,
      verdict.refundedBefore,
      verdict.totalBefore,
      verdict.removed,
      verdict.refund.amount,
      verdict.refund.currencyCode,
      v.seal(shop, { name: verdict.name }),
      now,
      now,
      now,
      now,
    );
  });
  row = request(d, shop, orderId);
  row = full
    ? await cancelWhole(ctx, row, g, options.reason)
    : await removeLines(ctx, row, g);
  return outcome(row);
}

async function cancelWhole(ctx, row, g, reason) {
  const { d, env } = ctx;
  const orderId = "gid://shopify/Order/" + row.order_id;
  let result;
  try {
    result = (
      row.source === "merchant"
        ? await g(queries.cancelStaff, {
            orderId,
            reason: cancelReasons.includes(reason) ? reason : "OTHER",
            staffNote: merchantNote,
          })
        : await g(queries.cancel, { orderId, staffNote })
    )?.orderCancel;
  } catch (error) {
    if (refused(error)) return fail(d, row, "try_again");
    // Unknown outcome. The intent stays recorded and only reads follow.
    return row;
  }
  if (!result?.job?.id || result.orderCancelUserErrors?.length)
    return fail(d, row, "refused");
  row = set(d, row, { step: "cancel_job", job: result.job.id });
  // The job usually finishes within a second or two. Later passes of the
  // worker keep reading if it does not.
  const pause = Number(env.CANCELLATION_POLL_MS ?? 800);
  for (let poll = 0; poll < 3 && row.state === "pending"; poll++) {
    if (pause > 0) await new Promise((done) => setTimeout(done, pause));
    try {
      row = await reconcile(ctx, row, g);
    } catch {
      break;
    }
  }
  return row;
}

async function removeLines(ctx, row, g) {
  const { d } = ctx;
  const targets = JSON.parse(row.targets);
  // Beginning an edit and staging quantities change nothing on the order
  // until the commit, so any failure here is safe to report as "try again".
  let calculated;
  try {
    const begun = (
      await g(queries.begin, { id: "gid://shopify/Order/" + row.order_id })
    )?.orderEditBegin;
    if (begun?.userErrors?.length || !begun?.calculatedOrder?.id)
      return fail(d, row, "refused");
    calculated = begun.calculatedOrder;
    // orderEditSetQuantity takes the CalculatedLineItem ID. The documentation
    // does not say how it relates to the LineItem ID; on real stores the
    // numeric part is the same. If that ever stops holding, no staged line
    // matches and the request is refused with nothing changed.
    const staged = new Map(
      calculated.lineItems.nodes.map((line) => [
        line.id.split("/").pop(),
        line,
      ]),
    );
    for (const target of targets) {
      const line = staged.get(target.id.split("/").pop());
      if (!line || line.quantity !== target.quantity)
        return fail(d, row, "refused");
      const changed = (
        await g(queries.quantity, { id: calculated.id, line: line.id })
      )?.orderEditSetQuantity;
      if (changed?.userErrors?.length || !changed?.calculatedOrder?.id)
        return fail(d, row, "refused");
    }
  } catch {
    return fail(d, row, "try_again");
  }
  row = set(d, row, { step: "commit_sent", sent: Date.now() });
  let committed;
  try {
    committed = (
      await g(queries.commit, { id: calculated.id, staffNote: noteOf(row) })
    )?.orderEditCommit;
  } catch (error) {
    if (refused(error)) return fail(d, row, "try_again");
    return row;
  }
  if (committed?.userErrors?.length || !committed?.order?.id)
    return fail(d, row, "refused");
  try {
    return await reconcile(ctx, row, g);
  } catch {
    return request(d, row.shop, row.order_id);
  }
}

// Allocate the owed amount to the buyer's original payments. Each refund
// transaction names its parent, so the money returns the way it came.
export function planRefund(order, total) {
  const returned = new Map();
  for (const tx of order.transactions ?? [])
    if (
      tx.kind === "REFUND" &&
      reservedRefunds.includes(tx.status) &&
      tx.parentTransaction?.id
    )
      returned.set(
        tx.parentTransaction.id,
        (returned.get(tx.parentTransaction.id) ?? 0n) + amount(tx.amountSet),
      );
  let left = total;
  const transactions = [];
  for (const tx of order.transactions ?? []) {
    if (left <= 0n) break;
    if (!["SALE", "CAPTURE"].includes(tx.kind) || tx.status !== "SUCCESS")
      continue;
    const part = positive(amount(tx.amountSet) - (returned.get(tx.id) ?? 0n));
    const take = part < left ? part : left;
    if (take <= 0n) continue;
    transactions.push({
      orderId: order.id,
      parentId: tx.id,
      kind: "REFUND",
      gateway: tx.gateway,
      amount: decimal(take),
    });
    left -= take;
  }
  return { transactions, planned: total - left };
}

async function sendRefund(ctx, row, g) {
  const { d } = ctx;
  let result;
  try {
    result = (
      await g(queries.refund(row.refund_key), {
        input: JSON.parse(row.refund_plan),
      })
    )?.refundCreate;
  } catch {
    // Kept as sent. The next pass reads first, then may repeat the request
    // with the same idempotency key and the same input.
    return row;
  }
  if (result?.userErrors?.length || !result?.refund?.id) {
    if (row.refund_attempts >= refundAttempts)
      return set(d, row, { state: "review", reason: "refund_refused" });
    return row;
  }
  // Shopify created the refund. Record that before the confirming read, so
  // a failed read can never lead to another request.
  row = set(d, row, {
    state: "done",
    step: "complete",
    refund_state: "pending",
  });
  try {
    const order = await readOrder(g, row.order_id);
    if (order && refundEvidence(row, order) === "verified")
      row = set(d, row, { refund_state: "verified" });
  } catch {
    // The worker verifies on a later pass.
  }
  return row;
}

// What a mixed-order request still has to refund, decided once, right after
// the edit is seen on the order. The overpayment recorded at intent time is
// not this request's to refund, but it is not a fixed number either: someone
// else may refund it, or remove another line, between that read and this one.
//   - Refunds that appeared since intent are taken off the recorded
//     overpayment first, so they never shrink the buyer's refund. This favours
//     the buyer when the split is ambiguous, and it is still bounded by what
//     is actually overpaid on the order now.
//   - Refunds still pending are not owed twice.
//   - The refund never exceeds the fall in the order total, and if the total
//     fell by more than the removed lines are worth, something else changed
//     the order too: nothing is refunded and the merchant is told to check.
function refundDue(row, order) {
  const since = positive(credited(order) - units(row.refunded_before));
  const baseline = positive(units(row.owed_before) - since);
  let value = positive(outstanding(order) - baseline);
  if (row.total_before === null || row.removed === null)
    return { value, changed: false };
  const drop = positive(
    units(row.total_before) - amount(order.currentTotalPriceSet),
  );
  const removed = units(row.removed);
  if (value > drop) value = drop;
  // Rounding of taxes and discounts across lines: 2% and one minor unit.
  return { value, changed: drop > removed + removed / 50n + 10n };
}

// Bring one request in line with Shopify by reading. Returns the fresh row.
export async function reconcile(ctx, row, g) {
  const { d } = ctx;
  const now = Date.now();
  if (row.state === "done" && row.refund_state !== "pending") return row;
  if (row.state !== "pending" && row.state !== "done") return row;
  if (row.step === "edit") return fail(d, row, "try_again");
  const order = await readOrder(g, row.order_id);
  if (!order) return fail(d, row, "refused");
  if (row.state === "done") {
    // Cancelled, refund not yet visible on the order.
    const evidence = refundEvidence(row, order);
    if (evidence === "verified" || evidence === "none")
      return set(d, row, { refund_state: evidence });
    if (now - row.updated > refundCheckWindow)
      return set(d, row, { state: "review", reason: "refund_unverified" });
    d.run(
      "UPDATE cancellation_requests SET checked=?,recheck=0 WHERE shop=? AND order_id=? AND id=?",
      now,
      row.shop,
      row.order_id,
      row.id,
    );
    return request(d, row.shop, row.order_id);
  }

  if (row.mode === "full") {
    const finish = (seen) => {
      return set(d, row, {
        state: "done",
        step: "complete",
        refund_state: refundEvidence(row, seen) ?? "pending",
      });
    };
    if (order.cancelledAt) return finish(order);
    if (row.job) {
      const { job } = await g(queries.job, { id: row.job });
      if (job?.done) {
        const again = await readOrder(g, row.order_id);
        return again?.cancelledAt ? finish(again) : fail(d, row, "refused");
      }
      if (now - row.sent > jobWindow) return fail(d, row, "refused");
      return touch(d, row);
    }
    if (now - row.sent > confirmWindow) return fail(d, row, "try_again");
    return touch(d, row);
  }

  if (row.step === "commit_sent") {
    const lines = new Map(order.lines.map((line) => [line.id, line]));
    const applied = JSON.parse(row.targets).every(
      (target) => (lines.get(target.id)?.currentQuantity ?? 0) === 0,
    );
    if (!applied) {
      if (order.cancelledAt)
        return set(d, row, { state: "failed", reason: "refused" });
      if (now - row.sent > confirmWindow) return fail(d, row, "try_again");
      return touch(d, row);
    }
    row = set(d, row, { step: "committed" });
  }

  if (row.step === "committed") {
    const { value: due, changed } = refundDue(row, order);
    if (due > 0n && changed)
      return set(d, row, {
        state: "review",
        reason: "order_changed",
        refund_amount: decimal(due),
      });
    if (due <= 0n) {
      // Nothing is owed. Either nothing had been paid for these lines, or
      // the money already went back (Shopify on commit, or the merchant).
      // "Refunded" is only ever said with evidence: when a refund was
      // expected and no refund has appeared on the order since the request,
      // the totals may be stale or something else absorbed the money. Read
      // again for a while, then ask the merchant to check. Never guess.
      const evidence = refundEvidence(row, order);
      if (!evidence) {
        if (now - row.sent <= confirmWindow) return touch(d, row);
        return set(d, row, { state: "review", reason: "refund_unverified" });
      }
      return set(d, row, {
        state: "done",
        step: "complete",
        refund_state: evidence,
      });
    }
    const { transactions, planned } = planRefund(order, due);
    if (planned !== due)
      return set(d, row, {
        state: "review",
        reason: "refund_unavailable",
        refund_amount: decimal(due),
      });
    // Intent first: the key, the exact input and the amount are stored
    // before the refund is requested. Freeze both the credits already seen
    // and the overpayment expected after all pending credits and this plan
    // settle. An earlier credit cannot prove this plan succeeded.
    row = set(d, row, {
      step: "refund_sent",
      owed_before: decimal(outstanding(order) - due),
      refunded_before: decimal(credited(order)),
      refund_key: randomUUID(),
      refund_plan: JSON.stringify({
        orderId: order.id,
        notify: true,
        note: noteOf(row),
        currency: order.presentmentCurrencyCode,
        transactions,
      }),
      refund_amount: decimal(planned),
      refund_attempts: 1,
      refund_started: now,
      sent: now,
    });
    return sendRefund(ctx, row, g);
  }

  if (row.step === "refund_sent") {
    const evidence = refundEvidence(row, order);
    if (evidence)
      return set(d, row, {
        state: "done",
        step: "complete",
        refund_state: evidence,
      });
    // A lost request might never have reached Shopify. Replaying its key
    // could pay the entire saved amount for the first time. If another credit
    // or edit changed the balance, keep the original intent for review.
    if (
      credited(order) !== units(row.refunded_before) ||
      outstanding(order) !== units(row.owed_before) + units(row.refund_amount)
    )
      return set(d, row, { state: "review", reason: "order_changed" });
    if (
      row.refund_attempts >= refundAttempts ||
      now - row.refund_started > refundRetryWindow
    )
      return set(d, row, { state: "review", reason: "refund_unconfirmed" });
    if (now - row.sent < minute) return touch(d, row);
    row = set(d, row, {
      refund_attempts: row.refund_attempts + 1,
      sent: now,
    });
    return sendRefund(ctx, row, g);
  }
  return row;
}

// True while a buyer cancellation of this order is being carried out. Other
// features ask before they act on the order (features/deposits never charges
// a balance meanwhile). Safe to call when this feature is not installed.
const installed = new WeakSet();
export function cancelling(d, shop, orderId) {
  if (!installed.has(d)) {
    if (
      !d.one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cancellation_requests'",
      )
    )
      return false;
    installed.add(d);
  }
  return Boolean(
    d.one(
      "SELECT 1 FROM cancellation_requests WHERE shop=? AND order_id=? AND state='pending'",
      shop,
      String(orderId),
    ),
  );
}

// True while a refund the merchant started for one line of this order has
// no confirmed outcome (refund.js). Safe when that table is missing.
const withRefunds = new WeakSet();
export function refunding(d, shop, orderId) {
  if (!withRefunds.has(d)) {
    if (
      !d.one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cancellation_refunds'",
      )
    )
      return false;
    withRefunds.add(d);
  }
  return Boolean(
    d.one(
      "SELECT 1 FROM cancellation_refunds WHERE shop=? AND order_id=? AND state='pending'",
      shop,
      String(orderId),
    ),
  );
}

// One word for where a request stands, for the merchant's lists.
export const status = (row) =>
  row.state === "pending"
    ? "in_progress"
    : row.state === "failed"
      ? "not_completed"
      : row.state === "review"
        ? "needs_review"
        : row.refund_state === "verified"
          ? "refunded"
          : row.refund_state === "pending"
            ? "refund_pending"
            : "cancelled";

// The merchant's own cancellation (source "merchant") needs no grant: the
// merchant is the one acting.
const bound = `(source='merchant' OR EXISTS (SELECT 1 FROM cancellation_authority a
  WHERE a.shop=cancellation_requests.shop AND a.order_id=cancellation_requests.order_id))`;

// Keep unbound rows out of the delivery queues until the worker recovers
// them. A stored binding is only a candidate. Check its grant before use,
// rotating a suspended grant to the back without marking anything sent.
export const boundOnly = (ctx) =>
  requiredAuthority(ctx) ? "AND " + bound : "";
function rotate(ctx, shop, row, now) {
  ctx.d.run(
    "UPDATE cancellation_requests SET authority_checked=? WHERE shop=? AND order_id=? AND id=?",
    now,
    shop,
    row.order_id,
    row.id,
  );
}
export function covered(ctx, shop, row) {
  const authority = requiredAuthority(ctx);
  if (!authority || row.source === "merchant") return true;
  try {
    if (authority.covers(shop, row.order_id)) return true;
  } catch {
    console.error("Cancellation authority could not be verified");
  }
  rotate(ctx, shop, row, Date.now());
  return false;
}

// Recover a bounded batch of outstanding work from before this migration.
// A missing or invalid grant never closes a request or authorizes a write.
async function recoverAuthority(ctx, g, now) {
  const { d, shop } = ctx;
  let ok = true;
  for (const row of d.all(
    `SELECT order_id,id FROM cancellation_requests
     WHERE shop=? AND NOT ${bound} AND authority_checked<=? AND (
       state='pending' OR (state IN('review','done') AND
         (announced=0 OR notice='pending' OR refund_state='pending')))
     ORDER BY authority_checked, checked LIMIT 5`,
    shop,
    now - minute,
  )) {
    try {
      if (await authorizeOrder(ctx, shop, row.order_id, g)) continue;
    } catch {
      ok = false;
    }
    rotate(ctx, shop, row, now);
  }
  return ok;
}

// Tell the other features, once per request, that a buyer cancellation took
// effect in Shopify: the order is cancelled, or its preorder lines are
// removed. The refund may still be on its way. Listeners (registry "events")
// release capacity, stop balance collection and start Flow and Klaviyo
// events. The row is marked first, so an event is never announced twice.
// The payload carries no buyer data:
//   { orderId, whole, units, source, request }
export function announce(ctx, shop) {
  if (typeof ctx.emit !== "function") return;
  const { d } = ctx;
  for (const row of d.all(
    `SELECT order_id,id,mode,source,targets FROM cancellation_requests
     WHERE shop=? AND announced=0 AND (state IN('done','review')
       OR (state='pending' AND step IN('committed','refund_sent','complete')))
     ${boundOnly(ctx)}
     ORDER BY authority_checked,created LIMIT 50`,
    shop,
  )) {
    if (!covered(ctx, shop, row)) continue;
    if (
      !d.run(
        "UPDATE cancellation_requests SET announced=1 WHERE shop=? AND order_id=? AND id=? AND announced=0",
        shop,
        row.order_id,
        row.id,
      ).changes
    )
      continue;
    let count = 0;
    try {
      for (const target of JSON.parse(row.targets))
        count += Number.isSafeInteger(target?.quantity) ? target.quantity : 0;
    } catch {
      // The count stays zero. Listeners that need it skip the event.
    }
    ctx.emit(shop, "preorder.cancelled", {
      orderId: row.order_id,
      whole: row.mode === "full",
      units: count,
      source: row.source,
      request: row.id,
    });
  }
}

// Webhooks only mark the order for a fresh read. The worker does the rest.
export function mark(d, shop, orderId) {
  if (!/^\d{1,24}$/.test(String(orderId ?? ""))) return;
  d.run(
    "UPDATE cancellation_requests SET recheck=1 WHERE shop=? AND order_id=? AND (state='pending' OR (state='done' AND refund_state='pending'))",
    shop,
    String(orderId),
  );
}

// One bounded worker pass for a shop. Returns false when a read failed, so
// the caller can count the pass as failed after the other rows were handled.
export async function reconcileShop(ctx, g, now = Date.now()) {
  const { d, shop } = ctx;
  let ok = requiredAuthority(ctx) ? await recoverAuthority(ctx, g, now) : true;
  const rows = d.all(
    `SELECT * FROM cancellation_requests WHERE shop=? AND (
       state='pending' OR (state='done' AND refund_state='pending' AND (recheck=1 OR checked<?)))
     ${boundOnly(ctx)}
     ORDER BY checked LIMIT 20`,
    shop,
    now - 10 * minute,
  );
  for (const row of rows) {
    try {
      if (!covered(ctx, shop, row)) {
        d.run(
          "UPDATE cancellation_requests SET checked=?,recheck=0 WHERE shop=? AND order_id=?",
          now,
          shop,
          row.order_id,
        );
        continue;
      }
      await reconcile(ctx, row, g);
    } catch {
      ok = false;
      d.run(
        "UPDATE cancellation_requests SET checked=? WHERE shop=? AND order_id=? AND id=?",
        Date.now(),
        shop,
        row.order_id,
        row.id,
      );
    }
  }
  announce(ctx, shop);
  return ok;
}
