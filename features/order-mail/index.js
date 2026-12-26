// Preorder confirmation email (parity row 39, email part; requirement 5.4.9).
//
// orders/create and orders/paid are recorded durably and nothing else happens
// in the webhook. Both are needed: an order that is not paid in full at
// checkout (a deposit, a payment due later, a payment still pending) gets no
// orders/paid event until much later, and its buyer must still receive the
// cancellation link straight away (requirement 5.4.8). One row per order,
// whichever event comes first.
// The worker then reads the order from Shopify, and when a line is on one of
// this shop's preorder selling plans it sends the buyer one confirmation with
// the items, the expected ship date, what was charged and the
// "Manage or cancel your preorder" link from the cancellation feature.
//
// Privacy: a queued row holds the order ID and the composed message sealed
// with the vault, only until the message is resolved (at most about a day).
// Afterwards a row holds keyed digests and a state, and is deleted after 30
// days. No address, name or order number is logged.
import { createHmac } from "node:crypto";
import { z } from "zod";
import { retryWindow } from "../../mail.js";
import { confirmation, localeOf } from "./copy.js";
import { manageLink } from "./manage.js";
import { applyHtmlTemplate } from "../html-templates/render.js";
import { enabled as wideLanguages } from "../i18n/t.js";
import { noticeLanguage } from "../i18n/buyer.js";

const retention = 30 * 86400000;
const lease = 600000;
// Retries are bounded by time, not by a count: a row stays queued until the
// provider's idempotency window (retryWindow, measured from the paid event)
// has passed, where deliver() closes it. A Shopify or mail outage of several
// hours therefore delays a confirmation instead of dropping it.
const ceiling = 30 * 60000;
// ctx.mail.send allows six submissions per message. The waits between them
// are spread over the window (about 17 hours in all) instead of being spent
// within the first half hour.
const submissions = 6;
const spacing = [60000, 600000, 3600000, 4 * 3600000, 12 * 3600000];
// orders/create arrives while the payment may still be settling. The read
// waits this long so "Charged" shows the real amount. A paid event makes the
// order due at once.
export const settle = 120000;
const orderGid = /^gid:\/\/shopify\/Order\/[1-9]\d{0,22}$/;
const numericId = z.union([
  z.int().positive(),
  z.string().regex(/^[1-9]\d{0,22}$/),
]);
// Only the fields this feature uses. Everything else in the order payload,
// including the buyer's address, is ignored and never stored.
const paid = z.object({
  admin_graphql_api_id: z.string().regex(orderGid),
  customer: z.object({ id: numericId.optional() }).nullish(),
});

// https://shopify.dev/docs/api/admin-graphql/latest/objects/Order
// https://shopify.dev/docs/api/admin-graphql/latest/objects/LineItem
// No per-line amount is read. LineItem.discountedTotalSet leaves out
// order-level discounts and, by default, discount codes, and it covers the
// original quantity, so it can exceed what the buyer paid. The order-level
// totalReceivedSet is exact and is the only amount shown.
export const orderQuery = `query OrderMailOrder($id:ID!,$after:String){
 shop{name}
 order(id:$id){
   id name email test createdAt cancelledAt customerLocale
   totalReceivedSet{presentmentMoney{amount currencyCode}}
   totalOutstandingSet{presentmentMoney{amount currencyCode}}
   lineItems(first:50,after:$after){
     nodes{name currentQuantity sellingPlan{name sellingPlanId}}
     pageInfo{hasNextPage endCursor}
   }
 }
}`;

export function digest(env, kind, shop, value) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  return createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(["order-mail-v1", kind, shop, String(value)]))
    .digest("hex");
}

function close(ctx, key, state) {
  ctx.d.run(
    `UPDATE order_mail_jobs SET state=?,order_ref=NULL,message=NULL,updated=?
     WHERE shop=? AND key=? AND state='pending'`,
    state,
    Date.now(),
    ctx.shop,
    key,
  );
}

// Read the order and compose the message once. Returns a closing state, or
// the message to send. Read-only towards Shopify, so it may run again after
// an interrupted pass.
async function prepare(ctx, row) {
  const { d, v, env, shop } = ctx;
  v.audit(shop, "order_confirmation");
  const id = v.open(shop, row.order_ref);
  const lines = [];
  let after = null,
    order,
    store,
    others = false;
  do {
    const data = await ctx.g(orderQuery, { id, after });
    order = data?.order;
    store = data?.shop?.name;
    // A just-paid order can be briefly unreadable. Look again before giving up.
    if (!order?.id && ctx.now - row.created < 300000)
      throw Error("Order not readable yet");
    if (!order?.id || order.cancelledAt) return "inactive";
    // Outside production only test orders may produce mail.
    if (env.NODE_ENV !== "production" && !order.test) return "blocked";
    for (const line of order.lineItems.nodes) {
      if (!(line.currentQuantity > 0)) continue;
      const plan = /^gid:\/\/shopify\/SellingPlan\/(\d+)$/.exec(
        line.sellingPlan?.sellingPlanId,
      )?.[1];
      if (
        !plan ||
        !d.one("SELECT 1 FROM plans WHERE shop=? AND plan=?", shop, plan)
      ) {
        others = true;
        continue;
      }
      lines.push({
        title: line.name,
        count: line.currentQuantity,
        ships:
          /^Preorder · ships (\d{4}-\d{2}-\d{2})$/.exec(
            line.sellingPlan.name,
          )?.[1] ?? null,
      });
    }
    after = order.lineItems.pageInfo?.hasNextPage
      ? order.lineItems.pageInfo.endCursor
      : null;
  } while (after);
  if (!lines.length) return "unaffected";
  if (
    ctx.cancellationAuthority &&
    !ctx.cancellationAuthority.bind(shop, id.split("/").pop(), order)
  )
    return "blocked";
  if (!z.email().max(254).safeParse(order.email).success) return "no_contact";
  const manage = await manageLink({ d, v, env }, shop, id);
  // With FEATURE_I18N: the order's language in any of the app's languages,
  // then the customer's, then the shop's primary language. The composed
  // message is stored below, so a retry never resolves it again.
  const locale = wideLanguages(env)
    ? await noticeLanguage(d, env, shop, {
        orderLocale: order.customerLocale ?? null,
        g: ctx.g,
        orderId: id,
      })
    : localeOf(order.customerLocale);
  const dated = lines.filter((line) => line.ships);
  const message = {
    to: order.email,
    // A merchant's own HTML template for confirmations
    // (features/html-templates) replaces the HTML part. It returns the
    // built-in message unchanged when that feature is off, when no template
    // is published, or when rendering fails.
    ...applyHtmlTemplate(
      d,
      shop,
      env,
      "confirmation",
      {
        order: order.name,
        when: dated.map((line) => line.ships).sort()[0],
        lines: lines.map((line) => ({
          count: line.count,
          title: line.title,
          ...(line.ships ? { when: line.ships } : {}),
        })),
        ...(manage ? { manage } : {}),
        locale,
      },
      confirmation(locale, {
        store: store || shop.split(".")[0],
        order: order.name,
        lines,
        others,
        charged: order.totalReceivedSet?.presentmentMoney ?? null,
        outstanding: order.totalOutstandingSet?.presentmentMoney ?? null,
        manage,
      }),
    ),
  };
  // Stored before the first request, so that a retry carries the identical
  // payload even if the order or the link changes in between.
  d.run(
    "UPDATE order_mail_jobs SET message=?,updated=? WHERE shop=? AND key=? AND state='pending'",
    v.seal(shop, message),
    Date.now(),
    shop,
    row.key,
  );
  return message;
}

async function deliver(ctx, row) {
  const { d, v, shop } = ctx;
  if (ctx.now - row.created >= retryWindow)
    // Too late for a confirmation. If a request ever left, its outcome is
    // unknown for good and it is never sent under a new key.
    return d.one(
      "SELECT 1 FROM feature_mail WHERE shop=? AND feature=? AND key=?",
      shop,
      ctx.feature,
      row.key,
    )
      ? "uncertain"
      : "expired";
  if (row.message && ctx.cancellationAuthority) {
    const id = v.open(shop, row.order_ref);
    const numeric = id.split("/").pop();
    if (!ctx.cancellationAuthority.covers(shop, numeric)) {
      // An already composed retry can predate the order binding migration.
      // Recover the grant without altering its provider idempotency payload.
      const { order } = await ctx.g(orderQuery, { id, after: null });
      if (!order) throw Error("Order not readable yet");
      if (
        order.cancelledAt ||
        !ctx.cancellationAuthority.bind(shop, numeric, order)
      )
        return "blocked";
    }
  }
  const message = row.message
    ? v.open(shop, row.message)
    : await prepare(ctx, row);
  if (typeof message === "string") return message;
  const result = await ctx.mail.send(
    shop,
    { key: row.key, ...message },
    // A shop on Klaviyo delivery (features/klaviyo) hands it to Klaviyo.
    { kind: "placed" },
  );
  return (
    {
      accepted: "sent",
      failed: "failed",
      changed: "failed",
      blocked: "blocked",
    }[result] ?? "pending"
  );
}

// The orders/create handler (see the note in "webhooks" below).
export const created = (ctx, payload) => queue(ctx, payload, settle);

function queue(ctx, payload, wait) {
  const parsed = paid.safeParse(payload);
  // A malformed event never becomes valid. Do not ask for a redelivery.
  if (!parsed.success) return;
  const { d, v, env, shop } = ctx;
  const id = parsed.data.admin_graphql_api_id;
  const customer = parsed.data.customer?.id;
  const tag = digest(env, "order", shop, id);
  d.run(
    `INSERT OR IGNORE INTO order_mail_jobs(shop,key,order_tag,customer_tag,order_ref,retry,created,updated)
     SELECT shop,?,?,?,?,?,?,? FROM stores WHERE shop=?`,
    tag,
    tag,
    customer === undefined ? null : digest(env, "customer", shop, customer),
    v.seal(shop, id),
    ctx.now + wait,
    ctx.now,
    ctx.now,
    shop,
  );
  // Paid: a row that is only waiting for the payment to settle is due now.
  // A row that was already tried keeps its backoff.
  if (!wait)
    d.run(
      `UPDATE order_mail_jobs SET retry=? WHERE shop=? AND key=? AND state='pending'
         AND attempt=0 AND message IS NULL AND retry>? AND retry<=created+?`,
      ctx.now,
      shop,
      tag,
      ctx.now,
      settle,
    );
}

export default {
  name: "order-mail",
  flag: "FEATURE_ORDER_MAIL",

  migrate(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS order_mail_jobs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,
      order_tag TEXT NOT NULL,customer_tag TEXT,
      order_ref TEXT,message TEXT,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
        ('pending','sent','uncertain','failed','blocked','inactive','unaffected','no_contact','expired','erased')),
      attempt INTEGER NOT NULL DEFAULT 0,retry INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,key));
    CREATE INDEX IF NOT EXISTS order_mail_due ON order_mail_jobs(shop,retry) WHERE state='pending';
    CREATE INDEX IF NOT EXISTS order_mail_age ON order_mail_jobs(shop,created);
    CREATE INDEX IF NOT EXISTS order_mail_order ON order_mail_jobs(shop,order_tag);
    `);
  },

  webhooks: {
    // One row per order, however often Shopify delivers either event. The
    // handlers only record. The worker decides whether the order is a
    // preorder, because the webhook payload does not carry selling plans.
    "orders/paid": (ctx, payload) => queue(ctx, payload, 0),
    // orders/paid is not sent at checkout for an order whose payment is only
    // authorized, pending or a deposit. Its confirmation, with the cancel
    // link, starts here after a settling delay. A later orders/paid for the
    // same order never sends a second email.
    "orders/create": created,
  },

  async tick(ctx) {
    const { d, shop } = ctx;
    const now = Date.now();
    for (const row of d.all(
      "SELECT * FROM order_mail_jobs WHERE shop=? AND state='pending' AND retry<=? ORDER BY created LIMIT 5",
      shop,
      now,
    )) {
      // Lease the row so that an interrupted pass does not spin on it.
      if (
        !d.run(
          "UPDATE order_mail_jobs SET retry=? WHERE shop=? AND key=? AND attempt=? AND state='pending'",
          now + lease,
          shop,
          row.key,
          row.attempt,
        ).changes
      )
        continue;
      let state;
      try {
        state = await deliver(ctx, row);
      } catch {
        state = "pending";
      }
      // How many requests have left for this message, if any.
      const sent =
        state === "pending"
          ? d.one(
              "SELECT state,attempts FROM feature_mail WHERE shop=? AND feature=? AND key=?",
              shop,
              ctx.feature,
              row.key,
            )
          : null;
      if (sent?.attempts >= submissions)
        // The submission budget is spent. After a definite throttle nothing
        // was delivered. Otherwise a request may have arrived, and that stays
        // unknown.
        state = sent.state === "retry" ? "failed" : "uncertain";
      if (state === "pending")
        d.run(
          "UPDATE order_mail_jobs SET attempt=attempt+1,retry=?,updated=? WHERE shop=? AND key=? AND state='pending'",
          Date.now() +
            (sent
              ? spacing[Math.min(sent.attempts, spacing.length) - 1]
              : Math.min(60000 * 2 ** Math.min(row.attempt, 10), ceiling)),
          Date.now(),
          shop,
          row.key,
        );
      else close(ctx, row.key, state);
      if (["failed", "uncertain", "expired"].includes(state))
        console.error("Order confirmation", state);
    }
  },

  erase: {
    // customers/redact. The row keeps only keyed digests, so that a late
    // redelivery of the paid event cannot queue the order again.
    customer(ctx, payload) {
      const id = numericId.safeParse(payload?.customer?.id);
      if (!id.success) return;
      ctx.d.run(
        `UPDATE order_mail_jobs SET state='erased',order_ref=NULL,message=NULL,updated=?
         WHERE shop=? AND customer_tag=?`,
        Date.now(),
        ctx.shop,
        digest(ctx.env, "customer", ctx.shop, id.data),
      );
    },
    order(ctx, orderId) {
      ctx.d.run(
        `UPDATE order_mail_jobs SET state='erased',order_ref=NULL,message=NULL,updated=?
         WHERE shop=? AND order_tag=?`,
        Date.now(),
        ctx.shop,
        digest(ctx.env, "order", ctx.shop, "gid://shopify/Order/" + orderId),
      );
    },
  },

  // Retention. A row older than 30 days is deleted whatever its state. Sealed
  // content left on a row that can no longer be sent is cleared first.
  expire(ctx) {
    const { d, shop, now } = ctx;
    d.run(
      `UPDATE order_mail_jobs SET state='expired',order_ref=NULL,message=NULL,updated=?
       WHERE shop=? AND state='pending' AND created<=?`,
      now,
      shop,
      now - 2 * retryWindow,
    );
    return (
      d.run(
        `DELETE FROM order_mail_jobs WHERE shop=? AND rowid IN (
          SELECT rowid FROM order_mail_jobs WHERE shop=? AND created<=? LIMIT 500)`,
        shop,
        shop,
        now - retention,
      ).changes === 500
    );
  },
};
