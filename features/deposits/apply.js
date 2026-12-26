// Put deposit or promotion terms on a published preorder plan, and change
// the balance date later. Intent is recorded in deposits_plans before the
// Shopify write, the result is confirmed by reading, and an unconfirmed
// write is never sent again: reconcile() reads until Shopify shows either
// the wanted terms or, after a quiet period, the old ones.
import {
  balanceDay,
  billingPolicy,
  changeTerms,
  description,
  matches,
  payInFull,
  pricingPolicies,
  readPlan,
  refusal,
  termsInput,
} from "./plan.js";
import { queueMove, shortNotice } from "./move.js";

const settleWindow = 300000;

// The product page block (preorder.liquid, stock.js), the cart review and the
// headless SDK now sell and describe a plan with a deposit: the amount due
// today, the balance and the day it is charged (storefront-deposit.test.mjs).
// A storefront still running an older version of the theme extension puts
// such a plan in its error state and disables the buy button, and none of
// this was seen in a real theme. So the switch stays: until the owner has
// deployed the extension, checked a deposit plan on a development store
// (docs/verification/deposits.md) and set DEPOSITS_STOREFRONT=1, only terms
// without a deposit (a preorder discount) can be applied. The quick-view
// dialog (quick.js) still sells pay-in-full plans only and sends the buyer
// of a deposit plan to the product page.
export const storefrontReady = (env) => env?.DEPOSITS_STOREFRONT === "1";
const parse = (value) => (value ? termsInput.parse(JSON.parse(value)) : null);
const planRow = (ctx, plan) =>
  ctx.d.one(
    "SELECT * FROM deposits_plans WHERE shop=? AND plan=?",
    ctx.shop,
    plan,
  );

// Move open orders to a confirmed new balance date. A later date postpones
// the app's charge here and now. An order is never charged earlier than
// the date its buyer knows: the worker (move.js) moves the date on the
// Shopify order, tells the buyer, and only then brings a charge forward.
function moveOrders(ctx, plan, terms, eta) {
  const day = balanceDay(terms, eta);
  if (!day) return;
  const at = Date.parse(day + "T12:00:00Z");
  // An order with lines of several deposit plans keeps the single date
  // Shopify gave it: one plan's new date does not speak for the others.
  const open = ctx.d
    .all(
      "SELECT * FROM deposits_orders WHERE shop=? AND plan=? AND state='scheduled'",
      ctx.shop,
      plan,
    )
    .filter((order) => {
      try {
        return (JSON.parse(order.plans ?? "[]")?.length ?? 0) <= 1;
      } catch {
        return false;
      }
    });
  for (const order of open) {
    const due = Math.max(at, order.agreed ?? 0);
    ctx.d.run(
      "UPDATE deposits_orders SET mode=?,due=?,next=?,updated=? WHERE shop=? AND order_id=?",
      terms.balance.mode,
      due,
      due,
      ctx.now,
      ctx.shop,
      order.order_id,
    );
    if (due !== order.due)
      ctx.d.run(
        "INSERT INTO deposits_events(shop,order_id,at,kind,detail) VALUES(?,?,?,?,?)",
        ctx.shop,
        order.order_id,
        ctx.now,
        "moved",
        JSON.stringify({ due, cause: "balance_date" }),
      );
    queueMove(ctx, order, at);
  }
}

// Decide an in-flight change by reading Shopify. Returns the row's state,
// or null when the row is gone.
export async function reconcile(ctx, g, row) {
  const item = ctx.d.one(
    "SELECT * FROM items WHERE shop=? AND id=?",
    ctx.shop,
    row.id,
  );
  const revert = () => {
    // Back to what was last confirmed. Without that, there was no deposit.
    if (row.terms)
      ctx.d.run(
        "UPDATE deposits_plans SET state='active',wanted=NULL,move_orders=0,updated=? WHERE shop=? AND plan=?",
        ctx.now,
        ctx.shop,
        row.plan,
      );
    else
      ctx.d.run(
        "DELETE FROM deposits_plans WHERE shop=? AND plan=?",
        ctx.shop,
        row.plan,
      );
    return row.terms ? "active" : null;
  };
  // The plan was paused or replaced: nothing left to change.
  if (!item || item.plan !== row.plan || item.groupid !== row.groupid)
    return revert();
  const plan = await readPlan(g, item);
  const wanted = parse(row.wanted);
  if (wanted && matches(plan, wanted, item.eta)) {
    ctx.d.atomic(() => {
      ctx.d.run(
        "UPDATE deposits_plans SET state='active',terms=wanted,wanted=NULL,eta=?,move_orders=0,updated=? WHERE shop=? AND plan=?",
        item.eta,
        ctx.now,
        ctx.shop,
        row.plan,
      );
      if (row.move_orders) moveOrders(ctx, row.plan, wanted, item.eta);
    });
    return "active";
  }
  if (matches(plan, parse(row.terms) ?? payInFull, item.eta)) {
    if (row.state === "mismatch") return revert();
    // The write has not landed. Only a fresh negative read after a quiet
    // period releases the intent, and then a new change is a new decision.
    return ctx.now - row.updated > settleWindow ? revert() : "intended";
  }
  ctx.d.run(
    "UPDATE deposits_plans SET state='mismatch',updated=? WHERE shop=? AND plan=?",
    ctx.now,
    ctx.shop,
    row.plan,
  );
  return "mismatch";
}

// Bounded reconciliation for the worker.
export async function reconcilePlans(ctx, g) {
  const rows = ctx.d.all(
    `SELECT * FROM deposits_plans WHERE shop=? AND
       (state='intended' OR (state='mismatch' AND updated<=?))
     ORDER BY updated LIMIT 5`,
    ctx.shop,
    ctx.now - 600000,
  );
  for (const row of rows) {
    try {
      await reconcile(ctx, g, row);
    } catch {
      console.error("Deposit terms need reconciliation");
    }
  }
}

function target(ctx, { id, plan }) {
  const item = ctx.d.one(
    "SELECT * FROM items WHERE shop=? AND id=?",
    ctx.shop,
    id,
  );
  if (!item?.plan || item.plan !== plan || !item.groupid || !item.eta)
    ctx.fail("not_published", 409);
  if (
    ctx.d.one(
      "SELECT 1 FROM pending_plans WHERE shop=? AND id=?",
      ctx.shop,
      id,
    ) ||
    ctx.d.one(
      "SELECT 1 FROM offer_changes WHERE shop=? AND id=? AND operation='publish' AND phase='pending'",
      ctx.shop,
      id,
    )
  )
    ctx.fail("publication_pending", 409);
  if (Date.parse(item.eta + "T12:00:00Z") <= ctx.now) ctx.fail("ended", 409);
  return item;
}
async function settled(ctx, g, plan) {
  let row = planRow(ctx, plan);
  if (row?.state === "intended") {
    await reconcile(ctx, g, row);
    row = planRow(ctx, plan);
    if (row?.state === "intended") ctx.fail("awaiting_reconciliation", 409);
  }
  return row;
}
const price = (ctx, id) =>
  ctx.d.one(
    "SELECT price FROM catalog_meta WHERE shop=? AND id=?",
    ctx.shop,
    id,
  )?.price;

async function write(ctx, g, item, plan) {
  const {
    sellingPlanGroupUpdate: { userErrors },
  } = await g(changeTerms, {
    id: item.groupid,
    input: {
      sellingPlansToUpdate: [
        { id: "gid://shopify/SellingPlan/" + item.plan, ...plan },
      ],
    },
  });
  return userErrors.length === 0;
}

// Ordinary refusals come back as { ok: false, reason } with status 200, so
// the panel can explain them (see features/README.md).
export async function applyTerms(ctx, g, { id, plan, terms }) {
  const item = target(ctx, { id, plan });
  if (terms.deposit.type !== "full" && !storefrontReady(ctx.env))
    return { ok: false, reason: "storefront_unsupported" };
  const row = await settled(ctx, g, plan);
  if (row)
    return {
      ok: false,
      reason: row.state === "mismatch" ? "mismatch" : "already_applied",
    };
  const why = refusal(terms, {
    price: price(ctx, id),
    eta: item.eta,
    now: ctx.now,
  });
  if (why) return { ok: false, reason: why };
  // Start only from the plan publish() created: paid in full, no discount.
  let current;
  try {
    current = await readPlan(g, item);
  } catch {
    return { ok: false, reason: "plan_changed" };
  }
  if (!matches(current, payInFull, item.eta))
    return { ok: false, reason: "plan_changed" };
  ctx.d.run(
    "INSERT INTO deposits_plans(shop,plan,id,groupid,state,wanted,eta,created,updated) VALUES(?,?,?,?,'intended',?,?,?,?)",
    ctx.shop,
    plan,
    id,
    item.groupid,
    JSON.stringify(terms),
    item.eta,
    ctx.now,
    ctx.now,
  );
  const policies = pricingPolicies(terms);
  const accepted = await write(ctx, g, item, {
    description: description(terms, item.eta),
    billingPolicy: billingPolicy(terms, item.eta),
    ...(policies.length ? { pricingPolicies: policies } : {}),
  });
  if (!accepted) {
    ctx.d.run(
      "DELETE FROM deposits_plans WHERE shop=? AND plan=? AND state='intended'",
      ctx.shop,
      plan,
    );
    return { ok: false, reason: "rejected" };
  }
  const state = await reconcile(ctx, g, planRow(ctx, plan));
  return state === "active"
    ? { ok: true }
    : { ok: false, reason: "unconfirmed" };
}

export async function changeBalance(ctx, g, { id, plan, balance, orders }) {
  const item = target(ctx, { id, plan });
  const row = await settled(ctx, g, plan);
  if (!row) return { ok: false, reason: "no_deposit" };
  if (row.state === "mismatch") return { ok: false, reason: "mismatch" };
  const terms = parse(row.terms);
  if (terms.deposit.type === "full") return { ok: false, reason: "no_deposit" };
  const wanted = { ...terms, balance };
  if (
    balanceDay(wanted, item.eta) === balanceDay(terms, item.eta) &&
    balance.mode === terms.balance.mode
  )
    return { ok: false, reason: "unchanged" };
  const why = refusal(wanted, {
    price: price(ctx, id),
    eta: item.eta,
    now: ctx.now,
  });
  if (why) return { ok: false, reason: why };
  // An earlier date for orders already placed needs seven days' notice.
  if (
    orders &&
    shortNotice(
      ctx,
      plan,
      Date.parse(balanceDay(wanted, item.eta) + "T12:00:00Z"),
    )
  )
    return { ok: false, reason: "short_notice" };
  let current;
  try {
    current = await readPlan(g, item);
  } catch {
    return { ok: false, reason: "plan_changed" };
  }
  if (!matches(current, terms, item.eta))
    return { ok: false, reason: "plan_changed" };
  ctx.d.run(
    "UPDATE deposits_plans SET state='intended',wanted=?,move_orders=?,updated=? WHERE shop=? AND plan=?",
    JSON.stringify(wanted),
    Number(orders),
    ctx.now,
    ctx.shop,
    plan,
  );
  const accepted = await write(ctx, g, item, {
    description: description(wanted, item.eta),
    billingPolicy: billingPolicy(wanted, item.eta),
  });
  if (!accepted) {
    ctx.d.run(
      "UPDATE deposits_plans SET state='active',wanted=NULL,move_orders=0,updated=? WHERE shop=? AND plan=?",
      ctx.now,
      ctx.shop,
      plan,
    );
    return { ok: false, reason: "rejected" };
  }
  const state = await reconcile(ctx, g, planRow(ctx, plan));
  return state === "active" &&
    planRow(ctx, plan).terms === JSON.stringify(wanted)
    ? { ok: true }
    : { ok: false, reason: "unconfirmed" };
}
