// Read model for the public API. It mirrors the storefront proxy
// (/proxy/cart and /proxy/status in server.js) so a custom storefront and
// the theme block always agree. Nothing here returns buyer data.
import { z } from "zod";
import { publicPlans } from "../../campaigns.js";

// Same window as the pending alert lifetime in alerts.js.
const pendingLifetime = 90 * 86400000;
const marks = (list) => list.map(() => "?").join(",");
export const productGid = (id) => "gid://shopify/Product/" + id;
export const variantGid = (id) => "gid://shopify/ProductVariant/" + id;
const tail = (gid) => (gid ? gid.split("/").pop() : null);

// The mail gate used by the storefront proxy (mailFor in server.js).
export function mailReady(env, shop) {
  return Boolean(
    (env.localInbox && shop === "themelizard.myshopify.com") ||
    (env.RESEND_API_KEY &&
      env.MAIL_FROM &&
      (env.NODE_ENV === "production" ||
        z.email().safeParse(env.QA_INBOX).success)),
  );
}

// Offers are only reported from a catalog synced in the last ten minutes.
export function catalogFresh(d, shop, now) {
  return Boolean(
    d.one(
      `select 1 from catalog_health h join stores s using(shop)
       where shop=? and h.state='ready' and h.completed between ? and ?
       and s.dirty=0`,
      shop,
      now - 600000,
      now,
    ),
  );
}

function describe(row, id, active, mail) {
  const waitlist = Boolean(mail && row?.enabled && row.url);
  const open = Boolean(
    waitlist && row.stock != null && row.stock <= 0 && !row.pending,
  );
  let mode;
  if (active) mode = "preorder";
  else if (row?.pending || row?.plan || row?.owned) mode = "blocked";
  else if (!row?.url || row.stock == null || row.planonly) mode = "unmanaged";
  else mode = open ? "alert" : "native";
  return {
    id,
    gid: variantGid(id),
    productId: tail(row?.product_gid),
    mode,
    offer: active
      ? {
          sellingPlanId: "gid://shopify/SellingPlan/" + row.plan,
          expectedShipDate: active.eta,
          endsAt: active.ends ? new Date(active.ends).toISOString() : null,
        }
      : null,
    waitlist: { enabled: waitlist, open, count: row?.waiting ?? 0 },
  };
}

const select = `select i.id,i.product_gid,i.plan,i.planonly,i.url,i.stock,
  r.id is not null as owned,p.id is not null as pending,
  coalesce(a.enabled,1) as enabled,
  (select count(*) from alerts w where w.shop=i.shop and w.id=i.id
    and w.sent is null and w.attempt<7 and w.created>?) as waiting
  from items i left join protections r using(shop,id)
  left join pending_plans p using(shop,id)
  left join alert_preferences a using(shop,id)`;

// within(shop, kind) is the plan limit pause (ctx.withinPlan): at a limit no
// new preorder is offered and no new signup is accepted, as on /proxy/status.
const always = () => true;
function build(d, env, shop, rows, ids, now, within = always) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const products = [
    ...new Set(
      rows
        .filter((r) => r.plan && r.product_gid)
        .map((r) => tail(r.product_gid)),
    ),
  ];
  const live = new Map();
  for (let at = 0; within(shop, "orders") && at < products.length; at += 50)
    for (const line of publicPlans(d, shop, products.slice(at, at + 50), now))
      live.set(line.id, line);
  const mail = mailReady(env, shop) && within(shop, "alerts");
  return ids.map((id) => describe(byId.get(id), id, live.get(id), mail));
}

export function variantStates(d, env, shop, ids, now, within) {
  const rows = d.all(
    `${select} where i.shop=? and i.id in (${marks(ids)})`,
    now - pendingLifetime,
    shop,
    ...ids,
  );
  return build(d, env, shop, rows, ids, now, within);
}

const productPageSize = 250;
// A waitlist or plan
// belonging to a later variant must also be visible on the first page.
export function productState(d, env, shop, productId, now, within, after = "") {
  const rows = d.all(
    `${select} where i.shop=? and i.product_gid=? order by i.id`,
    now - pendingLifetime,
    shop,
    productGid(productId),
  );
  if (!rows.length) return null;
  const variants = build(
    d,
    env,
    shop,
    rows,
    rows.map((row) => row.id),
    now,
    within,
  );
  const remaining = variants.filter((v) => v.id > after);
  const page = remaining.slice(0, productPageSize);
  const dates = variants
    .filter((v) => v.offer)
    .map((v) => v.offer.expectedShipDate)
    .sort();
  return {
    id: productId,
    gid: productGid(productId),
    preorderActive: dates.length > 0,
    earliestShipDate: dates[0] ?? null,
    waitlistEnabled: variants.some((v) => v.waitlist.enabled),
    waitlistCount: variants.reduce((sum, v) => sum + v.waitlist.count, 0),
    variants: page,
    next: remaining.length > productPageSize ? page.at(-1).id : null,
  };
}

// Variants that carry a plan, in id order, reduced to the offers that are
// live right now. A page can therefore hold fewer rows than its limit.
export function offerPage(d, env, shop, after, limit, now, within) {
  const rows = d.all(
    `${select} where i.shop=? and i.plan is not null and i.id>?
     order by i.id limit ?`,
    now - pendingLifetime,
    shop,
    after,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const offers = build(
    d,
    env,
    shop,
    page,
    page.map((row) => row.id),
    now,
    within,
  ).filter((variant) => variant.offer);
  return { offers, next: rows.length > limit ? page.at(-1).id : null };
}

// Counts only. Addresses never leave the vault through this API.
export function waitlistPage(d, shop, after, limit, now) {
  const rows = d.all(
    `select w.id,i.product_gid,count(*) as count from alerts w
     join items i on i.shop=w.shop and i.id=w.id
     where w.shop=? and w.id>? and w.sent is null and w.attempt<7 and w.created>?
     group by w.id order by w.id limit ?`,
    shop,
    after,
    now - pendingLifetime,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    variants: page.map((row) => ({
      id: row.id,
      gid: variantGid(row.id),
      productId: tail(row.product_gid),
      count: row.count,
    })),
    next: rows.length > limit ? page.at(-1).id : null,
  };
}
