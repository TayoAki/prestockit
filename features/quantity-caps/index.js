// Per-offer quantity caps, presale from stock on hand and automatic pause.
// Parity rows 18 and 29. The design and its limits are in DESIGN.md.
import { z } from "zod";
import { registerStockSources } from "../../shop.js";
import {
  checkoutState,
  confirmOrders,
  detectCheckout,
  enforce,
  eraseOrder,
  expire,
  left,
  maxStockSources,
  migrate,
  notify,
  overOrders,
  recordCancelled,
  recordCreated,
  recordTouched,
  requestSweep,
  setLanguage,
  sold,
  sweep,
} from "./engine.js";

const variant = z.string().regex(/^[1-9]\d{0,23}$/);
const amount = z.int().min(1).max(1000000);
const save = z.strictObject({
  action: z.literal("quantityCapsSave"),
  id: variant,
  cap: amount.nullable(),
  perOrder: amount.nullable(),
  holdBack: z.int().min(0).max(1000000).default(0),
  source: z.enum(["backorder", "stock"]),
  // The language the merchant reads the panel in. Kept for the email that
  // tells them an offer paused itself.
  language: z.enum(["en", "fr", "es"]).optional(),
});
const target = (action) =>
  z.strictObject({ action: z.literal(action), id: variant });

function ruleOf(d, shop, id) {
  return d.one(
    "SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?",
    shop,
    id,
  );
}
function itemOf(d, shop, id) {
  return d.one(
    `SELECT i.id,i.title,i.stock,i.policy,i.plan,i.url,i.planonly,i.product_gid,
       exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending
     FROM items i WHERE i.shop=? AND i.id=?`,
    shop,
    id,
  );
}
// A rule with nothing left to enforce is kept only until Shopify confirms
// that the checkout guard for its variant is switched off.
const retired = (rule) =>
  rule.cap == null && rule.per_order == null && rule.source === "backorder";

// Presale from stock makes the whole product plan-only, so every variant of
// it is then bought as a preorder. A sibling that holds stock and was not
// declared would have to keep selling as an ordinary item beside the presale,
// which is not supported (DESIGN.md, "Not built"): protect and publish refuse
// the product while one exists. These are the siblings in the way.
const shownSiblings = 5;
function ordinarySiblings(d, shop, item) {
  if (!item?.product_gid) return [];
  return d.all(
    `SELECT s.id,s.title,s.stock FROM items s
     WHERE s.shop=? AND s.product_gid=? AND s.id<>? AND s.url IS NOT NULL AND s.stock>0
       AND NOT EXISTS(SELECT 1 FROM quantity_caps_rules r
         WHERE r.shop=s.shop AND r.id=s.id AND r.source='stock')
     ORDER BY s.id LIMIT ?`,
    shop,
    item.product_gid,
    item.id,
    shownSiblings + 1,
  );
}
// What stands between a declared stock source and a published presale, in
// the order the merchant has to deal with it. null once the offer is live.
function nextStep(item, siblings) {
  if (!item || item.plan || item.pending) return null;
  if (item.policy !== "DENY") return "policy";
  if (!(item.stock > 0)) return "empty";
  if (siblings.length) return "siblings";
  return item.planonly ? "publish" : "protect";
}

function view(d, shop, rule) {
  const item = itemOf(d, shop, rule.id);
  const siblings =
    rule.source === "stock" && !item?.plan
      ? ordinarySiblings(d, shop, item)
      : [];
  const units = sold(d, shop, rule);
  const remaining = left(rule, units);
  const stopped = d.one(
    `SELECT state,reason,updated FROM quantity_caps_pauses
     WHERE shop=? AND id=? ORDER BY created DESC LIMIT 1`,
    shop,
    rule.id,
  );
  return {
    id: rule.id,
    title: item?.title ?? null,
    cap: rule.cap,
    perOrder: rule.per_order,
    holdBack: rule.hold_back,
    source: rule.source,
    started: rule.started,
    sold: units,
    left: remaining == null ? null : Math.max(0, remaining),
    over: rule.cap == null ? 0 : Math.max(0, units - rule.cap),
    live: Boolean(item?.plan),
    stock: item?.stock ?? null,
    // Stock sources only: the step that is still open before the presale is
    // live, and the in-stock siblings that block it (a few, and whether
    // there are more).
    next: rule.source === "stock" ? nextStep(item, siblings) : null,
    siblings: siblings
      .slice(0, shownSiblings)
      .map((row) => ({ id: row.id, title: row.title, stock: row.stock })),
    moreSiblings: siblings.length > shownSiblings,
    guard:
      rule.sync === "idle" &&
      rule.wanted != null &&
      rule.confirmed === rule.wanted
        ? "current"
        : "pending",
    drift: rule.drift,
    pause: stopped
      ? { state: stopped.state, reason: stopped.reason, at: stopped.updated }
      : null,
  };
}
function views(d, shop) {
  return d
    .all("SELECT * FROM quantity_caps_rules WHERE shop=? ORDER BY id", shop)
    .filter((rule) => !retired(rule))
    .map((rule) => view(d, shop, rule));
}

function stockIds(d, shop) {
  return d
    .all(
      "SELECT id FROM quantity_caps_rules WHERE shop=? AND source='stock' ORDER BY id LIMIT ?",
      shop,
      maxStockSources,
    )
    .map((row) => row.id);
}

// A saved limit takes effect locally at once. The Shopify side is brought up
// to date here when it can be and by the worker otherwise.
async function apply(ctx) {
  try {
    await enforce(ctx, null);
    return true;
  } catch {
    return false;
  }
}

// Webhooks do not hold the shop lock and must answer quickly. The count is
// already recorded, so the Shopify work runs behind the answer. tick repeats
// it if this attempt is lost. A burst of orders does not queue one pass per
// webhook: at most one pass runs per shop, and one more is owed if anything
// arrived meanwhile, so the guard never waits behind a backlog.
const passes = new WeakMap(); // database -> shop -> { again, done }
const running = new Set();
function kick(ctx) {
  if (!ctx.accepted(ctx.shop)) return;
  let shops = passes.get(ctx.d);
  if (!shops) passes.set(ctx.d, (shops = new Map()));
  const current = shops.get(ctx.shop);
  if (current) {
    current.again = true;
    return;
  }
  const entry = { again: false };
  shops.set(ctx.shop, entry);
  const job = (async () => {
    do {
      entry.again = false;
      try {
        await ctx.serial(ctx.shop, async () => {
          const work = { ...ctx, now: Date.now(), g: await ctx.offline() };
          // Act on the provisional count first: every request made before
          // the guard moves is time in which another checkout can pass. The
          // pause itself waits for the orders at the cap to be read.
          await enforce(work, null);
          const { read } = await confirmOrders(work, 5);
          if (read) await enforce(work, null);
          if (
            work.d.one(
              "SELECT 1 FROM quantity_caps_orders WHERE shop=? AND dirty=1 AND erased=0 AND attempts=0",
              work.shop,
            )
          )
            entry.again = true;
        });
      } catch {
        console.error("Quantity cap enforcement deferred");
      }
    } while (entry.again);
    shops.delete(ctx.shop);
  })().finally(() => running.delete(job));
  running.add(job);
}
// For tests and a clean shutdown: wait for the work started by webhooks.
export async function settled() {
  while (running.size) await Promise.all([...running]);
}

export default {
  name: "quantity-caps",
  flag: "FEATURE_QUANTITY_CAPS",
  migrate,

  // No public route is served. This hook runs once at startup, and only with
  // the flag on, which is what switches the relaxed eligibility checks in
  // shop.js and campaigns.js on for this database.
  routes(_router, ctx) {
    const { d } = ctx;
    registerStockSources(d, {
      has: (shop, id) =>
        d.one(
          "SELECT 1 FROM quantity_caps_rules WHERE shop=? AND id=? AND source='stock'",
          shop,
          id,
        ) !== undefined,
      // publicPlans binds this list three times in one statement. The save
      // action refuses more than maxStockSources, and the limit here keeps
      // that statement valid whatever the table holds: a variant beyond it
      // is treated as undeclared, so it is not offered. It is never oversold.
      ids: (shop) => stockIds(d, shop),
    });
  },

  actions: {
    quantityCapsSave: {
      async handler(ctx) {
        const input = save.parse(ctx.body);
        const { d, shop, now } = ctx;
        const item = itemOf(d, shop, input.id);
        if (!item?.url) ctx.fail("unknown_variant", 404);
        const existing = ruleOf(d, shop, input.id);
        // The stock source decides the plan's inventory terms at publication.
        // It cannot change under an offer that is live or being written.
        if (
          (existing?.source ?? "backorder") !== input.source &&
          (item.plan || item.pending)
        )
          return { ok: false, reason: "offer_live" };
        if (
          input.cap == null &&
          input.perOrder == null &&
          input.source === "backorder"
        )
          return { ok: false, reason: "nothing_to_limit" };
        if (input.cap != null && input.holdBack >= input.cap)
          return { ok: false, reason: "hold_back" };
        if (
          input.source === "stock" &&
          existing?.source !== "stock" &&
          d.one(
            "SELECT count(*) n FROM quantity_caps_rules WHERE shop=? AND source='stock'",
            shop,
          ).n >= maxStockSources
        )
          return { ok: false, reason: "too_many_stock" };
        if (input.source === "stock") {
          // A new declaration must describe a variant Shopify itself will
          // stop at zero: it tracks stock (only such variants are synced), denies
          // overselling and has units to sell. Later drift pauses the offer.
          if (existing?.source !== "stock") {
            if (item.policy !== "DENY")
              return { ok: false, reason: "stock_policy" };
            if (!(item.stock > 0)) return { ok: false, reason: "no_stock" };
          }
          // The limit of a presale from stock cannot promise more units than
          // the variant holds: what it may still sell (the limit less what
          // was counted) must fit in the stock Shopify reports.
          if (
            input.cap != null &&
            Number.isSafeInteger(item.stock) &&
            input.cap - (existing ? sold(d, shop, existing) : 0) >
              Math.max(0, item.stock)
          )
            return {
              ok: false,
              reason: "cap_over_stock",
              stock: Math.max(0, item.stock),
            };
        }
        d.atomic(() => {
          d.run(
            `INSERT INTO quantity_caps_rules(shop,id,cap,per_order,hold_back,source,started,updated)
             VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(shop,id) DO UPDATE SET
               cap=excluded.cap,per_order=excluded.per_order,hold_back=excluded.hold_back,
               source=excluded.source,updated=excluded.updated`,
            shop,
            input.id,
            input.cap,
            input.perOrder,
            input.cap == null ? 0 : input.holdBack,
            input.source,
            // Shopify stamps orders to the second. Start a moment early so an
            // order placed in the second the limit was saved still counts.
            now - 2000,
            now,
          );
          // Saving is the merchant's deliberate retry of a stuck pause.
          d.run(
            "UPDATE quantity_caps_pauses SET state='pending',attempts=0,updated=? WHERE shop=? AND id=? AND state='blocked'",
            now,
            shop,
            input.id,
          );
        });
        if (input.language) setLanguage(d, shop, now, input.language);
        const synced = await apply(ctx);
        return {
          ok: true,
          synced,
          rule: view(d, shop, ruleOf(d, shop, input.id)),
        };
      },
    },
    quantityCapsClear: {
      async handler(ctx) {
        const { id } = target("quantityCapsClear").parse(ctx.body);
        const { d, shop, now } = ctx;
        const rule = ruleOf(d, shop, id);
        if (!rule) return { ok: true, synced: true };
        const item = itemOf(d, shop, id);
        if (rule.source === "stock" && (item?.plan || item?.pending))
          return { ok: false, reason: "offer_live" };
        d.run(
          "UPDATE quantity_caps_rules SET cap=NULL,per_order=NULL,hold_back=0,source='backorder',updated=? WHERE shop=? AND id=?",
          now,
          shop,
          id,
        );
        return { ok: true, synced: await apply(ctx) };
      },
    },
    quantityCapsRestart: {
      async handler(ctx) {
        const { id } = target("quantityCapsRestart").parse(ctx.body);
        const { d, shop, now } = ctx;
        if (!ruleOf(d, shop, id)) ctx.fail("unknown_rule", 404);
        d.run(
          "UPDATE quantity_caps_rules SET started=?,folded=0,updated=? WHERE shop=? AND id=?",
          now,
          now,
          shop,
          id,
        );
        const synced = await apply(ctx);
        return { ok: true, synced, rule: view(d, shop, ruleOf(d, shop, id)) };
      },
    },
    quantityCapsRecount: {
      canEdit: false,
      canReport: true,
      handler(ctx) {
        z.strictObject({ action: z.literal("quantityCapsRecount") }).parse(
          ctx.body,
        );
        requestSweep(ctx.d, ctx.shop);
        return { ok: true };
      },
    },
    quantityCapsOver: {
      canEdit: false,
      canReport: true,
      handler(ctx) {
        const { id } = target("quantityCapsOver").parse(ctx.body);
        const rule = ruleOf(ctx.d, ctx.shop, id);
        if (!rule) ctx.fail("unknown_rule", 404);
        ctx.v.audit(ctx.shop, "quantity_caps_orders", ctx.subject);
        return { ok: true, orders: overOrders(ctx, rule) };
      },
    },
  },

  load(ctx) {
    // The checkout validation Function (extensions/prestockit-cap-guard) is
    // built and deployed by the owner and switched on per store. Two things
    // must hold before the panel stops warning that the per-order limit and
    // a single order's overshoot are not enforced:
    // - the owner declared, with QUANTITY_CAPS_CHECKOUT_RULE=1, that the
    //   Function is deployed and was seen refusing a preorder checkout;
    // - this store's own validation is not known to be missing or off
    //   (detectCheckout, which needs the read_validations scope; without it
    //   the state is "unknown" and the declaration stands alone).
    const detected = checkoutState(ctx.d, ctx.shop);
    const declared = ctx.env.QUANTITY_CAPS_CHECKOUT_RULE === "1";
    return {
      canEdit: ctx.staff.canEdit === true,
      canReport: ctx.staff.canReport === true,
      checkout:
        declared && detected.state !== "inactive" ? "active" : "inactive",
      // "missing": declared for the deployment, but this store has not
      // switched the rule on. The panel then says where to do that.
      checkoutReason: !declared
        ? "undeclared"
        : detected.state === "inactive"
          ? "missing"
          : null,
      checkoutDetected: detected.state,
      rules: views(ctx.d, ctx.shop),
      // The variants declared as presold from stock, for the dashboard's own
      // eligibility checks (admin.html): the same list the server checks use.
      presold: stockIds(ctx.d, ctx.shop),
    };
  },

  webhooks: {
    // Every handler is idempotent without an event log: an order is keyed
    // once, only its first event may insert it, and every later event either
    // sets an absolute value or asks for a read.
    "orders/create"(ctx, payload) {
      if (recordCreated(ctx, payload)) kick(ctx);
    },
    "orders/cancelled"(ctx, payload) {
      if (recordCancelled(ctx, payload)) kick(ctx);
    },
    "orders/edited"(ctx, payload) {
      if (recordTouched(ctx, payload?.order_edit?.order_id, true)) kick(ctx);
    },
    "refunds/create"(ctx, payload) {
      if (recordTouched(ctx, payload?.order_id)) kick(ctx);
    },
  },

  events: {
    // A buyer cancellation took effect (features/cancellation). Capacity is
    // an absolute count per order, never a running total, so this, the
    // Shopify webhooks for the same change and the confirming read can
    // arrive in any order and any number of times: the units of a cancelled
    // order are released exactly once. A whole order is released at once.
    // Removed lines are released by the read this asks for.
    "preorder.cancelled"(ctx, event) {
      const changed = event?.whole
        ? recordCancelled(ctx, { id: event.orderId })
        : recordTouched(ctx, event?.orderId);
      if (changed) kick(ctx);
    },
  },

  async tick(ctx) {
    const { d, shop } = ctx;
    if (!d.one("SELECT 1 FROM quantity_caps_rules WHERE shop=?", shop)) return;
    let failure;
    for (const step of [
      () => confirmOrders(ctx, 10),
      () => sweep(ctx),
      () => enforce(ctx),
      () => detectCheckout(ctx),
      // After enforce, so a pause that just took effect is announced now.
      () => notify(ctx),
    ])
      try {
        await step();
      } catch (error) {
        failure ??= error;
      }
    // A cleared rule goes once its guard is confirmed off, or was never set.
    for (const rule of d.all(
      "SELECT * FROM quantity_caps_rules WHERE shop=? AND sync='idle'",
      shop,
    ))
      if (
        retired(rule) &&
        (rule.confirmed == null || rule.confirmed === rule.wanted)
      )
        d.run(
          "DELETE FROM quantity_caps_rules WHERE shop=? AND id=?",
          shop,
          rule.id,
        );
    if (failure) throw failure;
  },

  erase: {
    // The shop's rows go with the stores row. Nothing is held per customer:
    // an order record carries a keyed digest, a sealed order ID and units.
    order: (ctx, order) => eraseOrder(ctx, order),
  },
  expire,
  panel: "panel.html",
};
