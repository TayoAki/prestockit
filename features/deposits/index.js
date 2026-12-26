// Deposits and promotions for preorders (parity rows 12 to 16).
//
//   plan.js      terms, the Shopify billing and pricing policies, confirmation
//   apply.js     put terms on a published plan, change the balance date
//   collect.js   balance scheduler, failed-payment retry, buyer notice
//   move.js      a changed balance date on existing orders, and its notice
//   timeline.js  the per-order payment timeline for merchants
//   strings.js   buyer emails in English, French and Spanish
//   panel.html   merchant panel (English, French, Spanish)
import { z } from "zod";
import { registerDepositTerms } from "../../shop.js";
import {
  applyTerms,
  changeBalance,
  reconcilePlans,
  storefrontReady,
} from "./apply.js";
import { charge, collectDue, migrate, paid, stop } from "./collect.js";
import {
  amounts,
  balanceDay,
  balanceInput,
  confirmedTerms,
  money,
  publishTerms,
  termsInput,
} from "./plan.js";
import { moveOrders, noticeDays, progress, retryMoves } from "./move.js";
import { summary, timeline } from "./timeline.js";

// shop.js asks this before it verifies or reschedules a plan. It answers
// only for plans whose deposit terms Shopify has confirmed, whatever the
// flag says: the terms exist in Shopify either way.
registerDepositTerms(confirmedTerms);

const numeric = z.string().regex(/^[1-9]\d{0,23}$/);
const applyInput = z.strictObject({
  action: z.literal("depositsApply"),
  id: numeric,
  plan: numeric,
  terms: termsInput,
});
const balanceDateInput = z.strictObject({
  action: z.literal("depositsBalanceDate"),
  id: numeric,
  plan: numeric,
  balance: balanceInput,
  // Also move unpaid orders, never earlier than their buyers agreed to.
  orders: z.boolean(),
});
const retryInput = z.strictObject({
  action: z.literal("depositsMoveRetry"),
  plan: numeric,
});
const orderInput = (action) =>
  z.strictObject({ action: z.literal(action), order: numeric });

const closedDays = 90;
const staleDays = 400;

// What the buyer has paid on an order so far, for the cancellation team.
// Reads Shopify at the moment of the call and stores nothing personal.
//   ctx      a feature context (any feature's): needs d, and g or offline()
//   shop     the shop domain
//   orderId  numeric Shopify order ID, as a string or number
// Resolves to null only when Shopify has no such order and this feature
// never tracked it, otherwise to
//   { orderId, currency, total, paid, refunded, net, owed,
//     presentment: { currency, total, paid, refunded, net, owed },
//     cancelled, deposit, state, pending }
// Amounts are decimal strings. net is paid minus refunded: the most a
// cancellation can still refund.
//   - The top-level amounts are in the shop currency, for reports.
//   - presentment holds the same amounts in the currency the buyer paid
//     in. REFUND WITH presentment.net AND presentment.currency: Shopify
//     refunds in the order's presentment currency, so the shop-currency
//     figure is the wrong amount whenever the two currencies differ.
//   - deposit is true when this feature is collecting a balance for the
//     order, and state is then its collection state.
//   - pending is true while a charge this feature sent has no known result
//     yet. More money may still arrive, also after the order is cancelled.
//     Do not treat net as final: wait and call again until pending is
//     false (at most six hours), or refund now and call again afterwards.
//     If the charge lands on a cancelled order, the merchant's timeline
//     shows it as "refund due" until it is refunded.
// Throws when Shopify cannot be read, and when an order this feature tracks
// comes back empty (the app may not read orders older than 60 days without
// read_all_orders): never treat an error as "nothing paid".
export async function paidSoFar(ctx, shop, orderId) {
  return paid(ctx, shop, orderId);
}

// For the integrator: the optional last argument of publish() in shop.js,
// and the record to write once that publish() has verified the plan.
// Do not publish deposit terms (deposit.type other than "full") this way
// before storefrontReady(env) is true: the owner has not yet confirmed that
// the deployed theme extension sells them.
export { publishTerms, storefrontReady };
export function recordPublished(ctx, shop, id, terms) {
  const item = ctx.d.one("SELECT * FROM items WHERE shop=? AND id=?", shop, id);
  if (!item?.plan || !item.groupid) throw Error("Not published");
  const now = Date.now();
  ctx.d.run(
    `INSERT INTO deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
     VALUES(?,?,?,?,'active',?,?,?,?)
     ON CONFLICT(shop,plan) DO UPDATE SET state='active',terms=excluded.terms,
       wanted=NULL,eta=excluded.eta,updated=excluded.updated`,
    shop,
    item.plan,
    id,
    item.groupid,
    JSON.stringify(termsInput.parse(terms)),
    item.eta,
    now,
    now,
  );
}

function mark(ctx, payload, fields) {
  const order = String(payload?.id ?? "");
  if (!numeric.safeParse(order).success) return;
  ctx.d.run(
    "UPDATE deposits_orders SET dirty=1" +
      fields +
      " WHERE shop=? AND order_id=?",
    ctx.shop,
    order,
  );
}
function planView(ctx, row) {
  const item = ctx.d.one(
    "SELECT i.title,i.plan,i.eta,c.price,c.currency FROM items i LEFT JOIN catalog_meta c USING(shop,id) WHERE i.shop=? AND i.id=?",
    ctx.shop,
    row.id,
  );
  const terms = row.terms ? JSON.parse(row.terms) : null;
  const live = item?.plan === row.plan;
  const sums = terms && live ? amounts(terms, item.price) : null;
  return {
    id: row.id,
    plan: row.plan,
    title: item?.title ?? null,
    live,
    state: row.state,
    terms,
    wanted: row.wanted ? JSON.parse(row.wanted) : null,
    shipDay: live ? item.eta : row.eta,
    balanceDay: terms ? balanceDay(terms, live ? item.eta : row.eta) : null,
    currency: item?.currency ?? null,
    estimate: sums && {
      price: money(sums.price),
      saving: money(sums.saving),
      today: money(sums.today),
      later: money(sums.later),
    },
  };
}

export default {
  name: "deposits",
  flag: "FEATURE_DEPOSITS",
  migrate,
  panel: "panel.html",

  actions: {
    // Put a deposit, a balance date and an optional discount on a published
    // pay-in-full preorder plan.
    depositsApply: {
      handler: (ctx) => applyTerms(ctx, ctx.g, applyInput.parse(ctx.body)),
    },
    depositsBalanceDate: {
      handler: (ctx) =>
        changeBalance(ctx, ctx.g, balanceDateInput.parse(ctx.body)),
    },
    // Try again to move the orders whose date change failed. Each one
    // starts with a fresh read of the order, and only orders whose plan
    // still has the date they were to move to are taken up.
    depositsMoveRetry: {
      canReport: true,
      handler(ctx) {
        const { plan } = retryInput.parse(ctx.body);
        const row = ctx.d.one(
          "SELECT * FROM deposits_plans WHERE shop=? AND plan=? AND state='active'",
          ctx.shop,
          plan,
        );
        const item =
          row &&
          ctx.d.one(
            "SELECT eta FROM items WHERE shop=? AND plan=?",
            ctx.shop,
            plan,
          );
        const day =
          row?.terms &&
          balanceDay(
            termsInput.parse(JSON.parse(row.terms)),
            item?.eta ?? row.eta,
          );
        if (!day) return { ok: false, queued: 0 };
        const queued = retryMoves(ctx, plan, Date.parse(day + "T12:00:00Z"));
        return { ok: queued > 0, queued };
      },
    },
    // The payment timeline of one order.
    depositsOrder: {
      canEdit: false,
      canReport: true,
      handler(ctx) {
        const { order } = orderInput("depositsOrder").parse(ctx.body);
        const row = ctx.d.one(
          "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
          ctx.shop,
          order,
        );
        if (!row) ctx.fail("unknown_order", 404);
        return timeline(
          row,
          ctx.d.all(
            "SELECT at,kind,detail FROM deposits_events WHERE shop=? AND order_id=? ORDER BY n LIMIT 200",
            ctx.shop,
            order,
          ),
          ctx.now,
        );
      },
    },
    // A deliberate charge by a person, outside the schedule. It follows the
    // same rules as the worker: fresh read first, one recorded attempt, and
    // never before the date the buyer agreed to.
    depositsCollect: {
      canReport: true,
      async handler(ctx) {
        const { order } = orderInput("depositsCollect").parse(ctx.body);
        const row = () =>
          ctx.d.one(
            "SELECT * FROM deposits_orders WHERE shop=? AND order_id=?",
            ctx.shop,
            order,
          );
        if (!row()) ctx.fail("unknown_order", 404);
        // The charge uses the app's own grant, not the staff member's.
        const result = await charge(ctx, await ctx.offline(), order, true);
        const after = row();
        return {
          ok: ["sent", "uncertain", "paid"].includes(result),
          result,
          order: after ? summary(after, ctx.now) : null,
        };
      },
    },
  },

  load(ctx) {
    const plans = ctx.d
      .all(
        "SELECT * FROM deposits_plans WHERE shop=? ORDER BY updated DESC LIMIT 100",
        ctx.shop,
      )
      .map((row) => planView(ctx, row));
    // Published pay-in-full preorders that could take deposit terms.
    const eligible = ctx.d
      .all(
        `SELECT i.id,i.plan,i.title,i.eta,c.price,c.currency FROM items i
         LEFT JOIN catalog_meta c USING(shop,id)
         WHERE i.shop=? AND i.plan IS NOT NULL AND i.groupid IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM deposits_plans p WHERE p.shop=i.shop AND p.plan=i.plan)
           AND NOT EXISTS(SELECT 1 FROM pending_plans p WHERE p.shop=i.shop AND p.id=i.id)
         ORDER BY i.title LIMIT 100`,
        ctx.shop,
      )
      .filter((item) => Date.parse(item.eta + "T12:00:00Z") > ctx.now);
    const view = {
      canEdit: ctx.staff.canEdit,
      // False until the storefront can sell a deposit (see apply.js).
      storefront: storefrontReady(ctx.env),
      // An earlier date for existing orders needs this many days' notice.
      noticeDays,
      plans,
      eligible,
    };
    if (!ctx.staff.canReport) return view;
    // How far the latest date change of each plan has got on its orders.
    const moves = progress(ctx);
    return {
      ...view,
      plans: plans.map((plan) => ({
        ...plan,
        moves: moves[plan.plan] ?? null,
      })),
      counts: Object.fromEntries(
        ctx.d
          .all(
            "SELECT state,count(*) n FROM deposits_orders WHERE shop=? GROUP BY state",
            ctx.shop,
          )
          .map(({ state, n }) => [state, n]),
      ),
      // Orders a person has to act on come first, then the next charges.
      orders: ctx.d
        .all(
          `SELECT * FROM deposits_orders WHERE shop=? AND state NOT IN('new','paid','cancelled')
           ORDER BY state='action' DESC,state='failed' DESC,due LIMIT 50`,
          ctx.shop,
        )
        .map((row) => summary(row, ctx.now)),
    };
  },

  // Handlers only record. Shopify is read and charged in tick.
  webhooks: {
    "orders/create"(ctx, payload) {
      const order = String(payload?.id ?? "");
      if (
        !numeric.safeParse(order).success ||
        ["paid", "refunded", "voided"].includes(payload.financial_status) ||
        // Any plan row counts, also one whose first terms are still being
        // confirmed: the deposit may already be on sale in Shopify. So does
        // a one-step publish with terms whose result is not recorded yet
        // (deposits_publish): its plan row is written only afterwards.
        !ctx.d.one(
          `SELECT 1 FROM deposits_plans WHERE shop=?1
           UNION ALL SELECT 1 FROM deposits_publish WHERE shop=?1 LIMIT 1`,
          ctx.shop,
        )
      )
        return;
      ctx.d.run(
        `INSERT INTO deposits_orders(shop,order_id,state,created,updated)
         VALUES(?,?,'new',?,?) ON CONFLICT DO NOTHING`,
        ctx.shop,
        order,
        ctx.now,
        ctx.now,
      );
    },
    "orders/paid": (ctx, payload) => mark(ctx, payload, ""),
    "orders/cancelled": (ctx, payload) => mark(ctx, payload, ""),
    // An edit can remove the deposit lines, a refund can settle a balance.
    "orders/edited": (ctx, payload) =>
      mark(ctx, { id: payload?.order_edit?.order_id }, ""),
    "refunds/create": (ctx, payload) =>
      mark(ctx, { id: payload?.order_id }, ""),
    // A shipped order's balance is due now when it was sold "at fulfillment".
    "orders/fulfilled": (ctx, payload) =>
      mark(
        ctx,
        payload,
        ",fulfilled=1,next=CASE WHEN mode='fulfillment' AND state='scheduled' THEN 0 ELSE next END",
      ),
  },

  events: {
    // A buyer cancellation took effect (features/cancellation). A whole
    // order stops being collected here and now, exactly once. A partial
    // one is read again on the next pass: when its deposit lines are gone
    // it is closed, otherwise its schedule stays as it was. The event never
    // brings a charge forward. See stop() in collect.js.
    "preorder.cancelled": (ctx, event) => stop(ctx, event),
  },

  async tick(ctx) {
    if (ctx.existingOrdersOnly !== true) await reconcilePlans(ctx, ctx.g);
    // Before collecting: a postponed date reaches Shopify before the old
    // one falls due. Not in the existing-orders pass, which only reads the
    // state of charges already in flight and starts no collection, so no
    // old date can fall due there.
    if (ctx.existingOrdersOnly !== true) await moveOrders(ctx, ctx.g);
    await collectDue(ctx, ctx.g);
  },

  erase: {
    // Order rows hold an order ID, amounts and dates, and nothing else
    // about the buyer. Their events go with them (ON DELETE CASCADE).
    order(ctx, orderId) {
      ctx.d.run(
        "DELETE FROM deposits_orders WHERE shop=? AND order_id=?",
        ctx.shop,
        String(orderId),
      );
    },
  },

  // Settled and cancelled orders are kept 90 days for the merchant's
  // records. An open order goes once it is 400 days past its balance date
  // with no change, and an order that was never identified after a week.
  expire(ctx) {
    const { changes } = ctx.d.run(
      `DELETE FROM deposits_orders WHERE shop=? AND order_id IN (
         SELECT order_id FROM deposits_orders WHERE shop=? AND (
           closed<=? OR (updated<=? AND coalesce(due,0)<=?)
           OR (state='new' AND created<=?)) LIMIT 500)`,
      ctx.shop,
      ctx.shop,
      ctx.now - closedDays * 86400000,
      ctx.now - staleDays * 86400000,
      ctx.now - staleDays * 86400000,
      ctx.now - 7 * 86400000,
    );
    return changes === 500;
  },
};
