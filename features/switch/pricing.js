// Side-by-side monthly cost for a merchant's own volumes.
//
// No price is hard-coded. Ours come from SWITCH_PLANS and must equal the
// plans in Shopify managed pricing. Another app's published prices come
// from SWITCH_COMPETITOR_PLANS with the date they were read, and the
// merchant's own bill always takes precedence over a published list.
//
//   SWITCH_PLANS='[{"name":"Free","price":0,"orders":25,"alerts":100},
//                  {"name":"Lite","price":9,"orders":100,"alerts":1000,"extraOrder":0.1}]'
//   SWITCH_COMPETITOR_PLANS='{"stoq":{"asOf":"2026-12-01","plans":[...]}}'
//
// orders and alerts are the monthly amounts included; null means unlimited.
// extraOrder and extraAlert are the price of each unit above the included
// amount; without one, a plan cannot serve a higher volume. Prices in USD.
import { z } from "zod";

export const sources = ["stoq", "preorder_app", "waitlist_app"];

const money = z.number().min(0).max(100000);
const included = z.number().int().min(0).max(100000000).nullable();
const plan = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 +-]{0,39}$/),
  price: money,
  orders: included,
  alerts: included,
  extraOrder: money.optional(),
  extraAlert: money.optional(),
});
const planList = z.array(plan).min(1).max(12);
const competitors = z.partialRecord(
  z.enum(sources),
  z.strictObject({ asOf: z.iso.date(), plans: planList }),
);

function read(schema, value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export const ourPlans = (env) => read(planList, env.SWITCH_PLANS);
export const competitorPlans = (env) =>
  read(competitors, env.SWITCH_COMPETITOR_PLANS) ?? {};

const cents = (value) => Math.round(value * 100) / 100;

// The cheapest plan that can serve these volumes, or null when none can.
export function cheapest(plans, orders, alerts) {
  let best = null;
  for (const candidate of plans) {
    let monthly = candidate.price;
    let fits = true;
    for (const [used, limit, extra] of [
      [orders, candidate.orders, candidate.extraOrder],
      [alerts, candidate.alerts, candidate.extraAlert],
    ]) {
      if (limit === null || used <= limit) continue;
      if (extra === undefined) fits = false;
      else monthly += (used - limit) * extra;
    }
    if (fits && (!best || monthly < best.monthly))
      best = { plan: candidate.name, monthly: cents(monthly) };
  }
  return best;
}

// difference is what the merchant would save each month with us. It is
// negative when we would cost more, and the panel says so plainly.
export function compare(env, { source, orders, alerts, current }) {
  const mine = ourPlans(env);
  const ours = mine ? cheapest(mine, orders, alerts) : null;
  const listed = competitorPlans(env)[source];
  let theirs = null;
  if (current !== undefined)
    theirs = { plan: null, monthly: cents(current), basis: "entered" };
  else if (listed) {
    const found = cheapest(listed.plans, orders, alerts);
    if (found) theirs = { ...found, basis: "listed", asOf: listed.asOf };
  }
  return {
    volumes: { orders, alerts },
    ours,
    theirs,
    difference: ours && theirs ? cents(theirs.monthly - ours.monthly) : null,
  };
}
