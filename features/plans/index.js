// Plans and metering (FEATURE_PLANS). Tiers come from the merchant's active
// Shopify subscription (billing.js). This feature counts preorder orders and
// alerts sent per period, warns at 80% and 100%, lets the store owner choose
// between pausing and paying overage, and reports chosen overage to Shopify
// through the App Events API. It never changes a plan.
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { entitlement, identity } from "../../billing.js";
import * as meter from "./meter.js";
import { sendUsageEvent, transport } from "./events.js";
import { CAPABILITIES, TIER_ORDER, tiersFor, toUnits } from "./tiers.js";
import { warning } from "./copy.js";

const minute = 60000;
// Shopify refuses any single query that costs more than 1,000 points, and a
// connection costs its `first` times everything under it. The sweep
// therefore reads only the first 12 lines of each order (about 700 points
// for 25 orders, as reports.js does) and hands a longer order to the
// single-order query, which pages through every line (about 500 points).
// plans.test.mjs computes both costs so they cannot grow past the limit.
const node = "nodes{sellingPlan{sellingPlanId}}";
export const queries = {
  order: `query PlansOrder($id:ID!,$after:String){order(id:$id){id test createdAt lineItems(first:250,after:$after){pageInfo{hasNextPage endCursor} ${node}}}}`,
  sweep: `query PlansSweep($after:String,$filter:String!){orders(first:25,after:$after,query:$filter,sortKey:CREATED_AT){pageInfo{hasNextPage endCursor} nodes{id test createdAt lineItems(first:12){pageInfo{hasNextPage} ${node}}}}}`,
  contact: "query PlansContact{shop{email}}",
};
// Line pages read for one order: 250 lines each.
const LINE_PAGES = 8;

// Failed plan checks are retried at most once every five minutes per shop.
const attempts = new WeakMap();
function mayCheck(ctx) {
  let seen = attempts.get(ctx.d);
  if (!seen) attempts.set(ctx.d, (seen = new Map()));
  if (ctx.now - (seen.get(ctx.shop) ?? -Infinity) < 5 * minute) return false;
  seen.set(ctx.shop, ctx.now);
  return true;
}

// Keep the last verified snapshot when Shopify cannot be reached. A definite
// "no matching plan" clears it.
async function refresh(ctx, read, maxAge = 15 * minute) {
  const row = meter.ensure(ctx.d, ctx.shop);
  const ended = row.snapshot?.cycle && ctx.now >= row.snapshot.cycle.end;
  const age = ctx.now - (row.checked ?? -Infinity);
  if (age < (ended ? Math.min(maxAge, minute) : maxAge)) return row;
  if (maxAge > 0 && !mayCheck(ctx)) return row;
  try {
    meter.saveSnapshot(ctx.d, ctx.shop, await read(), ctx.now);
  } catch {
    // Unverified. The stale snapshot stops authorizing charges after a day.
  }
  return meter.state(ctx.d, ctx.shop);
}

function ownedPlans(ctx) {
  return new Set(
    ctx.d
      .all("SELECT plan FROM plans WHERE shop=?", ctx.shop)
      .map((row) => "gid://shopify/SellingPlan/" + row.plan),
  );
}
// One preorder order is one real order with at least one line sold through
// a selling plan this app registered for this shop. Test orders are free.
// Returns "counted", "none", or "more" when no owned plan was seen and the
// order has lines that this read did not include.
function countOrder(ctx, owned, order) {
  const id = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(order?.id ?? "")?.[1];
  const at = Date.parse(order?.createdAt);
  if (!id || !Number.isSafeInteger(at) || order.test) return "none";
  if (
    !order.lineItems?.nodes?.some((line) =>
      owned.has(line?.sellingPlan?.sellingPlanId),
    )
  )
    return order.lineItems?.pageInfo?.hasNextPage ? "more" : "none";
  meter.recordUsage(ctx.d, ctx.shop, "orders", id, at, ctx.now);
  return "counted";
}
function enqueue(ctx, id) {
  ctx.d.run(
    "INSERT OR IGNORE INTO plans_events(shop,order_id,received) VALUES(?,?,?)",
    ctx.shop,
    id,
    ctx.now,
  );
}
function ordersFailed(ctx, failed) {
  ctx.d.run(
    "UPDATE plans_state SET orders_failed=? WHERE shop=?",
    failed ? Math.min(99, meter.state(ctx.d, ctx.shop).orders_failed + 1) : 0,
    ctx.shop,
  );
}

// Orders named by a webhook. The payload is not trusted for content: the
// order is read from Shopify with the offline token.
async function readQueued(ctx, owned) {
  const queued = ctx.d.all(
    "SELECT order_id,attempts FROM plans_events WHERE shop=? ORDER BY received LIMIT 10",
    ctx.shop,
  );
  for (const { order_id: id, attempts: tried } of queued) {
    const drop = () =>
      ctx.d.run(
        "DELETE FROM plans_events WHERE shop=? AND order_id=?",
        ctx.shop,
        id,
      );
    if (!owned.size) {
      drop();
      continue;
    }
    try {
      // Page through the lines until an owned plan is seen or none remain.
      let after = null;
      for (let page = 0; page < LINE_PAGES; page++) {
        const { order } = await ctx.g(queries.order, {
          id: "gid://shopify/Order/" + id,
          after,
        });
        if (countOrder(ctx, owned, order) !== "more") break;
        after = order.lineItems.pageInfo.endCursor;
        if (typeof after !== "string" || !after) break;
      }
      drop();
      ordersFailed(ctx, false);
    } catch {
      if (tried >= 9) drop();
      else
        ctx.d.run(
          "UPDATE plans_events SET attempts=attempts+1 WHERE shop=? AND order_id=?",
          ctx.shop,
          id,
        );
      ordersFailed(ctx, true);
      return;
    }
  }
}

// An hourly sweep finds orders whose webhook was missed or never subscribed.
// Two pages per pass, resumed from a cursor. The window starts at the start
// of the last sweep that COMPLETED, less an overlap, so a failed pass is
// read again in full and nothing between two periods is skipped. A unit from
// a closed period is counted there and never billed (recordUsage).
async function sweep(ctx, owned, row) {
  if (!owned.size || !row.snapshot) return;
  let cursor = row.sweep_cursor;
  let since = row.sweep_since;
  let started = row.sweep_started ?? ctx.now;
  if (cursor == null) {
    if (row.swept != null && ctx.now - row.swept < 60 * minute) return;
    since =
      row.sweep_done == null
        ? meter.periodOf(row.snapshot, ctx.now).start
        : row.sweep_done - 10 * minute;
    started = ctx.now;
    ctx.d.run(
      "UPDATE plans_state SET sweep_since=?,sweep_started=? WHERE shop=?",
      since,
      started,
      ctx.shop,
    );
  }
  try {
    for (let page = 0; page < 2; page++) {
      const { orders } = await ctx.g(queries.sweep, {
        after: cursor ?? null,
        filter: "created_at:>='" + new Date(since).toISOString() + "'",
      });
      for (const order of orders.nodes)
        if (countOrder(ctx, owned, order) === "more")
          // Too many lines for the sweep: read this one order on its own.
          enqueue(ctx, order.id.split("/").pop());
      cursor = orders.pageInfo.hasNextPage ? orders.pageInfo.endCursor : null;
      if (cursor == null)
        ctx.d.run(
          "UPDATE plans_state SET sweep_cursor=NULL,swept=?,sweep_done=? WHERE shop=?",
          ctx.now,
          started,
          ctx.shop,
        );
      else
        ctx.d.run(
          "UPDATE plans_state SET sweep_cursor=? WHERE shop=?",
          cursor,
          ctx.shop,
        );
      if (cursor == null) break;
    }
    ordersFailed(ctx, false);
  } catch {
    // Shopify refused or could not be reached (an outage, a throttle, a
    // missing read_orders grant). sweep_done is left alone, so the retry in
    // an hour starts again from the last sweep that completed.
    ctx.d.run(
      "UPDATE plans_state SET sweep_cursor=NULL,swept=? WHERE shop=?",
      ctx.now,
      ctx.shop,
    );
    ordersFailed(ctx, true);
  }
}

// An alert counts once the mail provider accepted it. The job ID is a random
// identifier, never an address. Later retention or erasure of the mail row
// does not lower the count.
function readAlerts(ctx, row) {
  const sent = ctx.d.all(
    `SELECT job,started,updated FROM mail_jobs WHERE shop=? AND kind='restock'
     AND provider_tag IS NOT NULL AND (updated>? OR (updated=? AND job>?))
     ORDER BY updated,job LIMIT 200`,
    ctx.shop,
    row.mail_updated,
    row.mail_updated,
    row.mail_job,
  );
  for (const { job, started, updated } of sent) {
    if (/^[A-Za-z0-9:_-]{1,80}$/.test(job) && Number.isSafeInteger(started))
      meter.recordUsage(ctx.d, ctx.shop, "alerts", job, started, ctx.now);
    ctx.d.run(
      "UPDATE plans_state SET mail_updated=?,mail_job=? WHERE shop=?",
      updated,
      job,
      ctx.shop,
    );
  }
}

// Report chosen overage to Shopify. The intent row exists before the first
// request and its idempotency key never changes, so a lost response is
// resolved by sending the identical event again: Shopify bills a key once.
//
// Shopify bills an event on whatever plan the store has when it processes
// the event, at that plan's meter price. Every pass that has something to
// send therefore reads the plan again first, and a charge is sent only when
// that read shows the same billing cycle, no trial, and a unit price no
// higher than the one the charge was recorded at. A merchant who upgrades to stop paying
// overage starts a new cycle at that moment, so every charge decided on the
// old plan expires here instead of being billed on the new one. Without a
// fresh verification nothing is sent: the charge waits, and expires with its
// cycle.
// How long a failed verification holds the next one back. Tests set it to 0.
export const pacing = { verify: 2 * minute };
const verifying = new WeakMap();
async function deliver(ctx, row, read) {
  const open = ctx.d.all(
    `SELECT id,kind,at,unit,quantity,period,attempts,created FROM plans_charges WHERE shop=?
     AND state IN('pending','sending','retry') ORDER BY created,rowid LIMIT 20`,
    ctx.shop,
  );
  if (!open.length) return;
  // Read the plan again, in this pass, before anything is sent. After a
  // failed read not again for two minutes per shop.
  let failed = verifying.get(ctx.d);
  if (!failed) verifying.set(ctx.d, (failed = new Map()));
  if (ctx.now - (failed.get(ctx.shop) ?? -Infinity) < pacing.verify) return;
  try {
    meter.saveSnapshot(ctx.d, ctx.shop, await read(), ctx.now);
    failed.delete(ctx.shop);
  } catch {
    failed.set(ctx.shop, ctx.now);
    return;
  }
  row = meter.state(ctx.d, ctx.shop);
  const snapshot = row.snapshot;
  const cycle = snapshot?.cycle;
  const set = (id, state) =>
    ctx.d.run(
      "UPDATE plans_charges SET state=?,updated=? WHERE shop=? AND id=?",
      state,
      ctx.now,
      ctx.shop,
      id,
    );
  let shopId = row.shop_gid;
  const { meters } = tiersFor(ctx.env);
  for (const charge of open) {
    // Shopify only bills events inside the current cycle. A charge from a
    // closed cycle is dropped, never moved into the next one.
    if (!cycle || charge.period !== cycle.start) {
      if (cycle || ctx.now - charge.created > meter.FRESH)
        set(charge.id, "expired");
      continue;
    }
    if (ctx.now >= cycle.end) continue;
    // Never billed during a trial (Shopify refuses it anyway), and never at
    // a price above the one recorded when the unit was counted.
    // A batch kind (text message segments) is priced by its own meter.
    const unit = meter.BATCH_KINDS.includes(charge.kind)
      ? snapshot[charge.kind]?.unit
      : snapshot.overage?.[charge.kind];
    if (snapshot.trial || !(unit > 0) || toUnits(unit) > charge.unit) {
      set(charge.id, "expired");
      continue;
    }
    if (charge.attempts >= 40) {
      set(charge.id, "failed");
      continue;
    }
    if (!shopId) {
      try {
        shopId = (await ctx.g(identity, {})).shop?.id;
      } catch {
        return;
      }
      if (
        typeof shopId !== "string" ||
        !/^gid:\/\/shopify\/Shop\/\d+$/.test(shopId)
      )
        return;
      ctx.d.run(
        "UPDATE plans_state SET shop_gid=? WHERE shop=?",
        shopId,
        ctx.shop,
      );
    }
    ctx.d.run(
      "UPDATE plans_charges SET state='sending',attempts=attempts+1,updated=? WHERE shop=? AND id=?",
      ctx.now,
      ctx.shop,
      charge.id,
    );
    const result = await sendUsageEvent(
      ctx.env,
      {
        shopId,
        handle: meters[charge.kind],
        at: charge.at,
        id: charge.id,
        value: charge.quantity,
      },
      ctx.now,
    );
    set(charge.id, result);
    if (result === "retry") return;
  }
}

// One email to the store's contact address when usage first reaches 80% and
// 100% in a period. The address is read from Shopify and never stored.
async function warn(ctx, row) {
  const snapshot = row.snapshot;
  if (!snapshot) return;
  // A plan that could not be verified for a day pauses nothing and bills
  // nothing (meter.js), and its limits may have changed. Warn once it is
  // verified again.
  if (!(ctx.now - row.checked < meter.FRESH)) return;
  const period = meter.periodOf(snapshot, ctx.now);
  const warned =
    row.warned?.period === period.start
      ? row.warned
      : { period: period.start, orders: 0, alerts: 0 };
  let to;
  for (const kind of meter.KINDS) {
    const limit = snapshot.limits[kind];
    if (limit == null || limit <= 0) continue;
    const count = meter.used(ctx.d, ctx.shop, kind, period);
    const reached = count >= limit ? 100 : count >= limit * 0.8 ? 80 : 0;
    if (reached <= warned[kind]) continue;
    if (to === undefined) {
      try {
        to = (await ctx.g(queries.contact, {})).shop?.email ?? null;
      } catch {
        // Shopify is unreachable. Try on a later pass.
        return;
      }
    }
    let outcome = "failed";
    try {
      const gate = meter.planGate(
        ctx.d,
        { FEATURE_PLANS: "1" },
        ctx.shop,
        kind,
        ctx.now,
      );
      outcome = await ctx.mail.send(ctx.shop, {
        key: ["warn", kind, reached, period.start].join("-"),
        to,
        ...warning(row.language, {
          kind,
          reached,
          // The threshold, not the live count, so a retry carries the
          // identical message.
          used: reached === 100 ? limit : Math.ceil(limit * 0.8),
          limit,
          overage:
            reached === 100
              ? gate.reason === "overage"
              : row[kind + "_mode"] === "overage",
          unit: snapshot.overage?.[kind] ?? null,
          enforced: meter.wiring.enforced,
          shop: ctx.shop,
        }),
      });
    } catch {
      // No usable address, or mail is not configured. Do not loop on it.
    }
    if (outcome === "retry" || outcome === "uncertain") continue;
    warned[kind] = reached;
    ctx.d.run(
      "UPDATE plans_state SET warned=? WHERE shop=?",
      JSON.stringify(warned),
      ctx.shop,
    );
  }
}

function view(ctx) {
  const owner = Boolean(ctx.staff.owner);
  const { tiers } = tiersFor(ctx.env);
  const row = meter.state(ctx.d, ctx.shop);
  const { next, cap, charges, reported, ...shared } = meter.summary(
    ctx.d,
    ctx.env,
    ctx.shop,
    ctx.now,
  );
  return {
    owner,
    ...shared,
    // What will be charged, and the controls that decide it, are the store
    // owner's alone.
    ...(owner && shared.verified ? { next, cap, charges, reported } : {}),
    language: row?.language ?? null,
    tiers: TIER_ORDER.map((tier) => ({
      tier,
      price: tiers[tier].price,
      orders: tiers[tier].orders,
      alerts: tiers[tier].alerts,
      overage: tiers[tier].overage,
      trialDays: tiers[tier].trialDays,
    })),
    capabilities: CAPABILITIES,
  };
}

const choice = z.strictObject({
  action: z.literal("plansChoose"),
  orders: z.enum(["pause", "overage"]),
  alerts: z.enum(["pause", "overage"]),
  // The most overage, in USD, the owner accepts per period. Shopify App
  // Pricing has no usage cap of its own, so this app enforces it.
  cap: z.number().min(0).max(100000).nullable(),
  language: z.enum(["en", "fr", "es"]).optional(),
});
const orderEvent = z.object({
  id: z
    .union([z.string(), z.number()])
    .transform(String)
    .pipe(z.string().regex(/^\d{1,20}$/)),
});

function queue(ctx, payload) {
  const parsed = orderEvent.safeParse(payload);
  // An unreadable event cannot be fixed by a retry.
  if (!parsed.success) return;
  enqueue(ctx, parsed.data.id);
}

export default {
  name: "plans",
  flag: "FEATURE_PLANS",
  migrate: meter.migrate,
  actions: {
    // The owner's standing choice for what happens at a limit. Choosing
    // overage is consent to the unit prices verified at this moment.
    plansChoose: {
      owner: true,
      canEdit: false,
      async handler(ctx) {
        const input = choice.parse(ctx.body);
        let billing;
        try {
          billing = await ctx.entitlement();
        } catch {
          return { ok: false, reason: "unverified" };
        }
        if (ctx.expires <= Date.now()) ctx.fail("session", 401);
        if (!billing?.allowed) return { ok: false, reason: "unverified" };
        meter.saveSnapshot(ctx.d, ctx.shop, billing, ctx.now);
        const wants = (kind) => input[kind] === "overage";
        if ((wants("orders") || wants("alerts")) && !billing.overage)
          return { ok: false, reason: "not_offered" };
        ctx.d.run(
          `UPDATE plans_state SET orders_mode=?,alerts_mode=?,cap=?,consent=?,
           language=coalesce(?,language) WHERE shop=?`,
          input.orders,
          input.alerts,
          wants("orders") || wants("alerts") ? input.cap : null,
          JSON.stringify({
            orders: wants("orders") ? billing.overage.orders : null,
            alerts: wants("alerts") ? billing.overage.alerts : null,
            at: ctx.now,
          }),
          input.language ?? null,
          ctx.shop,
        );
        return { ok: true, plans: view(ctx) };
      },
    },
    // A fresh read after the merchant returns from Shopify's plan page.
    plansRefresh: {
      canEdit: false,
      async handler(ctx) {
        z.strictObject({ action: z.literal("plansRefresh") }).parse(ctx.body);
        await refresh(ctx, () => ctx.entitlement(), 0);
        return { ok: true, plans: view(ctx) };
      },
    },
  },
  // Storefront read of the pause state. Booleans only.
  proxy(router, ctx) {
    router.post(
      "/gate",
      rateLimit({
        windowMs: minute,
        limit: 600,
        keyGenerator: (req) => req.query.shop,
      }),
      (req, res) => {
        res.set("Cache-Control", "private, no-store");
        res.json({
          orders: meter.planGate(ctx.d, ctx.env, req.query.shop, "orders")
            .allowed,
          alerts: meter.planGate(ctx.d, ctx.env, req.query.shop, "alerts")
            .allowed,
        });
      },
    );
  },
  webhooks: {
    "orders/create": queue,
    "orders/paid": queue,
  },
  // Alerts that left through another channel than the built-in mailer
  // (registry "events"). A text message counts one alert per segment the
  // carrier billed, each keyed by the message and the segment number, so a
  // repeated event lands on the same rows. Emailed alerts, including those
  // handed to Klaviyo, are read from the mail log in tick.
  events: {
    "alert.sent"(ctx, event) {
      if (event?.channel !== "sms") return;
      const key = String(event.key ?? "");
      const segments = Number.isSafeInteger(event.segments)
        ? Math.min(Math.max(event.segments, 1), 20)
        : 1;
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(key)) return;
      // Never dated in the future: Shopify refuses such a usage event.
      const at = Number.isSafeInteger(event.at)
        ? Math.min(event.at, ctx.now)
        : ctx.now;
      for (let part = 1; part <= segments; part++)
        meter.recordUsage(
          ctx.d,
          ctx.shop,
          "alerts",
          "sms:" + key + ":" + part,
          at,
          ctx.now,
        );
    },
  },
  erase: {
    // Alert units are keyed by a random mail job ID whose row the built-in
    // erasure removes, so only order IDs need forgetting here.
    order: (ctx, orderId) => meter.forgetOrder(ctx.d, ctx.shop, orderId),
  },
  expire: (ctx) => meter.expire(ctx.d, ctx.shop, ctx.now),
  async tick(ctx) {
    const read = () => entitlement(ctx.env, ctx.shop, ctx.g, transport.fetch);
    let row = await refresh(ctx, read);
    readAlerts(ctx, row);
    const owned = ownedPlans(ctx);
    await readQueued(ctx, owned);
    await sweep(ctx, owned, meter.state(ctx.d, ctx.shop));
    row = meter.state(ctx.d, ctx.shop);
    await deliver(ctx, row, read);
    await warn(ctx, meter.state(ctx.d, ctx.shop));
  },
  panel: "panel.html",
  async load(ctx) {
    await refresh(ctx, () => ctx.entitlement(), minute);
    return view(ctx);
  },
};
