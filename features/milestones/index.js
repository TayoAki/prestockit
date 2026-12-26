// Time to first success and the review prompt (finish-plan 5.3).
//
// Environment: FEATURE_MILESTONES=1 turns it on.
//   MILESTONES_REVIEW_COOLDOWN_DAYS  optional, 60 to 365, default 90
import { z } from "zod";
import { diagnose } from "../support/diagnostics.js";
import { problems } from "../support/repair.js";
import {
  installedAt,
  kinds,
  migrate,
  milestones,
  recordMilestone,
} from "./record.js";
import { cooldownDays, decide, resultCodes } from "./review.js";
import { copy } from "./copy.js";

export { recordMilestone, summary } from "./record.js";

const day = 86400000;
const hour = 3600000;
// Milestones this feature cannot detect by itself. "recovered_sale" comes
// from the attribution feature (parity row 93) through the "sale.recovered"
// event below, so it is only observable while FEATURE_ATTRIBUTION is on. An
// open goal the app cannot observe is not shown to the merchant.
export const undetected = ["recovered_sale"];

// No order ID, customer or address is requested: only when it was created,
// whether it is a test, and which selling plan each line used.
export const firstOrders = `query MilestoneOrders($after:String,$filter:String!){
 orders(first:25,after:$after,query:$filter,sortKey:CREATED_AT){
  pageInfo{hasNextPage endCursor}
  nodes{createdAt test lineItems(first:25){nodes{sellingPlan{sellingPlanId}}}}
 }}`;

function state(ctx) {
  ctx.d.run(
    `INSERT OR IGNORE INTO milestones_state(shop,started)
     SELECT shop,? FROM stores WHERE shop=?`,
    ctx.now,
    ctx.shop,
  );
  return ctx.d.one("SELECT * FROM milestones_state WHERE shop=?", ctx.shop);
}
const reached = (ctx, kind) =>
  Boolean(
    ctx.d.one(
      "SELECT 1 FROM milestones_events WHERE shop=? AND kind=?",
      ctx.shop,
      kind,
    ),
  );

// Sent alerts stay in the local table for 30 days, so the earliest one is
// the true first as long as tracking began within 30 days of install.
function detectAlert(ctx, row) {
  if (reached(ctx, "alert_sent")) return;
  const first = ctx.d.one(
    "SELECT min(sent) at FROM alerts WHERE shop=? AND sent IS NOT NULL",
    ctx.shop,
  ).at;
  if (!first) return;
  const installed = installedAt(ctx.d, ctx.shop);
  recordMilestone(
    ctx.d,
    ctx.shop,
    "alert_sent",
    first,
    installed !== null && row.started - installed < 30 * day,
  );
}

// Reads Shopify at most once an hour per shop, a few pages at a time, and
// stops for good once the first preorder order is found.
async function detectOrder(ctx, row) {
  if (reached(ctx, "preorder_order")) return;
  if (row.order_tried && ctx.now - row.order_tried < hour) return;
  const owned = new Set(
    ctx.d
      .all("SELECT plan FROM plans WHERE shop=?", ctx.shop)
      .map(({ plan }) => "gid://shopify/SellingPlan/" + plan),
  );
  if (!owned.size) return;
  const installed = installedAt(ctx.d, ctx.shop);
  const window = ctx.now - 60 * day;
  const from = row.order_from ?? Math.max(installed ?? 0, window);
  // Exact only when the very first scan could see back to the install.
  // That answer is stored with order_from: on a later pass the install may
  // be far older than the window even though order_from is set.
  const exact =
    row.order_from === null
      ? installed !== null && installed >= window
      : row.order_exact === 1;
  ctx.d.run(
    "UPDATE milestones_state SET order_tried=? WHERE shop=?",
    ctx.now,
    ctx.shop,
  );
  // The filter stays fixed for the whole pass so the page cursor is valid.
  const filter = "created_at:>='" + new Date(from).toISOString() + "'";
  let seen = from;
  let after = null;
  try {
    for (let page = 0; page < 3; page++) {
      const { orders } = await ctx.g(firstOrders, { after, filter });
      for (const order of orders.nodes) {
        const created = Date.parse(order.createdAt);
        if (!Number.isSafeInteger(created)) continue;
        if (
          !order.test &&
          order.lineItems.nodes.some((line) =>
            owned.has(line.sellingPlan?.sellingPlanId),
          )
        ) {
          recordMilestone(ctx.d, ctx.shop, "preorder_order", created, exact);
          return;
        }
        seen = Math.max(seen, created);
      }
      if (!orders.pageInfo.hasNextPage) {
        // Everything up to now was read. Overlap a little next time.
        seen = Math.max(seen, ctx.now - 5 * 60000);
        break;
      }
      after = orders.pageInfo.endCursor;
    }
  } catch {
    // Order access is optional. Without it this milestone stays open and
    // the next attempt waits an hour. Nothing is logged.
    return;
  }
  ctx.d.run(
    `UPDATE milestones_state
     SET order_from=?, order_exact=coalesce(order_exact,?) WHERE shop=?`,
    seen,
    exact ? 1 : 0,
    ctx.shop,
  );
}

// An open problem: a blocking finding from self-repair, or a support
// request in the last two weeks. Nobody with either is asked for a review.
function blocked(ctx) {
  if (
    problems(diagnose(ctx.d, ctx.env, ctx.shop, ctx.now)).some(
      (problem) => problem.blocking,
    )
  )
    return true;
  // The support feature's table exists whenever that feature is shipped,
  // whether or not its flag is on.
  if (
    !ctx.d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='support_tickets'",
    )
  )
    return false;
  return Boolean(
    ctx.d.one(
      "SELECT 1 FROM support_tickets WHERE shop=? AND created>?",
      ctx.shop,
      ctx.now - 14 * day,
    ),
  );
}
function review(ctx) {
  return decide({
    now: ctx.now,
    owner: Boolean(ctx.staff.owner),
    installed: installedAt(ctx.d, ctx.shop),
    events: milestones(ctx.d, ctx.shop),
    asks: ctx.d.all(
      "SELECT asked,code FROM milestones_reviews WHERE shop=?",
      ctx.shop,
    ),
    blocked: blocked(ctx),
    cooldown: cooldownDays(ctx.env),
  });
}

const beginInput = z.strictObject({
  action: z.literal("milestonesReviewBegin"),
});
const resultInput = z.strictObject({
  action: z.literal("milestonesReviewResult"),
  attempt: z.number().int().positive(),
  code: z.enum(resultCodes),
});

export default {
  name: "milestones",
  flag: "FEATURE_MILESTONES",
  migrate,
  // The attribution feature matched a paid order to a restock alert
  // (registry "events"). recordMilestone keeps the first one only.
  events: {
    "sale.recovered"(ctx, event) {
      recordMilestone(
        ctx.d,
        ctx.shop,
        "recovered_sale",
        Number.isSafeInteger(event?.at) ? event.at : ctx.now,
      );
    },
  },
  async tick(ctx) {
    const row = state(ctx);
    if (!row) return;
    detectAlert(ctx, row);
    await detectOrder(ctx, row);
  },
  actions: {
    // Called by the panel immediately before Shopify's prompt. The ask is
    // recorded first, so a lost answer can never lead to a second prompt.
    milestonesReviewBegin: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        beginInput.parse(ctx.body);
        const decision = review(ctx);
        if (!decision.ask) return { ok: false, reason: decision.reason };
        ctx.d.run(
          "INSERT INTO milestones_reviews(shop,asked) VALUES(?,?)",
          ctx.shop,
          ctx.now,
        );
        return { ok: true, attempt: ctx.now };
      },
    },
    milestonesReviewResult: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const { attempt, code } = resultInput.parse(ctx.body);
        return {
          ok:
            ctx.d.run(
              `UPDATE milestones_reviews SET code=?
               WHERE shop=? AND asked=? AND code IS NULL`,
              code,
              ctx.shop,
              attempt,
            ).changes === 1,
        };
      },
    },
  },
  // Review attempts are kept for a year to enforce the yearly limit, and
  // an "already reviewed" answer is kept so the merchant is never asked
  // again. Milestones live as long as the installation.
  expire(ctx) {
    return (
      ctx.d.run(
        `DELETE FROM milestones_reviews WHERE shop=? AND rowid IN (
           SELECT rowid FROM milestones_reviews
           WHERE shop=? AND asked<=? AND code IS NOT 'already-reviewed' LIMIT 500)`,
        ctx.shop,
        ctx.shop,
        ctx.now - 400 * day,
      ).changes === 500
    );
  },
  load(ctx) {
    return {
      milestones: milestones(ctx.d, ctx.shop)
        // "recovered_sale" is reported by the attribution feature. Without
        // it the goal cannot be observed and is not shown as open.
        .filter(
          ({ kind, reached }) =>
            reached ||
            !undetected.includes(kind) ||
            ctx.env.FEATURE_ATTRIBUTION === "1",
        )
        .map(({ kind, reached, days }) => ({ kind, reached, days })),
      review: { ask: review(ctx).ask },
      copy,
    };
  },
  panel: "panel.html",
};
export { kinds };
