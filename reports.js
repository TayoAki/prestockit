// Count only native allocations made by plans registered for this shop.
// Do not ingest buyer details or trust client-editable cart properties.
export const recent = `query RecentPreorders($after:String,$filter:String!){
 orders(first:35,after:$after,query:$filter,sortKey:CREATED_AT){
 pageInfo{hasNextPage endCursor}
 nodes{id test lineItems(first:12){pageInfo{hasNextPage endCursor} nodes{id quantity sellingPlan{sellingPlanId}}}}
 }}`;
export const extra = `query OrderLines($id:ID!,$after:String!){
 order(id:$id){lineItems(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id quantity sellingPlan{sellingPlanId}}}}}`;
async function planLines(owned, first, next) {
  const distinct = new Map(),
    missing = new Map();
  for await (const item of pages(first, next)) {
    // Shopify can retain an allocation name without the plan ID. Neither
    // the name nor a known variant proves ownership. An ambiguous duplicate
    // must stay excluded regardless of which page arrived first.
    const key = item.id ?? item;
    if (item.sellingPlan && !item.sellingPlan.sellingPlanId) {
      missing.set(key, item);
      distinct.delete(key);
    } else if (
      !missing.has(key) &&
      owned.has(item.sellingPlan?.sellingPlanId)
    ) {
      distinct.set(key, item);
    }
  }
  return { distinct, missing };
}

export async function report(d, shop, g) {
  const owned = new Set(
    d
      .all("select plan from plans where shop=?", shop)
      .map((r) => "gid://shopify/SellingPlan/" + r.plan),
  );
  const stats = { orders: 0, units: 0, tests: 0 };
  if (!owned.size) return stats;
  // This path runs during setup and product edits. Never let a missing
  // cursor or a large order history monopolize the authenticated shop queue.
  const started = Date.now();
  let budget = 25;
  const read = (doc, variables) => {
    if (--budget < 0 || Date.now() - started > 7000)
      throw Error("Use a narrower order window");
    return g(doc, variables);
  };
  const seenOrders = new Set();
  const filter =
    "created_at:>='" + new Date(Date.now() - 30 * 86400000).toISOString() + "'";
  const orderPage = async (after) =>
    (await read(recent, { after, filter })).orders;
  for await (const order of pages(await orderPage(null), orderPage)) {
    if (order.id && seenOrders.has(order.id)) continue;
    if (order.id) seenOrders.add(order.id);
    const { distinct, missing } = await planLines(
      owned,
      order.lineItems,
      async (after) =>
        (await read(extra, { id: order.id, after })).order?.lineItems,
    );
    if (missing.size) {
      // A missing test plan cannot invalidate live activity thresholds.
      if (order.test === true) stats.unattributedTests = true;
      else stats.unattributed = true;
    }
    let units = 0;
    for (const line of distinct.values()) units += line.quantity;
    if (!units) continue;
    if (order.test) stats.tests++;
    else {
      stats.units += units;
      stats.orders++;
    }
  }
  return stats;
}

// The detailed, permission-gated view is read on demand. No customer, address,
// or order payload is cached. Keep report() above cheap for normal app loads.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { retryWindow } from "./mail.js";
const day = 86400000;
// This is an observation of retained activity. It is independent of
// subscription cycles. The dashboard already reads authorized order totals.
export function freePlanUsage(
  d,
  shop,
  { owner, ordersEnabled, billing, plan },
  now = Date.now(),
) {
  // The development fallback has no shop-bound entitlement.
  const store = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/.exec(shop)?.[1];
  if (
    !store ||
    !owner?.id ||
    ordersEnabled !== true ||
    !plan ||
    billing?.allowed !== true ||
    !billing.url?.startsWith(
      "https://admin.shopify.com/store/" + store + "/charges/",
    )
  )
    return;
  const from = now - 30 * day;
  const empty = () => ({
    jobs: 0,
    receipts: 0,
    delivered: 0,
    retried: 0,
    unknown: 0,
  });
  const result = {
    from,
    checked: now,
    beta: plan !== "free",
    restock: empty(),
    delay: empty(),
  };
  // A job remains one row through retries and callbacks. Its recorded
  // start may be the originating reschedule event for delay notices.
  // Never select buyer identifiers, email addresses or provider tags.
  const counts = d.all(
    `SELECT kind,count(*) jobs,count(provider_tag) receipts,
    count(CASE WHEN state='delivered' THEN 1 END) delivered,
    count(CASE WHEN attempts>1 THEN 1 END) retried,
    count(CASE WHEN attempts IS NULL THEN 1 END) unknown
    FROM mail_jobs WHERE shop=? AND updated>=? AND started BETWEEN ? AND ?
    AND kind IN ('restock','delay') GROUP BY kind`,
    shop,
    from,
    from,
    now,
  );
  for (const { kind, ...values } of counts) result[kind] = values;
  // Plan tier and its included monthly amounts, when the entitlement
  // carries them, with the preorder orders metered in the same window.
  // features/plans keeps one row per counted order and no buyer detail.
  if (billing.tier && billing.limits) {
    result.tier = billing.tier;
    result.limits = {
      orders: billing.limits.orders ?? null,
      alerts: billing.limits.alerts ?? null,
    };
    if (
      d.one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='plans_usage'",
      )
    ) {
      const metered = d.all(
        `SELECT kind,count(*) n FROM plans_usage WHERE shop=? AND at BETWEEN ? AND ?
         GROUP BY kind`,
        shop,
        from,
        now,
      );
      const count = (kind) => metered.find((row) => row.kind === kind)?.n ?? 0;
      result.orders = { counted: count("orders") };
      result.alerts = { counted: count("alerts") };
    }
  }
  return result;
}

const key = randomBytes(32);
const paging = "pageInfo{hasNextPage endCursor}";
const ownedFields =
  "id name sku vendor quantity currentQuantity unfulfilledQuantity variant{id} sellingPlan{name sellingPlanId}";
const refundFields =
  "quantity lineItem{id} subtotalSet{presentmentMoney{amount currencyCode}}";
const fulfillmentFields = "id remainingQuantity lineItem{id}";
const shipmentFields = "id quantity lineItem{id}";
const groups =
  "id status fulfillAt lineItems(first:15){" +
  paging +
  " nodes{" +
  fulfillmentFields +
  "}}";
export const reportQueries = {
  zone: "query OrderZone{shop{ianaTimezone} currentAppInstallation{createdAt}}",
  window:
    "query OrderWindow($after:String,$filter:String!){orders(first:15,after:$after,query:$filter,sortKey:CREATED_AT,reverse:true){" +
    paging +
    " nodes{id name test presentmentCurrencyCode displayFinancialStatus createdAt updatedAt cancelledAt lineItems(first:12){" +
    paging +
    " nodes{" +
    ownedFields +
    "}}}}}",
  lines:
    "query MoreOrderItems($id:ID!,$after:String!){order(id:$id){updatedAt lineItems(first:100,after:$after){" +
    paging +
    " nodes{" +
    ownedFields +
    "}}}}",
  batch: `query PreorderBatch($ids:[ID!]!){nodes(ids:$ids){... on Order{
    id updatedAt fulfillmentsCount{count precision}
    fulfillments(first:3){id status createdAt fulfillmentLineItems(first:6){${paging} nodes{${shipmentFields}}}}
    fulfillmentOrders(first:4){${paging} nodes{id status fulfillAt lineItems(first:6){${paging} nodes{${fulfillmentFields}}}}}
  }}}`,
  commitments:
    "query OrderCommitments($id:ID!){order(id:$id){id updatedAt fulfillmentsCount{count precision} fulfillments(first:10){id status createdAt fulfillmentLineItems(first:15){" +
    paging +
    " nodes{" +
    shipmentFields +
    "}}} fulfillmentOrders(first:10){" +
    paging +
    " nodes{" +
    groups +
    "}}}}",
  refunds:
    "query RefundHistory($id:ID!){order(id:$id){updatedAt refunds{id createdAt refundLineItems(first:25){" +
    paging +
    " nodes{" +
    refundFields +
    "}}}}}",
  refunded:
    "query MoreRefundLines($id:ID!,$after:String!){node(id:$id){...on Refund{refundLineItems(first:100,after:$after){" +
    paging +
    " nodes{" +
    refundFields +
    "}}}}}",
  groups:
    "query MoreOrderGroups($id:ID!,$after:String!){order(id:$id){updatedAt fulfillmentOrders(first:10,after:$after){" +
    paging +
    " nodes{" +
    groups +
    "}}}}",
  remaining:
    "query MoreGroupLines($id:ID!,$after:String!){fulfillmentOrder(id:$id){lineItems(first:100,after:$after){" +
    paging +
    " nodes{" +
    fulfillmentFields +
    "}}}}",
  shipments:
    "query MoreShipmentLines($id:ID!,$after:String!){node(id:$id){... on Fulfillment{fulfillmentLineItems(first:100,after:$after){" +
    paging +
    " nodes{" +
    shipmentFields +
    "}}}}}",
};
// Keep the original amounts off dashboard, scheduling and QA verification
// reads. Only detailed reports request them. Smaller pages bound nested cost.
// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/LineItem
const checkoutFields =
  " originalTotalSet{presentmentMoney{currencyCode amount}} discountAllocations{allocatedAmountSet{presentmentMoney{currencyCode amount}}}";
reportQueries.checkoutWindow = reportQueries.window
  .replace("first:15", "first:8")
  .replace("displayFinancialStatus", "displayFinancialStatus edited")
  .replace(ownedFields, ownedFields + checkoutFields);
reportQueries.checkoutLines = reportQueries.lines
  .replace("first:100", "first:40")
  .replace(ownedFields, ownedFields + checkoutFields);
// The planner separately reconciles net value for eligible live paid orders.
const amounts =
  "priceAfterAllDiscountsBeforeTaxesSet{presentmentMoney{currencyCode amount}}";
reportQueries.insightWindow = reportQueries.checkoutWindow
  .replace("OrderWindow(", "InsightWindow(")
  .replace(
    "displayFinancialStatus edited",
    "displayFinancialStatus edited fullyPaid originalTotalPriceSet{presentmentMoney{currencyCode amount}} totalReceivedSet{presentmentMoney{currencyCode amount}} totalRefundedSet{presentmentMoney{currencyCode amount}}",
  )
  .replace(ownedFields, ownedFields + " " + amounts);
reportQueries.insightLines = reportQueries.checkoutLines
  .replace("MoreOrderItems(", "MoreInsightItems(")
  .replace(ownedFields, ownedFields + " " + amounts);
const orderFilters = z.strictObject({
  checkout: z.boolean().default(false),
  searchBy: z.enum(["number", "id", "variant", "sku"]).default("number"),
  exportKind: z.enum(["orders", "supplier", "analytics"]).optional(),
  proof: z.string().max(90).optional(),
  actor: z.string().max(100).default(""),
  fulfillment: z.boolean().default(true),
  tests: z.boolean().default(false),
  q: z.string().trim().max(80).default(""),
  currency: z
    .string()
    .regex(/^(?:[A-Z]{3})?$/)
    .default(""),
  finance: z
    .enum([
      "",
      "PAID",
      "PENDING",
      "AUTHORIZED",
      "PARTIALLY_PAID",
      "PARTIALLY_REFUNDED",
      "REFUNDED",
      "EXPIRED",
      "VOIDED",
    ])
    .default(""),
  due: z
    .enum(["", "outstanding", "overdue", "upcoming", "cancelled", "unknown"])
    .default(""),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  after: z.string().max(1024).nullish(),
  limit: z.number().int().min(1).max(100).default(25),
  now: z.number().int().optional(),
});
function dateInZone(zone) {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: zone,
  });
  const local = (ms) => fmt.format(new Date(ms));
  // Search real instants, including shops with 23-hour days or a skipped midnight.
  function start(date) {
    const utc = Date.parse(date + "T00:00:00Z");
    let lo = utc - day,
      hi = utc + day;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (local(mid) < date) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  return { local, start };
}
const addDays = (date, days) =>
  new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
function badFilter(reason) {
  throw new z.ZodError([
    { code: "custom", message: reason, path: ["filters"] },
  ]);
}
function cursorFor(scope, token, now) {
  const sign = (s) =>
    createHmac("sha256", key)
      .update(JSON.stringify(scope))
      .update(s)
      .digest("base64url");
  return {
    make(row) {
      const data = Buffer.from(
        JSON.stringify([row.placed, row.id, now + 900000]),
      ).toString("base64url");
      return data + "." + sign(data);
    },
    read() {
      if (!token) return null;
      const [data, sig, ...extra] = token.split(".");
      if (
        extra.length ||
        !sig ||
        sig.length !== 43 ||
        !/^[\w-]+$/.test(sig) ||
        !timingSafeEqual(Buffer.from(sig), Buffer.from(sign(data)))
      )
        badFilter("Invalid order cursor");
      const [placed, id, expires] = JSON.parse(Buffer.from(data, "base64url"));
      if (now >= expires) badFilter("Order cursor expired");
      return { placed, id };
    },
  };
}
const isoTime = (s) => (Number.isFinite(Date.parse(s)) ? Date.parse(s) : null);
function gid(kind, id) {
  return (
    new RegExp("^gid://shopify/" + kind + "/(\\d+)$").exec(id)?.[1] ?? null
  );
}
const activeStates = new Set(["OPEN", "IN_PROGRESS", "SCHEDULED", "ON_HOLD"]);
async function* pages(page, next) {
  const cursors = new Set();
  while (true) {
    if (
      !Array.isArray(page?.nodes) ||
      typeof page.pageInfo?.hasNextPage !== "boolean"
    )
      throw Error("Incomplete order connection");
    yield* page.nodes;
    if (!page.pageInfo.hasNextPage) return;
    const cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor)) throw Error("Invalid order pagination");
    cursors.add(cursor);
    page = await next(cursor);
  }
}
async function readRefunds(order, lines, get) {
  const targets = new Map(lines.map((l) => [l.id, []]));
  const seen = new Set();
  const { order: data } = await get(reportQueries.refunds, { id: order.id });
  if (data?.updatedAt !== order.updatedAt)
    throw Error("Refund history changed");
  for (const refund of data.refunds) {
    if (seen.has(refund.id)) continue;
    seen.add(refund.id);
    for await (const line of pages(
      refund.refundLineItems,
      async (after) =>
        (await get(reportQueries.refunded, { id: refund.id, after })).node
          ?.refundLineItems,
    )) {
      const target = targets.get(line.lineItem.id);
      const { currencyCode, amount } = line.subtotalSet.presentmentMoney;
      if (target)
        target.push({
          at: isoTime(refund.createdAt),
          quantity: line.quantity,
          amount,
          currency: currencyCode,
        });
    }
  }
  for (const line of lines) line.refunds = targets.get(line.id);
}
async function reconcile(order, lines, get) {
  const query = reportQueries;
  const { order: detail } = await get(query.commitments, { id: order.id });
  if (!detail || detail.id !== order.id || detail.updatedAt !== order.updatedAt)
    throw Error("Order changed");
  const status = new Map(
    lines.map((l) => [l.id, { groups: [], shipped: 0, shipments: [] }]),
  );
  const groupLines = new Set(),
    shippedLines = new Set(),
    legs = new Set();
  for await (const group of pages(detail.fulfillmentOrders, async (after) => {
    const { order: o } = await get(query.groups, { id: order.id, after });
    if (o?.updatedAt !== order.updatedAt) throw Error("Stale fulfillment");
    return o.fulfillmentOrders;
  })) {
    if (group.status === "CANCELLED") continue;
    for await (const unit of pages(
      group.lineItems,
      async (after) =>
        (await get(query.remaining, { id: group.id, after })).fulfillmentOrder
          ?.lineItems,
    )) {
      const target = status.get(unit.lineItem.id);
      if (!target || groupLines.has(unit.id)) continue;
      groupLines.add(unit.id);
      target.groups.push({
        id: group.id,
        state: group.status,
        dispatch: isoTime(group.fulfillAt),
        remaining: unit.remainingQuantity,
      });
    }
  }
  for (const leg of detail.fulfillments) {
    legs.add(leg.id);
    if (leg.status !== "SUCCESS") continue;
    for await (const u of pages(
      leg.fulfillmentLineItems,
      async (after) =>
        (await get(query.shipments, { id: leg.id, after })).node
          ?.fulfillmentLineItems,
    )) {
      const target = status.get(u.lineItem.id);
      if (!target || shippedLines.has(u.id)) continue;
      shippedLines.add(u.id);
      target.shipped += u.quantity;
      target.shipments.push({ at: isoTime(leg.createdAt), units: u.quantity });
    }
  }
  const complete =
    detail.fulfillmentsCount?.precision === "EXACT" &&
    legs.size === detail.fulfillmentsCount.count;
  for (const l of lines) {
    const s = status.get(l.id);
    l.groups = s.groups;
    if (complete) {
      l.fulfilled = s.shipped;
      l.shipments = s.shipments;
    }
    if (order.cancelledAt) continue;
    const remaining = s.groups.reduce(
      (n, g) => n + (activeStates.has(g.state) ? g.remaining : 0),
      0,
    );
    const invalid = s.groups.some(
      (g) =>
        g.remaining < 0 ||
        (!activeStates.has(g.state) &&
          !(g.state === "CLOSED" && g.remaining === 0)),
    );
    // A price-only refund never subtracts a second time. When scope or timing
    // obscures an active group, expose unknown rather than inferring shipment.
    if (
      !invalid &&
      remaining === l.unfulfilled &&
      remaining <= l.current &&
      (s.groups.length || (l.current === 0 && l.unfulfilled === 0)) &&
      (!complete ||
        (s.shipped + remaining >= l.current &&
          s.shipped + remaining <= l.original))
    )
      l.due = remaining;
  }
}
function lineFacts(l) {
  const originalDate = /^Preorder · ships (\d{4}-\d{2}-\d{2})$/.exec(
    l.sellingPlan.name,
  )?.[1];
  return {
    id: l.id,
    variant: gid("ProductVariant", l.variant?.id),
    title: l.name,
    sku: l.sku?.trim() || null,
    vendor: l.vendor?.trim() || null,
    original: l.quantity,
    current: l.currentQuantity,
    unfulfilled: l.unfulfilledQuantity,
    due: null,
    fulfilled: null,
    groups: [],
    shipments: [],
    plan: l.sellingPlan.sellingPlanId,
    originalDate: z.iso.date().safeParse(originalDate).success
      ? originalDate
      : null,
  };
}
function deadline(line) {
  if (!line.due) return null;
  const dates = line.groups
    .filter(
      (g) =>
        activeStates.has(g.state) && g.remaining > 0 && g.dispatch !== null,
    )
    .map((g) => g.dispatch);
  return dates.length ? Math.min(...dates) : null;
}
function orderLink(shop, id) {
  const number = gid("Order", id);
  const store = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/.exec(shop)?.[1];
  return number && store
    ? "https://admin.shopify.com/store/" + store + "/orders/" + number
    : null;
}

function orderRow(shop, o, lines, now, soon) {
  const dates = lines.map(deadline).filter((d) => d !== null);
  const next = dates.length ? Math.min(...dates) : null;
  const upcoming = lines.flatMap((l) =>
    l.due
      ? l.groups
          .filter(
            (g) =>
              activeStates.has(g.state) &&
              g.remaining > 0 &&
              g.dispatch >= now &&
              g.dispatch < soon,
          )
          .map((g) => g.dispatch)
      : [],
  );
  const review = lines.some(
    (l) =>
      l.due === null ||
      l.fulfilled === null ||
      !l.originalDate ||
      (l.due && l.groups.some((g) => g.remaining && g.dispatch === null)),
  );

  const events = [{ kind: "placed", at: isoTime(o.createdAt) }];
  if (o.cancelledAt)
    events.push({ kind: "cancelled", at: isoTime(o.cancelledAt) });
  for (const l of lines) {
    for (const sh of l.shipments)
      events.push({
        kind: "fulfilled",
        title: l.title,
        at: sh.at,
        units: sh.units,
      });
    for (const r of l.refunds || [])
      events.push({
        kind: "refund record",
        title: l.title,
        at: r.at,
        units: r.quantity,
        amount: r.amount,
        currency: r.currency,
      });
  }
  events.sort((a, b) => a.at - b.at);
  return {
    id: o.id,
    label: o.name,
    currency: o.presentmentCurrencyCode,
    events,
    adminUrl: orderLink(shop, o.id),
    placed: isoTime(o.createdAt),
    finance: o.displayFinancialStatus ?? "UNKNOWN",
    test: o.test,
    cancelled: isoTime(o.cancelledAt),
    lines,
    next,
    overdue: next !== null && next < now,
    upcoming: upcoming.length ? Math.min(...upcoming) : null,
    review,
    due: lines.some((l) => l.due === null)
      ? null
      : lines.reduce((s, l) => s + l.due, 0),
  };
}
// Both Shopify fields include refunded and removed quantities. Summing their
// presentment money gives the original checkout subtotal, never net proceeds.
function presentPrice(original, discount, places) {
  return {
    original: formatMoney(original, places),
    discount: formatMoney(discount, places),
    subtotal: formatMoney(original - discount, places),
  };
}
function checkoutPrice(o, item) {
  const currency = o.presentmentCurrencyCode;
  if (
    o.edited !== false ||
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency) ||
    !Array.isArray(item.discountAllocations)
  )
    return null;
  const places = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits;
  const original = money(item.originalTotalSet, currency, places);
  if (original === null) return null;
  let discount = 0n;
  for (const allocation of item.discountAllocations) {
    const value = money(allocation?.allocatedAmountSet, currency, places);
    if (value === null) return null;
    discount += value;
  }
  return discount <= original ? presentPrice(original, discount, places) : null;
}
function priceTotals(rows, currencies, complete) {
  // Do not turn incomplete coverage into a full total or missing money into zero.
  const sums = new Map();
  if (complete)
    for (const row of rows) {
      const currency = row.currency;
      if (!sums.has(currency))
        sums.set(currency, { original: 0n, discount: 0n });
      const group = sums.get(currency);
      if (!group) continue;
      for (const { checkout } of row.lines) {
        if (!checkout) {
          sums.set(currency, null);
          break;
        }
        group.places = checkout.original.split(".")[1]?.length || 0;
        group.original += BigInt(checkout.original.replace(".", ""));
        group.discount += BigInt(checkout.discount.replace(".", ""));
      }
    }
  for (const c of currencies) {
    const group = sums.get(c.currency);
    c.checkout = group
      ? presentPrice(group.original, group.discount, group.places)
      : null;
  }
}

function facts(rows) {
  const variants = new Map(),
    currencies = new Map();
  const totals = {
    orders: rows.length,
    units: 0,
    paid: 0,
    due: 0,
    paidDue: 0,
    fulfilled: 0,
    cancelled: 0,
    removed: 0,
    overdue: 0,
    upcoming: 0,
    review: 0,
    unknown: 0,
    unknownFulfilled: 0,
  };
  for (const row of rows) {
    const c = row.currency || "Unknown";
    if (!currencies.has(c))
      currencies.set(c, {
        currency: c,
        orders: 0,
        units: 0,
        due: 0,
        unknown: 0,
      });
    const partition = currencies.get(c);
    partition.orders++;
    const paid = row.finance === "PAID" && !row.cancelled;
    if (paid) totals.paid++;
    if (row.cancelled) totals.cancelled++;
    if (row.overdue) totals.overdue++;
    if (row.upcoming !== null) totals.upcoming++;
    if (row.review) totals.review++;
    for (const l of row.lines) {
      const k = l.variant ?? l.id;
      if (!variants.has(k))
        variants.set(k, {
          id: l.variant,
          title: l.title,
          units: 0,
          due: 0,
          unknown: 0,
        });
      const v = variants.get(k);
      totals.units += l.original;
      v.units += l.original;
      partition.units += l.original;
      totals.removed += Math.max(0, l.original - l.current);
      if (l.fulfilled === null) totals.unknownFulfilled++;
      else totals.fulfilled += l.fulfilled;
      if (l.due === null) {
        totals.unknown++;
        v.unknown++;
        partition.unknown++;
        continue;
      }
      totals.due += l.due;
      v.due += l.due;
      partition.due += l.due;
      if (paid) totals.paidDue += l.due;
    }
  }
  return {
    totals,
    currencies: [...currencies.values()],
    variants: [...variants.values()].sort(
      (a, b) => b.due - a.due || a.title.localeCompare(b.title),
    ),
  };
}

// The browser receives only a short-lived proof of the selected facts. Re-run
// the query and permission checks on download. Never stage a public file.
function exportProof(scope, rows, kind, expires) {
  const mac = createHmac("sha256", key)
    .update(JSON.stringify(["export", scope, kind, expires, rows]))
    .digest("base64url");
  return String(expires) + "." + mac;
}

function csvCell(raw) {
  let s = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  // Spreadsheet readers may trim Unicode whitespace before evaluating formulas.
  if (/^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(s.normalize("NFKC"))) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}

function buildExport(rows, kind, tests, begin, end, zone) {
  const table = [];
  if (kind === "supplier") {
    const stock = new Map();
    for (const row of rows)
      for (const line of row.lines) {
        if (!line.due) continue;
        for (const g of line.groups) {
          if (!g.remaining || !activeStates.has(g.state)) continue;
          const fields = [
            line.vendor || "Unknown vendor",
            line.sku || "Unknown SKU",
            new Date(g.dispatch).toISOString().slice(0, 10),
          ];
          const key = JSON.stringify(fields);
          if (!stock.has(key)) stock.set(key, { fields, units: 0 });
          stock.get(key).units += g.remaining;
        }
      }
    table.push(["Vendor", "SKU", "Dispatch UTC", "Units due"]);
    for (const { fields, units } of [...stock.values()].sort(
      (a, b) =>
        a.fields[2].localeCompare(b.fields[2]) ||
        a.fields[1].localeCompare(b.fields[1]),
    ))
      table.push([...fields, units]);
  } else if (kind === "orders") {
    table.push([
      "Order",
      "Currency",
      "Payment",
      "Cancelled",
      "SKU",
      "Original dispatch UTC",
      "Original units",
      "Current units",
      "Fulfilled units",
      "Due units",
    ]);
    for (const row of rows)
      for (const l of row.lines)
        table.push([
          row.label,
          row.currency,
          row.finance,
          row.cancelled ? "yes" : "no",
          l.sku || "Unknown SKU",
          l.originalDate,
          l.original,
          l.current,
          l.fulfilled,
          l.due,
        ]);
  } else {
    const { currencies } = facts(rows);
    table.push([
      "Currency",
      "Orders",
      "Fully paid orders",
      "Gross units",
      "Paid units due",
      "Units due",
      "Fulfilled units",
      "Cancelled orders",
      "Removed or refunded units",
      "Overdue orders",
    ]);
    for (const c of currencies) {
      const t = facts(rows.filter((r) => r.currency === c.currency)).totals;
      table.push([
        c.currency,
        t.orders,
        t.paid,
        t.units,
        t.paidDue,
        t.due,
        t.fulfilled,
        t.cancelled,
        t.removed,
        t.overdue,
      ]);
    }
  }
  return reportFile(table, kind, tests, begin, end, zone);
}

function reportFile(table, kind, tests, begin, end, zone) {
  const reportScope = tests ? "test" : "live";
  const csv =
    table
      .map((line, i) =>
        [
          ...(i
            ? [reportScope, begin, end, zone]
            : ["Scope", "Placed from", "Placed through", "Shop time zone"]),
          ...line,
        ]
          .map(csvCell)
          .join(","),
      )
      .join("\r\n") + "\r\n";
  if (Buffer.byteLength(csv) > 2 * 1024 * 1024)
    badFilter("Reduce the reporting period");
  return {
    file:
      "prestockit-" +
      kind +
      "-" +
      reportScope +
      "-" +
      begin +
      "-" +
      end +
      ".csv",
    csv,
  };
}

// Current demand only. Each retained request contributes to one reason.
// Project counts per variant before adding siblings, so one variant can
// never spend a different size's remaining allowance. No customer fields,
// delivery IDs, store URLs or alert codes leave SQLite.
function sumReasons(items) {
  const total = {};
  for (const item of items)
    for (const [key, n] of Object.entries(item.reasons))
      total[key] = (total[key] ?? 0) + n;
  return total;
}
function stockDemand(d, shop, now, items, families) {
  const status = d.one(
    `SELECT h.completed,h.state,s.dirty,
     EXISTS(SELECT 1 FROM inventory_events e WHERE e.shop=s.shop AND processed IS NULL) pending
    FROM stores s LEFT JOIN catalog_health h USING(shop) WHERE s.shop=?`,
    shop,
  );
  const fresh =
    status?.state === "ready" &&
    Number.isSafeInteger(status.completed) &&
    status.completed > 0 &&
    now >= status.completed &&
    now - status.completed <= 300000 &&
    status.dirty === 0 &&
    status.pending === 0;
  const targets = families ?? items.map((row) => row.id);
  const counts = new Map();
  if (items.length) {
    const records = d.all(
      `
  WITH stock AS (
    SELECT i.id, i.shop, i.stock, i.planonly, i.url IS NOT NULL listed,
     CASE WHEN ? THEN coalesce(nullif(i.product_gid,''),'variant:'||i.id) ELSE i.id END AS target
    FROM items i WHERE i.shop=?
  ), reasons AS (
    SELECT i.id,i.target,
      CASE WHEN b.limited=1 THEN max(0,i.stock-b.used) END allowance,
      CASE
       WHEN j.state IS NOT NULL AND
        (j.state NOT IN ('retry','queued') OR j.started<=? OR j.provider_tag IS NOT NULL) THEN 'review'
       WHEN p.enabled=0 OR h.email_enabled=0 THEN 'held'
       WHEN i.planonly=1 OR pp.id IS NOT NULL THEN 'blocked'
       WHEN NOT ? OR NOT i.listed OR typeof(i.stock)<>'integer'
         OR (b.limited=1 AND b.last_full_check>=? AND b.used<i.stock) THEN 'unknown'
       WHEN i.stock<=0 THEN 'out'
       WHEN i.stock<coalesce(p.minimum,1) THEN 'low'
       WHEN b.limited=1 AND a.stock_ticket IS NOT b.cycle AND b.used>=i.stock THEN 'spent'
       WHEN j.state IS NOT NULL OR a.attempt>0 OR (b.limited=1 AND a.stock_ticket=b.cycle) THEN 'retry'
       WHEN a.retry>? OR h.last_claim+h.gap_minutes*60000>? THEN 'pacing'
       ELSE 'checking' END AS reason
    FROM stock i JOIN alerts a USING(shop,id)
     LEFT JOIN alert_preferences p USING(shop,id)
     LEFT JOIN alert_pacing h USING(shop,id)
     LEFT JOIN alert_stock_limits b USING(shop,id)
     LEFT JOIN pending_plans pp USING(shop,id)
     LEFT JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
    WHERE target IN (SELECT value FROM json_each(?))
      AND a.sent IS NULL AND a.attempt<7 AND a.created>? AND a.created<=?
  ), buckets AS (
    SELECT target,id,reason,allowance,count(*) AS n
    FROM reasons GROUP BY target,id,reason,allowance
  )
  SELECT target,reason,sum(n) as n,
    sum(CASE WHEN reason='checking' AND allowance IS NOT NULL THEN max(0,n-allowance) ELSE 0 END) AS excess
  FROM buckets GROUP BY target,reason ORDER BY target,reason`,
      Number(Boolean(families)),
      shop,
      now - retryWindow,
      Number(fresh),
      status?.completed ?? 0,
      now,
      now,
      JSON.stringify(targets),
      now - 90 * day,
      now,
    );
    for (const { target, reason, n, excess } of records) {
      if (!counts.has(target)) counts.set(target, {});
      const result = counts.get(target);
      if (n > excess) result[reason] = n - excess;
      if (excess) result.excess = excess;
    }
  }
  for (const [index, item] of items.entries()) {
    const reasons = counts.get(targets[index]) ?? {};
    const waiting = item.waiting ?? item.requests;
    // A concurrent write between aggregate reads must not turn a
    // partial count into an apparent match or duplicate a request.
    item.reasons =
      Object.values(reasons).reduce((a, b) => a + b, 0) === waiting
        ? reasons
        : { unknown: waiting };
  }
  return { fresh, counts: sumReasons(items) };
}

// This query deliberately never selects an alert recipient or address. Count
// active requests, not unique buyers. There is no historical waitlist series.
function demandSnapshot(d, shop, rows, now, orderCoverage) {
  const byVariant = new Map();
  let unlinked = 0;
  for (const order of rows)
    for (const l of order.lines) {
      if (!l.variant) {
        unlinked++;
        continue;
      }
      if (!byVariant.has(l.variant))
        byVariant.set(l.variant, {
          title: l.title,
          due: 0,
          paidDue: 0,
          unknown: 0,
        });
      const bucket = byVariant.get(l.variant);
      if (l.due == null) {
        bucket.unknown++;
        continue;
      }
      bucket.due += l.due;
      if (order.finance === "PAID" && !order.cancelled) bucket.paidDue += l.due;
    }
  const health = d.one(
    "SELECT completed,state FROM catalog_health WHERE shop=?",
    shop,
  );
  const fresh =
    health?.state === "ready" &&
    Number.isInteger(health.completed) &&
    now >= health.completed &&
    now - health.completed <= 5 * 60000;
  const records = d.all(
    `
   WITH waiting AS (
     SELECT id,count(*) AS requests FROM alerts
     WHERE shop=? AND sent IS NULL AND attempt<7 AND created>? AND created<=?
     GROUP BY id
   ), candidates AS (
     SELECT id FROM waiting UNION SELECT value AS id FROM json_each(?)
   )
   SELECT v.id, i.product_gid, i.title, i.stock, i.url IS NOT NULL AS listed,
     c.sku,c.options,coalesce(w.requests,0) AS requests,
     (coalesce(a.enabled,1) and coalesce(h.email_enabled,1)) AS enabled
   FROM candidates v
   LEFT JOIN waiting w ON w.id=v.id
   LEFT JOIN items i ON i.id=v.id AND i.shop=?
   LEFT JOIN catalog_meta c ON c.id=v.id AND c.shop=?
   LEFT JOIN alert_preferences a ON a.id=v.id AND a.shop=?
   LEFT JOIN alert_pacing h ON h.shop=a.shop AND h.id=a.id
   ORDER BY requests DESC,v.id LIMIT 501`,
    shop,
    now - 90 * day,
    now,
    JSON.stringify([...byVariant.keys()]),
    shop,
    shop,
    shop,
  );
  const size = new Map(),
    color = new Map(),
    products = new Map();
  let active = 0,
    held = 0,
    unknownSize = 0,
    unknownColor = 0,
    unlinkedRequests = 0;
  const variants = records.slice(0, 500).map((v) => {
    const match = byVariant.get(v.id);
    const product = gid("Product", v.product_gid);
    active += v.requests;
    if (!v.enabled) held += v.requests;
    if (v.requests && product) {
      if (!products.has(product))
        products.set(product, { label: product, requests: 0 });
      products.get(product).requests += v.requests;
    } else unlinkedRequests += v.requests;
    let options = [];
    try {
      const parsed = JSON.parse(v.options);
      if (Array.isArray(parsed)) options = parsed;
    } catch {
      /* Historical rows may lack structured options. */
    }
    function tally(names, counts) {
      const option = options.find(
        (o) =>
          typeof o?.name === "string" &&
          names.includes(o.name.trim().toLowerCase()),
      );
      const value =
        typeof option?.value === "string"
          ? option.value.normalize("NFKC").trim()
          : null;
      if (!value) return null;
      const key = value.toLowerCase();
      if (v.requests) {
        if (!counts.has(key)) counts.set(key, { label: value, requests: 0 });
        counts.get(key).requests += v.requests;
      }
      return value;
    }
    const s = tally(["size"], size),
      c = tally(["color", "colour"], color);
    if (!s) unknownSize += v.requests;
    if (!c) unknownColor += v.requests;
    return {
      id: v.id,
      title: v.title || match?.title || "Retired variant",
      product,
      sku: v.sku,
      size: s,
      color: c,
      requests: v.requests,
      held: !v.enabled,
      stock: fresh && v.listed ? v.stock : null,
      due: match?.due ?? 0,
      paidDue: match?.paidDue ?? 0,
      unknown: match?.unknown ?? 0,
    };
  });
  function rank(map) {
    return [...map.values()]
      .sort((a, b) => b.requests - a.requests || a.label.localeCompare(b.label))
      .slice(0, 10);
  }
  return {
    active,
    held,
    variants,
    supply: stockDemand(d, shop, now, variants),
    sizes: rank(size),
    colors: rank(color),
    products: rank(products),
    unlinked,
    unknownSize,
    unknownColor,
    unlinkedRequests,
    current: now,
    synced: health?.completed ?? null,
    fresh,
    limited: records.length > 500,
    orderCoverage,
  };
}

// Keep original payment evidence in this request only, outside the returned
// order objects. Shopify's current post-discount pre-tax line price already
// excludes removed and refunded units. Never subtract a line refund twice.
function money(bag, currency, places) {
  const value = bag?.presentmentMoney;
  if (
    !value ||
    value.currencyCode !== currency ||
    typeof value.amount !== "string" ||
    !/^\d{1,25}(?:\.\d{1,12})?$/.test(value.amount)
  )
    return null;
  const [whole, fraction = ""] = value.amount.split(".");
  if (/[1-9]/.test(fraction.slice(places))) return null;
  return BigInt(whole + fraction.slice(0, places).padEnd(places, "0"));
}
function formatMoney(value, places) {
  const raw = value.toString().padStart(places + 1, "0");
  return places ? raw.slice(0, -places) + "." + raw.slice(-places) : raw;
}
// Option trends count gross purchased units against one current option map.
// Never infer past waitlist counts from retained requests or compare today
// with a full calendar day. Local midnight can move during DST transitions.
function compareOptions(
  rows,
  snapshot,
  { begin, end, today, start, selected },
) {
  const stopDate = end === today ? today : addDays(end, 1);
  const previous = addDays(stopDate, -14),
    recent = addDays(stopDate, -7);
  if (begin > previous) return { reason: "window" };
  if (selected) return { reason: "filters" };
  if (!snapshot.orderCoverage || snapshot.limited || snapshot.unlinked)
    return { reason: "coverage" };
  if (!snapshot.fresh) return { reason: "catalog" };
  const options = new Map(snapshot.variants.map((v) => [v.id, v]));
  const aggregates = { size: new Map(), color: new Map() };
  const first = start(previous),
    mid = start(recent),
    stop = start(stopDate);
  const totals = [0, 0];
  for (const row of rows) {
    if (row.placed < first || row.placed >= stop) continue;
    const period = row.placed < mid ? 0 : 1;
    for (const line of row.lines) {
      const option = options.get(line.variant);
      totals[period] += line.original;
      for (const name of ["size", "color"]) {
        const group = aggregates[name],
          value = option?.[name] || null;
        const key = value?.toLowerCase() ?? null;
        if (!group.has(key)) group.set(key, { label: value, units: [0, 0] });
        group.get(key).units[period] += line.original;
      }
    }
  }
  function compare(group) {
    const missing = group.get(null)?.units ?? [0, 0];
    group.delete(null);
    const top = [...group.values()].sort(
      (a, b) =>
        b.units[1] - a.units[1] ||
        b.units[0] - a.units[0] ||
        a.label.localeCompare(b.label),
    );
    return {
      missing,
      values: top.slice(0, 20),
      omitted: Math.max(0, top.length - 20),
    };
  }
  return {
    previous,
    previousEnd: addDays(recent, -1),
    recent,
    recentEnd: addDays(stopDate, -1),
    totals,
    sizes: compare(aggregates.size),
    colors: compare(aggregates.color),
  };
}

// The planner has no authorized order-to-alert match and no inbound supply
// ledger. Neither an unanswered alert nor filtered due units imply a purchase.
function planningEvidence(rows, snapshot, evidence, scope) {
  return {
    lost: { reason: "unmatched_requests" },
    restock: { reason: "supply_unverified" },
    forecast: unitForecast(rows, snapshot, evidence, scope),
  };
}

// Retrospective, shop-local gross units. Require observations every day rather
// than treating missing days as zero demand. Each rolling prediction can only
// use units from earlier dates. Never use paid status or later cancellations to
// select the historical sample, and never expose order IDs in its projection.
function unitForecast(
  rows,
  snapshot,
  evidence,
  { today, begin, end, start, local, installed, filtered },
) {
  const first = addDays(today, -28),
    last = addDays(today, -1);
  if (filtered) return { reason: "filters" };
  if (begin > first || end < last) return { reason: "window" };
  if (!snapshot.orderCoverage || snapshot.limited || snapshot.unlinked)
    return { reason: "coverage" };
  if (!snapshot.fresh) return { reason: "catalog" };
  if (
    !Number.isSafeInteger(installed) ||
    installed <= 0 ||
    installed > start(first)
  )
    return { reason: "installation" };
  const dates = Array.from({ length: 28 }, (_, i) => addDays(first, i));
  const days = new Map(dates.map((date) => [date, 0]));
  const currencies = new Set();
  for (const row of rows) {
    const date = local(row.placed);
    if (!days.has(date)) continue;
    if (!/^[A-Z]{3}$/.test(row.currency || "")) return { reason: "currency" };
    currencies.add(row.currency);
    if (currencies.size > 1) return { reason: "currency" };
    if (evidence.get(row.id)?.unedited !== true) return { reason: "edits" };
    for (const line of row.lines) {
      if (!Number.isSafeInteger(line.original) || line.original < 1)
        return { reason: "coverage" };
      const total = days.get(date) + line.original;
      if (total > Number.MAX_SAFE_INTEGER / 28) return { reason: "coverage" };
      days.set(date, total);
    }
  }
  const units = [...days.values()];
  const observed = units.filter((v) => v > 0).length;
  if (observed !== 28) return { reason: "sparse", observed };
  // Forecast a target date from the two prior occurrences of its weekday.
  // Both holdouts and tomorrow use the identical rule, rounded down to units.
  const predict = (i) => Math.floor((units[i - 7] + units[i - 14]) / 2);
  const holdouts = [14, 21].map((offset) => {
    let error = 0,
      baseline = 0;
    for (let i = offset; i < offset + 7; i++) {
      error += Math.abs(predict(i) - units[i]);
      baseline += Math.abs(units[i - 7] - units[i]);
    }
    return { from: dates[offset], to: dates[offset + 6], error, baseline };
  });
  const history = { first, last, currency: [...currencies][0], holdouts };
  if (holdouts.some((w) => w.error >= w.baseline))
    return { ...history, reason: "baseline" };
  // Index 28 is the incomplete shop day. Index 29 is the next full day.
  return {
    ...history,
    target: addDays(today, 1),
    units: predict(29),
    inputs: [15, 22].map((i) => ({ date: dates[i], units: units[i] })),
  };
}

function insightFor(order, items, row) {
  const currency = row.currency;
  if (!/^[A-Z]{3}$/.test(currency)) return {};
  const places = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits;
  const original = money(order.originalTotalPriceSet, currency, places);
  const collected = money(order.totalReceivedSet, currency, places);
  const paid =
    original !== null &&
    original > 0n &&
    collected !== null &&
    collected >= original;
  let value = 0n;
  const eligible =
    paid &&
    ["PAID", "PARTIALLY_REFUNDED"].includes(row.finance) &&
    !row.cancelled;
  if (!eligible) return { paid, places };
  // Do not assign a flat credit or order-wide adjustment to individual SKUs.
  // Exclude ambiguous partial refunds, order edits and non-final payments.
  if (order.edited || !order.fullyPaid) return { paid, places };
  if (row.finance === "PARTIALLY_REFUNDED") {
    const actual = money(order.totalRefundedSet, currency, places);
    if (!actual) return { paid, places };
    let linked = 0n;
    for (const l of row.lines) {
      if (!Array.isArray(l.refunds)) return { paid, places };
      for (const refund of l.refunds) {
        const amount = money(
          {
            presentmentMoney: {
              currencyCode: refund.currency,
              amount: refund.amount,
            },
          },
          currency,
          places,
        );
        if (amount === null) return { paid, places };
        linked += amount;
      }
    }
    if (actual !== linked) return { paid, places };
  }
  for (const item of items.values()) {
    const amount = money(
      item.priceAfterAllDiscountsBeforeTaxesSet,
      currency,
      places,
    );
    if (amount === null || (item.currentQuantity === 0 && amount !== 0n))
      return { paid, places };
    value += amount;
  }
  if (value > collected) return { paid, places };
  return { paid, places, value };
}
function insights(rows, evidence, now, filtered, partial) {
  const currencies = new Map();
  let paidMature = 0,
    cancelledEarly = 0,
    partialReductions = 0;
  for (const row of rows) {
    const { paid, places, value } = evidence.get(row.id) ?? {};
    const key = row.currency || "Unknown";
    if (!currencies.has(key))
      currencies.set(key, {
        currency: key,
        places,
        net: 0n,
        included: 0,
        excluded: 0,
      });
    const group = currencies.get(key);
    if (value != null) {
      group.included++;
      group.net += value;
    } else group.excluded++;
    if (!paid || !row.placed || now - row.placed < 7 * day) continue;
    paidMature++;
    if (
      row.cancelled &&
      row.cancelled >= row.placed &&
      row.cancelled < row.placed + 7 * day
    )
      cancelledEarly++;
    if (
      !row.cancelled &&
      row.lines.some((l) => l.current < l.original) &&
      row.lines.some((l) => l.current > 0)
    )
      partialReductions++;
  }
  const rate =
    paidMature && !partial && !filtered
      ? ((100 * cancelledEarly) / paidMature).toFixed(1)
      : null;
  return {
    byCurrency: [...currencies.values()].map(
      ({ currency, places, net, included, excluded }) => ({
        currency,
        amount: included ? formatMoney(net, places) : null,
        included,
        excluded,
      }),
    ),
    paidMature,
    cancelledEarly,
    partialReductions,
    rate,
    filtered,
    partial,
    excluded: rows.length - paidMature,
  };
}

// actor, now and fulfillment are trusted server options, not browser filters.
// These are retained registration cohorts. An alert is updated in place on
// renewal and removed on withdrawal. It can never be a lifetime signup ledger.
const waitlistFilters = z.strictObject({
  view: z.literal("waitlist"),
  actor: z.string().min(1).max(100),
  fulfillment: z.boolean().optional(),
  now: z.number().int().optional(),
  q: z.string().trim().max(80).default(""),
  period: z.enum(["active", "seven", "thirty", "week", "month", "watch"]),
  watch: z
    .strictObject({
      by: z.enum(["product", "variant"]),
      minimum: z.number().int().min(1).max(999999),
      only: z.boolean(),
    })
    .optional(),
  proof: z
    .string()
    .regex(/^\d{13}\.[A-Za-z0-9_-]{43}$/)
    .optional(),
});

function calendarDates(period, today, compare) {
  let from,
    to = today,
    previousFrom;
  if (period === "week") {
    const monday = addDays(today, -((new Date(today).getUTCDay() + 6) % 7));
    from = addDays(monday, -7);
    to = addDays(monday, -1);
    if (compare) previousFrom = addDays(from, -7);
  } else if (period === "month") {
    const monthStart = (s) => s.slice(0, 8) + "01";
    to = addDays(monthStart(today), -1);
    from = monthStart(to);
    if (compare) previousFrom = monthStart(addDays(from, -1));
  } else if (period !== "active")
    from = addDays(today, period === "seven" ? -6 : -29);
  return {
    from,
    to,
    previousFrom,
    previousTo: previousFrom ? addDays(from, -1) : undefined,
  };
}

function optionLabel(raw) {
  try {
    const options = JSON.parse(raw);
    if (Array.isArray(options))
      return options
        .filter(
          (o) => typeof o?.name === "string" && typeof o?.value === "string",
        )
        .map((o) => o.name + " " + o.value)
        .join(" · ");
  } catch {
    /* Older catalog snapshots may not have structured variant options. */
  }
  return "";
}

// Open demand spans the full retention window. Weekly signups count a
// separate cohort, including retained closed requests on the same products.
function watchResult(records, watch, dates, zone, installed, first, begin) {
  const current = Boolean(installed && installed <= first);
  const compare = Boolean(
    dates.previousFrom && installed && installed <= begin,
  );
  const rows = records.map((record) => {
    const product = gid("Product", record.product_gid);
    const variant = watch.by === "variant" || !product;
    return {
      product,
      handle: record.handle,
      ...(variant
        ? {
            id: record.id,
            title: record.title || "Retired variant",
            sku: record.sku,
            options: optionLabel(record.options),
          }
        : {}),
      waiting: record.waiting,
      highlighted: record.waiting >= watch.minimum,
      ...(current ? { requests: record.requests } : {}),
      ...(compare
        ? {
            previous: record.previous,
            change: record.requests - record.previous,
          }
        : {}),
    };
  });
  return {
    watch,
    rows,
    zone,
    from: dates.from,
    to: dates.to,
    ...(compare
      ? { previousFrom: dates.previousFrom, previousTo: dates.previousTo }
      : {}),
    comparison: compare
      ? "available"
      : dates.previousFrom
        ? "installation"
        : "disabled",
    installationGap: !current,
    totals: {
      waiting: rows.reduce((sum, r) => sum + r.waiting, 0),
      highlighted: rows.filter((r) => r.highlighted).length,
    },
  };
}
function watchFile(result, updated) {
  const { watch, rows, zone, from, to, previousFrom, previousTo } = result;
  const columns = [
    "As of UTC",
    "Shop time zone",
    "Group",
    "Minimum open",
    "Minimum only",
    "Meets minimum",
    "Product ID",
    "Product handle",
    "Variant ID",
    "Variant",
    "SKU",
    "Options",
    "Open requests",
    "From",
    "Through",
    "Signup coverage",
    "Retained signups",
  ];
  if (previousFrom)
    columns.push(
      "Previous from",
      "Previous through",
      "Previous retained signups",
      "Change",
    );
  const lines = [columns];
  const asOf = new Date(updated).toISOString();
  for (const r of rows) {
    const values = [
      asOf,
      zone,
      watch.by,
      watch.minimum,
      watch.only ? "Yes" : "No",
      r.highlighted ? "Yes" : "No",
      r.product,
      r.handle,
      r.id,
      r.title,
      r.sku,
      r.options,
      r.waiting,
      from,
      to,
      result.installationGap ? "Unavailable" : "Retained only",
      r.requests,
    ];
    if (previousFrom)
      values.push(previousFrom, previousTo, r.previous, r.change);
    lines.push(values);
  }
  return waitlistCsv(lines, "watch-" + watch.by + "-" + to);
}
function waitlistFile(result) {
  const { from, to, previousFrom, previousTo, zone, products } = result;
  const columns = [
    "Report",
    "From",
    "Through",
    "Shop time zone",
    "History",
    "Product ID",
    "Product handle",
    "Variant ID",
    "Variant",
    "SKU",
    "Options",
    "Requests",
    "Waiting now",
    "Provider accepted",
    "Final failure",
  ];
  if (previousFrom)
    columns.push("Previous from", "Previous through", "Previous requests");
  const lines = [columns];
  for (const p of products)
    for (const v of p.variants) {
      const line = [
        from ? "Retained signups" : "Open requests",
        from || "",
        to,
        zone,
        "Partial · retained records only",
        p.id,
        p.handle,
        v.id,
        v.title,
        v.sku,
        v.options,
        v.requests,
        v.waiting,
        v.accepted,
        v.failed,
      ];
      if (previousFrom) line.push(previousFrom, previousTo, v.previous);
      lines.push(line);
    }
  return waitlistCsv(lines, (from || "open") + "-" + to);
}
function waitlistCsv(lines, name) {
  // Signed numeric deltas are calculated here. Catalog text still requires
  // spreadsheet formula escaping, including labels beginning with a minus.
  const cell = (value) =>
    Number.isSafeInteger(value) ? '"' + value + '"' : csvCell(value);
  const csv =
    lines.map((line) => line.map(cell).join(",")).join("\r\n") + "\r\n";
  if (Buffer.byteLength(csv) > 2 * 1024 * 1024)
    badFilter("Narrow your product search");
  return {
    file: "prestockit-waitlist-" + name + ".csv",
    csv,
  };
}

// Legacy stores may predate the local installation clock. Never expand a
// known local window or write Shopify's date into the uninstall guard.
function reportStart(local, installation) {
  const created = Date.parse(installation?.createdAt);
  const first = Number.isSafeInteger(local) && local > 0 ? local : 0;
  return Math.max(first, Number.isFinite(created) ? created : 0) || null;
}

async function waitlistReport(
  d,
  shop,
  g,
  options,
  { exportReports, demandPlanner },
) {
  const {
    period,
    actor,
    q,
    proof,
    watch,
    now = Date.now(),
  } = waitlistFilters.parse(options);
  if ((period === "watch") !== Boolean(watch))
    badFilter("Choose the watchboard and its filters together");
  const expires = proof ? Number(proof.split(".")[0]) : now + 300000;
  if (proof && (exportReports !== true || expires <= now))
    badFilter("Refresh before downloading");
  const {
    shop: { ianaTimezone: zone },
    currentAppInstallation,
  } = await g(reportQueries.zone, {});
  if (!zone) badFilter("Shop time zone unavailable");
  const { local, start } = dateInZone(zone);
  const dates = calendarDates(
    watch ? "week" : period,
    local(now),
    demandPlanner === true,
  );
  const { from, to, previousFrom } = dates;
  const first = from ? start(from) : now - 90 * day + 1;
  const begin = previousFrom ? start(previousFrom) : first;
  const stop = Math.min(now + 1, start(addDays(to, 1)));
  const install = d.one(
    "select generation,installed from installations where shop=?",
    shop,
  );
  if (!install?.generation) badFilter("No installation");
  const installed = reportStart(install.installed, currentAppInstallation);
  // Search includes siblings except in the variant watchboard. Group and
  // apply the minimum before limiting so every visible total is exhaustive.
  // Only aggregate states and catalog fields cross the database boundary.
  const openFrom = now - 90 * day + 1;
  const select = watch
    ? `SELECT c.family, MIN(c.product_gid) product_gid, MIN(c.handle) handle,
      MIN(c.id) id,MIN(c.title) title,MIN(c.sku) sku,MIN(c.options) options,
      sum(a.waiting) waiting,sum(a.requests) requests,sum(a.previous) previous
     FROM matches JOIN catalog c USING(family) LEFT JOIN cohort a USING(id)
     GROUP BY c.family HAVING sum(a.waiting)>=?
     ORDER BY waiting DESC,c.family`
    : `SELECT c.*,a.requests,a.waiting,a.accepted,a.failed,a.previous
     FROM matches JOIN catalog c USING(family) LEFT JOIN cohort a USING(id)`;
  const records = d.all(
    `
 WITH cohort AS (
  SELECT id, count(*) FILTER(WHERE created>=? AND created<?) AS requests,
   count(*) FILTER(WHERE created>=? AND sent IS NULL AND attempt<7) AS waiting,
   count(*) FILTER(WHERE created>=? AND sent IS NOT NULL) AS accepted,
   count(*) FILTER(WHERE created>=? AND sent IS NULL AND attempt>=7) AS failed,
   count(*) FILTER(WHERE created>=? AND created<?) AS previous
  FROM alerts
  WHERE shop=? AND created>=? AND created<?
    AND ((sent IS NULL AND attempt<7 AND created>?)
       OR (? AND ((sent IS NOT NULL AND sent>? AND sent<=?)
          OR (sent IS NULL AND attempt>=7 AND failed_at>? AND failed_at<=?))))
  GROUP BY id
 ), catalog AS (
  SELECT i.id,i.title,i.product_gid,c.handle,c.sku,c.options,
   CASE WHEN ? THEN 'variant:'||i.id ELSE coalesce(nullif(i.product_gid,''),'variant:'||i.id) END AS family
  FROM items i LEFT JOIN catalog_meta c ON i.shop=c.shop AND i.id=c.id
  WHERE i.shop=?
 ), candidates AS (
  SELECT DISTINCT family FROM catalog JOIN cohort USING(id)
 ), matches AS (
  SELECT DISTINCT family FROM catalog JOIN candidates USING(family)
  WHERE instr(lower(coalesce(title,'')||' '||coalesce(handle,'')||' '||coalesce(sku,'')||' '||id),lower(?))>0
 )
 ${select} LIMIT 2001`,
    first,
    stop,
    watch ? openFrom : first,
    first,
    first,
    begin,
    first,
    shop,
    watch ? openFrom : begin,
    watch ? now + 1 : stop,
    now - 90 * day,
    Number(period !== "active"),
    now - 30 * day,
    now,
    now - 30 * day,
    now,
    Number(watch?.by === "variant"),
    shop,
    q,
    ...(watch ? [watch.only ? watch.minimum : 1] : []),
  );
  // Do not display truncated totals or issue an export for partial families.
  if (records.length > 2000) {
    if (proof) badFilter("Report changed since preview");
    return { overflow: true };
  }
  const result = watch
    ? watchResult(records, watch, dates, zone, installed, first, begin)
    : waitlistGroups(records, dates, zone, period, begin, now, installed);
  if (watch) {
    result.supply = stockDemand(
      d,
      shop,
      now,
      result.rows,
      watch.by === "product" ? records.map((r) => r.family) : undefined,
    );
  } else if (period === "active") {
    result.supply = stockDemand(
      d,
      shop,
      now,
      result.products.flatMap((p) => p.variants),
    );
    for (const p of result.products) p.reasons = sumReasons(p.variants);
  }
  const allowed =
    exportReports === true &&
    (watch ? result.rows : result.products).length > 0;
  const token = allowed
    ? exportProof(
        [shop, install.generation, actor, q, period, watch],
        result,
        "waitlist",
        expires,
      )
    : undefined;
  if (proof) {
    if (!token || !timingSafeEqual(Buffer.from(proof), Buffer.from(token)))
      badFilter("Report changed since preview");
    return watch ? watchFile(result, expires - 300000) : waitlistFile(result);
  }
  return { ...result, refreshed: now, proof: token };
}

function waitlistGroups(records, dates, zone, period, begin, now, installed) {
  const { previousFrom } = dates;
  const empty = () => ({
    requests: 0,
    waiting: 0,
    accepted: 0,
    failed: 0,
    ...(previousFrom ? { previous: 0 } : {}),
  });
  const totals = empty(),
    families = new Map();
  for (const item of records) {
    if (!families.has(item.family))
      families.set(item.family, {
        id: gid("Product", item.product_gid),
        handle: item.handle,
        variants: [],
        ...empty(),
      });
    const group = families.get(item.family);
    const variant = {
      id: item.id,
      title: item.title || "Retired variant",
      sku: item.sku,
      options: optionLabel(item.options),
    };
    for (const key of Object.keys(totals)) {
      variant[key] = item[key] ?? 0;
      group[key] += variant[key];
      totals[key] += variant[key];
    }
    group.variants.push(variant);
  }
  const byCount = (a, b) =>
    b.requests - a.requests || String(a.id).localeCompare(String(b.id));
  const products = Array.from(families.values());
  for (const p of products) p.variants.sort(byCount);
  products.sort(
    (a, b) => byCount(a, b) || byCount(a.variants[0], b.variants[0]),
  );
  return {
    ...dates,
    zone,
    totals,
    products,
    retentionGap: period !== "active" && begin <= now - 30 * day,
    installationGap: !installed || installed > begin,
  };
}

const registrationFilters = z.strictObject({
  view: z.literal("registrations"),
  actor: z.string().trim().min(1).max(100),
  fulfillment: z.boolean().optional(),
  now: z.int().optional(),
  period: z.enum(["retained", "seven", "thirty", "week", "month"]),
  state: z.enum(["all", "open", "accepted", "failed"]),
  proof: z
    .string()
    .regex(/^\d{13}\.[A-Za-z0-9_-]{43}$/)
    .optional(),
});

// Labels apply only to this result. Rank groups by the visible contents,
// not by catalog ID. Even unusually named variants never enter the output.
function registrationGroup(index) {
  let suffix = "";
  do {
    suffix = String.fromCharCode(65 + (index % 26)) + suffix;
    index = Math.floor(index / 26) - 1;
  } while (index >= 0);
  return "Group " + suffix;
}
async function registrationReport(d, shop, g, options) {
  const {
    actor,
    period,
    state,
    proof,
    now: requested = Date.now(),
  } = registrationFilters.parse(options);
  const started = Date.now();
  const expires = proof ? Number(proof.split(".")[0]) : requested + 300000;
  if (expires <= requested) badFilter("Refresh before downloading");
  const installation = d.one(
    "SELECT generation FROM installations WHERE shop=?",
    shop,
  );
  if (!installation?.generation) badFilter("No installation");
  const {
    shop: { ianaTimezone: zone },
  } = await g(reportQueries.zone, {});
  if (!zone) badFilter("Shop time zone unavailable");
  if (
    d.one("SELECT generation FROM installations WHERE shop=?", shop)
      ?.generation !== installation.generation
  )
    badFilter("Installation changed");
  const { local, start } = dateInZone(zone);
  const now = requested + Math.max(0, Date.now() - started);
  if (expires <= now) badFilter("Refresh before downloading");
  const { from, to } = calendarDates(
    period === "retained" ? "active" : period,
    local(now),
    false,
  );
  const begin = from ? start(from) : 1,
    stop = Math.min(now + 1, start(addDays(to, 1)));
  // No customer, token, language, catalog or delivery joins. Only a result-
  // local group number crosses SQLite. Apply the same exact 90/30-day
  // windows as expireRecords even before the cleanup worker next runs.
  const records = d.all(
    `
   WITH retained AS (
    SELECT id,created,
      CASE WHEN sent IS NOT NULL THEN 'accepted'
           WHEN attempt>=7 THEN 'failed' ELSE 'open' END AS state,
      CASE WHEN sent IS NOT NULL THEN sent+?
           WHEN attempt>=7 THEN failed_at+? ELSE created+? END AS expiry
    FROM alerts
    WHERE shop=? AND typeof(created)='integer' AND created>=? AND created<?
      AND ((sent IS NOT NULL AND typeof(sent)='integer' AND sent BETWEEN created AND ? AND sent>?)
       OR (sent IS NULL AND attempt>=7 AND typeof(failed_at)='integer' AND failed_at BETWEEN created AND ? AND failed_at>?)
       OR (sent IS NULL AND attempt<7 AND created>?))
   ), bounded AS MATERIALIZED (
    SELECT id,state,created,expiry FROM retained
    WHERE (?='all' OR state=?) LIMIT 2001
   )
   SELECT dense_rank() OVER (ORDER BY id) AS bucket,state,created,expiry
   FROM bounded ORDER BY id,created,expiry,state`,
    30 * day,
    30 * day,
    90 * day,
    shop,
    begin,
    stop,
    now,
    now - 30 * day,
    now,
    now - 30 * day,
    now - 90 * day,
    state,
    state,
  );
  if (records.length > 2000) {
    if (proof) badFilter("Report changed since preview");
    return { overflow: true };
  }
  const totals = { open: 0, accepted: 0, failed: 0 },
    groups = new Map();
  for (const r of records) {
    if (!groups.has(r.bucket)) groups.set(r.bucket, []);
    const status = {
      open: "Open",
      accepted: "Provider accepted",
      failed: "Final failure",
    }[r.state];
    groups.get(r.bucket).push([status, local(r.created), local(r.expiry)]);
    totals[r.state]++;
  }
  const rows = [...groups.values()]
    .map((items) => {
      items.sort(
        (a, b) =>
          a[1].localeCompare(b[1]) ||
          a[0].localeCompare(b[0]) ||
          a[2].localeCompare(b[2]),
      );
      return { items, label: JSON.stringify(items) };
    })
    .sort(
      (a, b) =>
        b.items.length - a.items.length || a.label.localeCompare(b.label),
    )
    .flatMap(({ items }, i) =>
      items.map((item) => [registrationGroup(i), ...item]),
    );
  const columns = [
    "Variant group",
    "Registration status",
    "Signup day",
    "Scheduled expiry day",
  ];
  const scope = [
    shop,
    installation.generation,
    actor,
    period,
    state,
    zone,
    from,
    to,
    columns,
  ];
  const token = rows.length
    ? exportProof(scope, [records, rows], "registrations", expires)
    : undefined;
  if (proof) {
    if (!token || !timingSafeEqual(Buffer.from(token), Buffer.from(proof)))
      badFilter("Report changed since preview");
    const csv =
      [columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") +
      "\r\n";
    return { csv, file: "prestockit-registration-days.csv" };
  }
  return { columns, rows, zone, from, to, totals, proof: token };
}

// A planning worksheet uses all report pages, never the 25 orders
// currently visible. It cannot release a hold or create a fulfillment.
const batchFilters = z.strictObject({
  view: z.literal("batches"),
  actor: z.string().min(1).max(100),
  fulfillment: z.literal(true),
  now: z.number().int().optional(),
  tests: z.boolean().default(false),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  proof: z.string().min(1).max(90).optional(),
  selection: z
    .string()
    .min(1)
    .max(1000)
    .regex(/^[01]*1[01]*$/)
    .optional(),
  selectionProof: z
    .string()
    .regex(/^\d{13}\.[A-Za-z0-9_-]{43}$/)
    .optional(),
});

// One bit per row keeps a 1,000-row selection under the admin request
// limit. Positions and quantities always come from the verified worksheet.
function selectedPreparation(
  groups,
  preparation,
  coverage,
  tests,
  scope,
  proof,
  { selection, selectionProof },
) {
  if (!preparation?.length || selection.length !== preparation.length)
    badFilter("Invalid worksheet selection");
  const chosen = preparation.filter((_, i) => selection[i] === "1");
  const expires = Number(proof.split(".")[0]);
  const expected = exportProof(
    [scope, proof],
    selection,
    "preparation",
    expires,
  );
  if (selectionProof) {
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(selectionProof)))
      badFilter("Review the selected lines again");
    return reportFile(
      [
        [
          "Planned release UTC",
          "Variant",
          "Worksheet order",
          "Preorder line",
          "Paid scheduled units",
        ],
        ...chosen.map(({ batch, ref, line, units }) => [
          groups[batch].release,
          "Variant " + groups[batch].variant,
          "W" + ref,
          line,
          units,
        ]),
      ],
      "preparation",
      tests,
      coverage.from,
      coverage.to,
      coverage.zone,
    );
  }
  function count(items) {
    return {
      orders: new Set(items.map((r) => r.ref)).size,
      lines: new Set(items.map((r) => r.ref + "/" + r.line)).size,
      units: items.reduce((n, r) => n + r.units, 0),
    };
  }
  const byDay = new Map();
  for (const item of chosen) {
    const { release } = groups[item.batch];
    if (!byDay.has(release)) byDay.set(release, []);
    byDay.get(release).push(item);
  }
  return {
    selectionProof: expected,
    totals: count(chosen),
    days: [...byDay].map(([release, items]) => ({ release, ...count(items) })),
  };
}

function batchWorksheet(rows, coverage, tests, scope, eligible, proof, picks) {
  const assignments = new Map();
  const batches = new Map(),
    exceptions = [];
  const totals = { scheduled: 0, due: 0, unknown: 0, review: 0 };
  for (const { id, label, adminUrl, cancelled, finance, lines } of rows) {
    if (cancelled) continue;
    const order = { id, label, adminUrl };
    for (const [
      position,
      { variant, title, due, fulfilled, groups, originalDate },
    ] of lines.entries()) {
      if (due === 0) continue;
      function review(reason, units = due) {
        exceptions.push({ order, variant, title, reason, units });
        if (units === null) totals.unknown++;
        else totals.review += units;
      }
      if (due === null) {
        review("quantity");
        continue;
      }
      totals.due += due;
      if (fulfilled === null) {
        review("history");
        continue;
      }
      if (!variant) {
        review("variant");
        continue;
      }
      if (finance !== "PAID") {
        review("payment");
        continue;
      }
      if (!originalDate) {
        review("promise");
        continue;
      }
      for (const group of groups) {
        const { remaining, dispatch, state } = group;
        if (!remaining) continue;
        if (state !== "SCHEDULED") {
          review(
            state === "ON_HOLD"
              ? "hold"
              : state === "OPEN"
                ? "open"
                : "in_progress",
            remaining,
          );
          continue;
        }
        if (dispatch === null) {
          review("date", remaining);
          continue;
        }
        // Shopify's actual scheduled release may have moved since checkout.
        // Match the order detail dates in UTC, not the original plan name.
        const release = new Date(dispatch).toISOString().slice(0, 10);
        const key = release + "/" + variant;
        if (!batches.has(key))
          batches.set(key, {
            release,
            variant,
            title,
            units: 0,
            orders: new Map(),
          });
        const batch = batches.get(key);
        if (!batch.orders.has(id)) batch.orders.set(id, { ...order, units: 0 });
        const target = batch.orders.get(id);
        target.units += remaining;
        // Recombine scheduled splits for the same preorder line on this
        // UTC day. Two lines of the same variant are still independent.
        if (eligible) {
          if (!assignments.has(target)) assignments.set(target, new Map());
          const items = assignments.get(target);
          items.set(position + 1, (items.get(position + 1) ?? 0) + remaining);
        }
        batch.units += remaining;
        totals.scheduled += remaining;
      }
    }
  }
  // Bound both the browser preview and the export, without silently
  // dropping individual links or a partial day.
  const groups = [...batches.values()]
    .map((b) => ({ ...b, orders: [...b.orders.values()] }))
    .sort(
      (a, b) =>
        a.release.localeCompare(b.release) ||
        a.variant.localeCompare(b.variant),
    );
  if (groups.reduce((n, g) => n + g.orders.length, exceptions.length) > 1000)
    badFilter("Reduce the batch reporting period");
  const canDownload = eligible && groups.length > 0 && !exceptions.length;
  let preparation;
  if (canDownload) {
    const refs = new Map();
    const candidates = groups.flatMap((group, batch) =>
      group.orders.flatMap((target, order) => {
        if (!refs.has(target.id)) refs.set(target.id, refs.size + 1);
        return [...assignments.get(target)].map(([line, units]) => ({
          batch,
          order,
          ref: refs.get(target.id),
          line,
          units,
        }));
      }),
    );
    if (
      candidates.length <= 1000 &&
      candidates.every(
        (item) => Number.isSafeInteger(item.units) && item.units > 0,
      )
    )
      preparation = candidates;
  }
  const signature = (until) => exportProof(scope, rows, "batches", until);
  if (proof) {
    const expected = signature(Number(proof.split(".")[0]));
    if (
      !canDownload ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(proof))
    )
      badFilter("Refresh the batch worksheet before downloading");
    if (picks.selection)
      return selectedPreparation(
        groups,
        preparation,
        coverage,
        tests,
        scope,
        proof,
        picks,
      );
    return reportFile(
      [
        [
          "Planned release UTC",
          "Variant ID",
          "Product at checkout",
          "Orders in batch",
          "Paid scheduled units",
        ],
        ...groups.map((g) => [
          g.release,
          g.variant,
          g.title,
          g.orders.length,
          g.units,
        ]),
      ],
      "batches",
      tests,
      coverage.from,
      coverage.to,
      coverage.zone,
    );
  }
  return {
    coverage,
    tests,
    totals,
    groups,
    exceptions,
    preparation,
    proof: canDownload ? signature(coverage.refreshed + 5 * 60_000) : undefined,
  };
}

const periodFilters = z.strictObject({
  view: z.literal("periods"),
  period: z.enum(["week", "month"]),
  actor: z.string().min(1).max(100),
  now: z.number().int().optional(),
  tests: z.boolean().default(false),
  fulfillment: z.boolean().optional(),
});

// read_orders covers a rolling 60 days. Keep the query strictly inside
// that window through the scan deadline. A partial local day is never
// counted as a full day, even when the shop changes UTC offset.
// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order
function periodWindow(period, now, installed, zone, local, start) {
  const dates = calendarDates(period, local(now), true);
  const history = now - 60 * day + 60_000;
  const known = Number.isSafeInteger(installed) && installed > 0;
  const cutoff = known ? Math.max(installed, history) : history;
  const first = local(cutoff);
  const earliest = start(first) < cutoff ? addDays(first, 1) : first;
  const reason = !known
    ? "unknown_install"
    : earliest <= dates.previousFrom
      ? null
      : installed > history
        ? "installation"
        : "history";
  // Skip the entire comparison period if any of its days are missing.
  const observedFrom =
    earliest > dates.to ? null : earliest > dates.from ? earliest : dates.from;
  return { period, zone, refreshed: now, ...dates, reason, observedFrom };
}

// Group only the variants present on verified PreStockIt lines. The catalog
// supplies stable product IDs, never a guess from an order title or SKU.
function periodProducts(d, shop, current, previous, complete) {
  const ids = new Set();
  for (const row of [...current, ...(previous || [])])
    for (const line of row.lines) if (line.variant) ids.add(line.variant);
  const mappings = new Map();
  if (ids.size)
    for (const row of d.all(
      `SELECT i.id,i.product_gid,c.handle FROM json_each(?) AS v
       JOIN items i ON i.shop=? AND i.id=v.value
       LEFT JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id`,
      JSON.stringify([...ids]),
      shop,
    )) {
      const product = gid("Product", row.product_gid);
      if (product && /^[1-9]\d{0,23}$/.test(product))
        mappings.set(row.id, { id: product, handle: row.handle });
    }
  const families = new Map();
  function collect(orders, period) {
    let unmatched = 0;
    for (const order of orders) {
      const groups = new Map();
      for (const line of order.lines) {
        const product = mappings.get(line.variant);
        if (!product) {
          unmatched++;
          continue;
        }
        if (!families.has(product.id))
          families.set(product.id, { ...product, current: [], previous: [] });
        const family = families.get(product.id);
        family.handle ||= product.handle;
        if (!groups.has(product.id)) {
          const lines = [];
          groups.set(product.id, lines);
          // One order can include several sizes of the same product.
          family[period].push({ ...order, lines });
        }
        groups.get(product.id).push(line);
      }
    }
    return unmatched;
  }
  const unmatched = collect(current, "current");
  const previousUnmatched = previous ? collect(previous, "previous") : null;
  const full = complete && !unmatched;
  const comparable = full && previousUnmatched === 0;
  const rows = [];
  for (const group of families.values()) {
    if (!group.current.length && !comparable) continue;
    const now = productSnapshot(group.current, full);
    const before = comparable ? productSnapshot(group.previous, true) : null;
    const currencyCodes = new Set([
      ...now.money.keys(),
      ...(before?.money.keys() || []),
    ]);
    const subtotals = [];
    for (const currency of [...currencyCodes].sort()) {
      const value = now.money.get(currency),
        prior = before?.money.get(currency);
      // Zero is defensible only when the entire period is known, including
      // the currency of every purchase. Missing prices remain unknown.
      const places = (value || prior || "").split(".")[1]?.length || 0;
      const zero = formatMoney(0n, places);
      const current = !now.known
        ? null
        : now.money.has(currency)
          ? value
          : zero;
      const previous = !before?.known
        ? null
        : before.money.has(currency)
          ? prior
          : zero;
      const change =
        current != null && previous != null
          ? subtotalDelta(current, previous)
          : null;
      subtotals.push({ currency, current, previous, change });
    }
    rows.push({
      id: group.id,
      handle: group.handle,
      current: now.counts,
      previous: before?.counts || null,
      subtotals,
    });
  }
  rows.sort(
    (a, b) => b.current.units - a.current.units || a.id.localeCompare(b.id),
  );
  return { complete: full, comparable, unmatched, previousUnmatched, rows };
}
function productSnapshot(items, complete) {
  const {
    totals: { orders, units, paid, cancelled },
    currencies,
  } = facts(items);
  const known = currencies.every((c) => /^[A-Z]{3}$/.test(c.currency));
  priceTotals(items, currencies, complete && known);
  return {
    counts: { orders, units, paid, cancelled },
    known,
    money: new Map(
      currencies.map((c) => [c.currency, c.checkout?.subtotal ?? null]),
    ),
  };
}
function subtotalDelta(current, previous) {
  const units = (value) => BigInt(value.replace(".", ""));
  const delta = units(current) - units(previous);
  const places = current.split(".")[1]?.length || 0;
  return (
    (delta > 0n ? "+" : delta < 0n ? "-" : "") +
    formatMoney(delta < 0n ? -delta : delta, places)
  );
}

function periodResult(d, shop, window, tests, rows, issues, boundary) {
  const problem = issues.has("incomplete_pages")
    ? "incomplete_pages"
    : [...issues][0];
  const complete =
    !problem &&
    window.observedFrom === window.from &&
    window.reason !== "unknown_install";
  const summarize = (items) => {
    if (!items.length && !complete) return null;
    const {
      totals: { orders, units, paid, cancelled },
      currencies,
    } = facts(items);
    priceTotals(items, currencies, !problem);
    return {
      totals: { orders, units, paid, cancelled },
      currencies: currencies.map(({ currency, checkout }) => ({
        currency,
        checkout,
      })),
    };
  };
  const current = rows.filter((r) => r.placed >= boundary);
  const previous =
    complete && !window.reason ? rows.filter((r) => r.placed < boundary) : null;
  return {
    ...window,
    tests,
    complete,
    reason: problem ?? window.reason,
    current: summarize(current),
    previous: previous ? summarize(previous) : null,
    products: periodProducts(d, shop, current, previous, complete),
  };
}

export async function orderReport(
  d,
  shop,
  g,
  options = {},
  {
    exportReports = false,
    demandPlanner = false,
    waitlistReports = false,
    reviewOrderGaps = false,
  } = {},
) {
  if (options?.view === "registrations") {
    if (waitlistReports !== true || exportReports !== true)
      badFilter("Owner export access required");
    return registrationReport(d, shop, g, options);
  }
  if (options?.view === "waitlist") {
    if (waitlistReports !== true) badFilter("Waitlist access required");
    return waitlistReport(d, shop, g, options, {
      exportReports,
      demandPlanner,
    });
  }
  const batch = options?.view === "batches";
  let picks;
  if (batch) {
    const { view, selection, selectionProof, ...filters } =
      batchFilters.parse(options);
    if ((selection && !filters.proof) || (selectionProof && !selection))
      badFilter("Review the worksheet first");
    picks = { selection, selectionProof, started: Date.now() };
    options = filters;
  }
  const period =
    options?.view === "periods" ? periodFilters.parse(options) : null;
  const {
    now = Date.now(),
    actor,
    exportKind,
    proof,
    fulfillment,
    tests,
    checkout,
    searchBy,
    q,
    finance,
    currency,
    due,
    from,
    to,
    after,
    limit,
  } = orderFilters.parse(
    period
      ? {
          actor: period.actor,
          now: period.now,
          tests: period.tests,
          checkout: true,
          fulfillment: false,
        }
      : options,
  );
  if (q && ["id", "variant"].includes(searchBy) && !/^[1-9]\d{0,23}$/.test(q))
    badFilter("Use a numeric Shopify ID");
  const financial =
    !period && !batch && demandPlanner === true && Boolean(actor) && !tests;
  const evidence = new Map();
  const authorized = exportReports === true && Boolean(actor);
  if (exportKind || proof) {
    if (!authorized || (!exportKind && !batch) || !proof || after)
      badFilter("Export not permitted");
    if (
      !/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(proof) ||
      Number(proof.split(".")[0]) <= now
    )
      badFilter("Refresh before downloading");
  }
  const batchGeneration =
    batch &&
    d.one("select generation from installations where shop=?", shop)
      ?.generation;
  const owned = new Set(
    d
      .all("select plan from plans where shop=?", shop)
      .map((r) => "gid://shopify/SellingPlan/" + r.plan),
  );
  const query = reportQueries;
  const {
    shop: { ianaTimezone: zone },
    currentAppInstallation,
  } = await g(query.zone, {});
  if (!zone) badFilter("Shop time zone unavailable");
  const { local, start } = dateInZone(zone);
  const installation = d.one(
    "select generation,installed from installations where shop=?",
    shop,
  );
  const installed = reportStart(installation?.installed, currentAppInstallation);
  const span = period
    ? periodWindow(
        period.period,
        now,
        installed,
        zone,
        local,
        start,
      )
    : null;
  const today = local(now),
    earliest = addDays(today, -29),
    begin = span
      ? span.reason
        ? span.observedFrom
        : span.previousFrom
      : from || earliest,
    end = span ? span.to : to || today;
  if (span && !begin)
    return periodResult(d, shop, span, tests, [], new Set(), start(span.from));
  if (!span && (begin < earliest || end > today || begin > end))
    badFilter("Choose dates within the last 30 shop days");
  const first = start(begin),
    stop = start(addDays(end, 1)),
    soon = start(addDays(today, 7));
  const generation = installation?.generation;
  const cursor = cursorFor(
    [
      shop,
      actor,
      generation,
      fulfillment,
      tests,
      checkout,
      searchBy,
      q,
      finance,
      currency,
      due,
      begin,
      end,
      limit,
      zone,
    ],
    after,
    now,
  );
  const mark = cursor.read(),
    rows = [],
    seen = new Set(),
    issues = new Set();
  // Keep exclusions separate from owned lines and from every export. Only
  // the signed-in owner may follow references to potentially unrelated orders.
  const missingPlans = { orders: 0, lines: 0 };
  const review = reviewOrderGaps === true && actor && !span && !batch && !exportKind;
  const filter =
    "created_at:>='" +
    new Date(first).toISOString() +
    "' AND created_at:<'" +
    new Date(stop).toISOString() +
    "' AND test:" +
    String(tests) +
    (q && searchBy === "id"
      ? " AND id:" + q
      : searchBy === "number" && /^#?[0-9A-Za-z-]+$/.test(q)
        ? ' AND name:"' + q.replace(/^#/, "") + '"'
        : searchBy === "sku" && /^[0-9A-Za-z-]+$/.test(q)
          ? ' AND sku:"' + q + '"'
          : "");
  let budget = span || batch ? 60 : 125;
  const deadlineAt = Date.now() + 20000;
  async function get(query, x) {
    if (--budget < 0 || Date.now() >= deadlineAt)
      throw Error("Report budget exceeded");
    return g(query, x);
  }
  // Coalesce the common case of many single-line preorders into batches.
  // Keep the per-order cursor fallback for atypical deep fulfillment histories.
  const prefetched = new Map();
  const matches = (o) =>
    o.test === tests &&
    (!q || searchBy !== "id" || gid("Order", o.id) === q) &&
    (!q ||
      searchBy !== "number" ||
      o.name.replace(/^#/, "").toLowerCase() ===
        q.replace(/^#/, "").toLowerCase()) &&
    (!finance || o.displayFinancialStatus === finance) &&
    (!currency || o.presentmentCurrencyCode === currency) &&
    (due !== "cancelled" || o.cancelledAt);
  let receivedPage = false;
  const orderPage = async (after) => {
    const { orders } = await get(
      financial
        ? query.insightWindow
        : checkout
          ? query.checkoutWindow
          : query.window,
      { after, filter },
    );
    receivedPage = true;
    prefetched.clear();
    if (fulfillment) {
      const ids = [
        ...new Set(
          orders.nodes
            .filter(
              (o) =>
                !seen.has(o.id) &&
                matches(o) &&
                o.lineItems.nodes.some((l) =>
                  owned.has(l.sellingPlan?.sellingPlanId),
                ),
            )
            .map((o) => o.id),
        ),
      ];
      for (let i = 0; i < ids.length - 1 && ids.length >= 3; i += 4) {
        const part = ids.slice(i, i + 4);
        try {
          const { nodes } = await get(query.batch, { ids: part });
          for (const detail of nodes) {
            if (detail && detail.fulfillmentsCount?.count <= 3)
              prefetched.set(detail.id, detail);
          }
        } catch {
          // Failed batch must not amplify into a per-row retry storm.
          for (const id of part) prefetched.set(id, null);
        }
      }
    }
    return orders;
  };
  const readDetail = (doc, x) =>
    doc === query.commitments && prefetched.has(x.id)
      ? { order: prefetched.get(x.id) }
      : get(doc, x);
  if (owned.size) {
    try {
      for await (const o of pages(await orderPage(null), orderPage)) {
        if (
          (span || batch) &&
          (isoTime(o.createdAt) === null ||
            !o.id ||
            typeof o.test !== "boolean")
        )
          throw Error("Unverified order");
        if (
          seen.has(o.id) ||
          !matches(o) ||
          isoTime(o.createdAt) < first ||
          isoTime(o.createdAt) >= stop
        )
          continue;
        seen.add(o.id);
        const { distinct, missing } = await planLines(owned, o.lineItems, async (after) => {
          const { order } = await get(
            financial
              ? query.insightLines
              : checkout
                ? query.checkoutLines
                : query.lines,
            { id: o.id, after },
          );
          if (order?.updatedAt !== o.updatedAt) throw Error("Changed order");
          return order.lineItems;
        });
        // Apply order and line filters before disclosing a gap. A mixed order
        // includes every matching preorder line, even when one SKU found it.
        if (q && (searchBy === "variant" || searchBy === "sku")) {
          const match = (item) => searchBy === "variant"
            ? gid("ProductVariant", item.variant?.id) === q
            : item.sku?.trim() === q;
          if (![...distinct.values(), ...missing.values()].some(match)) continue;
        }
        if (missing.size) {
          issues.add("missing_plan_id");
          missingPlans.orders++;
          missingPlans.lines += missing.size;
          if (review && missingPlans.orders <= 10) {
            const adminUrl = orderLink(shop, o.id);
            if (adminUrl) {
              (missingPlans.review ??= []).push({
                id: o.id,
                label: /^#?\d{1,24}$/.test(o.name)
                  ? o.name : "Order " + gid("Order", o.id),
                day: local(isoTime(o.createdAt)),
                lines: missing.size,
                adminUrl,
              });
            }
          }
        }
        if (!distinct.size) continue;
        const lines = [...distinct.values()].map(lineFacts);
        // Match only verified owned preorders after line pagination, then keep
        // the full order context for mixed-order cancellation review.
        if (q && searchBy === "variant" && !lines.some((l) => l.variant === q))
          continue;
        if (q && searchBy === "sku" && !lines.some((l) => l.sku === q))
          continue;
        if (checkout)
          for (const line of lines)
            line.checkout = checkoutPrice(o, distinct.get(line.id));
        // On-demand calendar reports need quantities at checkout only. Do
        // not load refund, payment history or fulfillment connections.
        if (span) {
          if (
            lines.some(
              (l) => !Number.isSafeInteger(l.original) || l.original < 0,
            )
          )
            throw Error("Unverified quantity");
          rows.push({
            placed: isoTime(o.createdAt),
            currency: o.presentmentCurrencyCode,
            finance: o.displayFinancialStatus,
            cancelled: o.cancelledAt,
            lines,
          });
          continue;
        }
        if (o.cancelledAt) for (const l of lines) l.due = 0;
        if (
          ["REFUNDED", "PARTIALLY_REFUNDED"].includes(
            o.displayFinancialStatus,
          ) ||
          lines.some((l) => l.original > l.current)
        ) {
          try {
            await readRefunds(o, lines, get);
          } catch {
            issues.add("refunds_unavailable");
          }
        }
        if (fulfillment) {
          try {
            await reconcile(o, lines, readDetail);
          } catch {
            issues.add("fulfillment_unavailable");
          }
        } else issues.add("fulfillment_unavailable");
        if (lines.some((l) => l.due === null || l.fulfilled === null))
          issues.add("missing_quantities");
        if (
          lines.some(
            (l) =>
              l.originalDate === null ||
              (l.due &&
                l.groups.some((g) => g.remaining && g.dispatch === null)),
          )
        )
          issues.add("missing_dates");
        const row = orderRow(shop, o, lines, now, soon);
        if (due === "outstanding" && !lines.some((l) => l.due > 0)) continue;
        if (due === "overdue" && !row.overdue) continue;
        if (due === "upcoming" && row.upcoming === null) continue;
        if (due === "unknown" && !row.review) continue;
        if (financial)
          evidence.set(row.id, {
            ...insightFor(o, distinct, row),
            unedited: o.edited === false,
          });
        rows.push(row);
      }
    } catch (e) {
      if (!rows.length && !((span || batch) && receivedPage)) throw e;
      issues.add("incomplete_pages");
    }
  }
  if (span)
    return periodResult(d, shop, span, tests, rows, issues, start(span.from));
  const compare = (a, b) =>
    due === "upcoming"
      ? a.upcoming - b.upcoming || b.id.localeCompare(a.id)
      : due === "overdue"
        ? a.next - b.next || b.id.localeCompare(a.id)
        : b.placed - a.placed || b.id.localeCompare(a.id);
  rows.sort(compare);
  let offset = 0;
  if (mark) {
    const i = rows.findIndex(
      (r) => r.placed === mark.placed && r.id === mark.id,
    );
    if (i < 0) badFilter("Order list changed");
    offset = i + 1;
  }
  const selected = rows.slice(offset, offset + limit);
  const scope = [
    shop,
    actor,
    generation,
    fulfillment,
    tests,
    checkout,
    searchBy,
    q,
    finance,
    currency,
    due,
    begin,
    end,
    zone,
  ];
  const eligible =
    authorized &&
    issues.size === 0 &&
    rows.length > 0 &&
    rows.every(
      (r) =>
        r.currency &&
        r.lines.every(
          (l) =>
            !l.due || !l.groups.some((g) => g.remaining && g.dispatch === null),
        ),
    );
  const coverage = {
    zone,
    from: begin,
    to: end,
    minimum: earliest,
    maximum: today,
    earliest: first,
    refreshed: now,
    complete: issues.size === 0,
    reason: [...issues].join(",") || null,
    ...(missingPlans.lines ? { missingPlans } : {}),
  };
  if (batch) {
    if (
      generation !== batchGeneration ||
      d.one("select generation from installations where shop=?", shop)
        ?.generation !== generation
    )
      badFilter("Installation changed");
    if (
      proof &&
      Number(proof.split(".")[0]) <=
        now + Math.max(0, Date.now() - picks.started)
    )
      badFilter("Refresh the worksheet before downloading");
    return batchWorksheet(
      rows,
      coverage,
      tests,
      scope,
      eligible && Boolean(generation),
      proof,
      picks,
    );
  }
  if (exportKind) {
    const expected = exportProof(
      scope,
      rows,
      exportKind,
      Number(proof.split(".")[0]),
    );
    if (
      !eligible ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(proof))
    )
      badFilter("Report changed since preview");
    return buildExport(rows, exportKind, tests, begin, end, zone);
  }
  const exportProofs = eligible
    ? Object.fromEntries(
        ["orders", "supplier", "analytics"].map((kind) => [
          kind,
          exportProof(scope, rows, kind, now + 5 * 60 * 1000),
        ]),
      )
    : undefined;
  const demand = financial
    ? demandSnapshot(d, shop, rows, now, issues.size === 0)
    : undefined;
  const summary = facts(rows);
  if (checkout) priceTotals(rows, summary.currencies, issues.size === 0);
  return {
    ...summary,
    demand,
    planning: demand
      ? planningEvidence(rows, demand, evidence, {
          today,
          begin,
          end,
          local,
          start,
          installed,
          filtered: Boolean(finance || q || due),
        })
      : undefined,
    trends: demand
      ? compareOptions(rows, demand, {
          begin,
          end,
          today,
          start,
          selected: Boolean(finance || q || due),
        })
      : undefined,
    insights: financial
      ? insights(
          rows,
          evidence,
          now,
          Boolean(finance || q || due),
          issues.size > 0,
        )
      : undefined,
    exportReports: authorized,
    exportProofs,
    rows: selected.map((r) => ({
      ...r,
      lines: r.lines.map(({ vendor, sku, ...line }) => line),
    })),
    next: rows.length > offset + limit ? cursor.make(selected.at(-1)) : null,
    coverage,
  };
}
