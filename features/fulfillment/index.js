// Fulfillment control for preorders (parity rows 21, 22 and 34).
// Contract: features/README.md. Logic and safety notes: engine.js.
//
// Owner tasks (access scopes, Partner Dashboard and shopify.app.example.toml).
// Checked against the 2026-10 Admin GraphQL reference:
//   write_merchant_managed_fulfillment_orders  every fulfillment mutation
//     (fulfillmentOrderOpen, Hold, ReleaseHold, Split, Reschedule and
//     fulfillmentCreate). Each one
//     also requires the staff member's "fulfill and ship orders" permission,
//     which Shopify enforces because the writes use the staff token.
//   read_merchant_managed_fulfillment_orders   every read, also the worker's.
//     The FulfillmentOrder object needs protected customer data access.
//   read_third_party_fulfillment_orders        read only. Without it Shopify
//     does not return fulfillment orders assigned to a fulfillment service,
//     so they are reported as "not_visible" instead of "third_party".
// Cancel and refund (money.js) run the engine of features/cancellation and
// need what that feature needs: write_orders and write_order_edits, and the
// staff member's permission to cancel, edit and refund orders.
// Tester steps for everything that needs a real store:
// docs/verification/fulfillment.md.
import { z } from "zod";
import {
  closeIfComplete,
  inspect,
  migrate,
  orderTag,
  progress,
  reconcile,
  retention,
  run,
} from "./engine.js";
import { cancelReasons } from "../cancellation/engine.js";
import { cancel, moneyEnabled, preview, refund } from "./money.js";

const orderId = z.string().regex(/^[1-9]\d{0,19}$/);
const jobId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const start = z
  .strictObject({
    action: z.literal("fulfillmentStart"),
    // Chosen by the browser once per intended job, so a repeated request
    // (lost response, double click) finds the job instead of making another.
    request: jobId,
    kind: z.enum(["hold", "release", "split", "reschedule", "fulfill"]),
    orders: z
      .array(orderId)
      .min(1)
      .max(100)
      .refine((list) => new Set(list).size === list.length),
    // A whole worksheet batch is the orders of one ship date and variant.
    variant: z
      .string()
      .regex(/^[1-9]\d{0,19}$/)
      .optional(),
    release: z.iso.date().optional(),
    date: z.iso.date().optional(),
    // Mark as fulfilled only. Shopify emails the buyer when notify is true.
    notify: z.boolean().optional(),
    // One parcel, so only for a job of one order.
    tracking: z
      .strictObject({
        number: z.string().trim().min(1).max(120),
        company: z.string().trim().min(1).max(80).optional(),
        url: z
          .url({ protocol: /^https?$/ })
          .max(500)
          .optional(),
      })
      .optional(),
  })
  .refine((body) => (body.kind === "reschedule") === Boolean(body.date))
  .refine(
    (body) =>
      body.kind === "fulfill" ||
      (body.notify === undefined && body.tracking === undefined),
  )
  .refine((body) => !body.tracking || body.orders.length === 1);
const byJob = (action) =>
  z.strictObject({ action: z.literal(action), job: jobId });
const single = z.strictObject({
  action: z.literal("fulfillmentOrder"),
  order: orderId,
});
// A decimal amount as the engine writes it: two or three decimals.
const money = z.string().regex(/^\d{1,12}\.\d{2,3}$/);
const moneyPreview = z.strictObject({
  action: z.literal("fulfillmentMoney"),
  order: orderId,
});
// expect repeats what the preview showed. The engine reads the order again
// and changes nothing when it would now decide anything else.
const moneyCancel = z.strictObject({
  action: z.literal("fulfillmentCancel"),
  order: orderId,
  reason: z.enum(cancelReasons),
  expect: z.strictObject({ mode: z.enum(["full", "partial"]), amount: money }),
});
const moneyRefund = z.strictObject({
  action: z.literal("fulfillmentRefund"),
  order: orderId,
  line: z.string().regex(/^[1-9]\d{0,23}$/),
  expect: money,
});

const day = 86400000;
const findJob = (ctx, id) =>
  ctx.d.one(
    "SELECT * FROM fulfillment_jobs WHERE shop=? AND id=?",
    ctx.shop,
    id,
  );

// Order read access is required by the registry (canReport). The Shopify
// writes use the staff member's own token, so Shopify also enforces the
// "fulfill and ship orders" permission and the app's fulfillment scope.
const access = { canEdit: false, canReport: true };
// The staff session exposes write_orders as canTagOrders. As in the core
// orders report, catalog editing with read-only orders cannot move money.
const moneyAccess = { canEdit: true, canReport: true };
const canManageMoney = (staff) => Boolean(staff.canEdit && staff.canTagOrders);

export default {
  name: "fulfillment",
  flag: "FEATURE_FULFILLMENT",
  migrate,
  actions: {
    fulfillmentStart: {
      ...access,
      handler(ctx) {
        // This action persists a job locally before the first Shopify call.
        if (!ctx.staff.canFulfill) ctx.fail("staff_access", 403);
        const body = start.parse(ctx.body);
        const { request, kind, orders, variant, release, date } = body;
        const { notify, tracking } = body;
        // Shop noon UTC, the same instant the app's selling plans use.
        const time = date ? Date.parse(date + "T12:00:00Z") : null;
        if (time !== null && (time <= ctx.now || time > ctx.now + 730 * day))
          return { ok: false, reason: "date_range" };
        const digest = ctx.token.sign([
          "job",
          kind,
          variant ?? "",
          release ?? "",
          date ?? "",
          ...(kind === "fulfill"
            ? [notify ? "notify" : "", JSON.stringify(tracking ?? null)]
            : []),
          ...orders,
        ]);
        const prior = findJob(ctx, request);
        if (prior) {
          if (prior.digest !== digest) ctx.fail("request_reused", 409);
          return { ok: true, ...progress(ctx, prior) };
        }
        if (
          ctx.d.one(
            "SELECT count(*) n FROM fulfillment_jobs WHERE shop=? AND created>?",
            ctx.shop,
            ctx.now - 3600000,
          ).n >= 60
        )
          return { ok: false, reason: "too_many_jobs" };
        // The whole plan is stored before any Shopify request is made.
        ctx.d.atomic(() => {
          ctx.d.run(
            `INSERT INTO fulfillment_jobs(shop,id,kind,fulfill_at,variant,release,digest,total,created,updated,notify,tracking)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
            ctx.shop,
            request,
            kind,
            time,
            variant ?? null,
            release ?? null,
            digest,
            orders.length,
            ctx.now,
            ctx.now,
            notify ? 1 : 0,
            tracking ? ctx.v.seal(ctx.shop, tracking) : null,
          );
          orders.forEach((id, seq) =>
            ctx.d.run(
              `INSERT INTO fulfillment_targets(shop,job,seq,order_tag,payload,updated)
               VALUES(?,?,?,?,?,?)`,
              ctx.shop,
              request,
              seq,
              orderTag(ctx, id),
              ctx.v.seal(ctx.shop, { id }),
              ctx.now,
            ),
          );
        });
        return { ok: true, ...progress(ctx, findJob(ctx, request)) };
      },
    },
    fulfillmentRun: {
      ...access,
      async handler(ctx) {
        if (!ctx.staff.canFulfill) ctx.fail("staff_access", 403);
        const job = findJob(ctx, byJob("fulfillmentRun").parse(ctx.body).job);
        if (!job) ctx.fail("job_not_found", 404);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        return { ok: true, ...(await run(ctx, job)) };
      },
    },
    fulfillmentStatus: {
      ...access,
      handler(ctx) {
        const job = findJob(
          ctx,
          byJob("fulfillmentStatus").parse(ctx.body).job,
        );
        if (!job) ctx.fail("job_not_found", 404);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        return { ok: true, ...progress(ctx, job) };
      },
    },
    fulfillmentOrder: {
      ...access,
      async handler(ctx) {
        const { order } = single.parse(ctx.body);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        try {
          return await inspect(ctx, order);
        } catch {
          return { ok: false, reason: "shopify_unavailable" };
        }
      },
    },
    // What cancel and refund would do to one order. Reads only.
    fulfillmentMoney: {
      ...moneyAccess,
      handler(ctx) {
        if (!canManageMoney(ctx.staff)) ctx.fail("staff_access", 403);
        const { order } = moneyPreview.parse(ctx.body);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        return preview(ctx, order);
      },
    },
    fulfillmentCancel: {
      ...moneyAccess,
      handler(ctx) {
        if (!canManageMoney(ctx.staff)) ctx.fail("staff_access", 403);
        const body = moneyCancel.parse(ctx.body);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        return cancel(ctx, body);
      },
    },
    fulfillmentRefund: {
      ...moneyAccess,
      handler(ctx) {
        if (!canManageMoney(ctx.staff)) ctx.fail("staff_access", 403);
        const body = moneyRefund.parse(ctx.body);
        ctx.v.audit(ctx.shop, "fulfillment_actions", ctx.subject);
        return refund(ctx, body);
      },
    },
  },
  // Every unfinished job and the five most recent ones, without any order
  // detail, so each interrupted or never-run job can be continued. Jobs
  // expire after the retention period and at most 60 start per hour. Order
  // details are only returned by the actions above.
  load(ctx) {
    if (!ctx.staff.canReport) return { canAct: false, jobs: [] };
    const canFulfill = Boolean(ctx.staff.canFulfill);
    const manageMoney = canManageMoney(ctx.staff);
    return {
      canAct: canFulfill || manageMoney,
      canFulfill,
      // Cancel and refund: whether the cancellation engine is switched on
      // (the panel says so when it is not) and whether this person may use
      // them.
      money: {
        enabled: moneyEnabled(ctx.env),
        canAct: manageMoney,
      },
      jobs: canFulfill
        ? ctx.d
            .all(
              `SELECT * FROM fulfillment_jobs j WHERE shop=? AND (
             EXISTS(SELECT 1 FROM fulfillment_targets t WHERE t.shop=j.shop
               AND t.job=j.id AND t.state IN('planned','uncertain'))
             OR id IN(SELECT id FROM fulfillment_jobs WHERE shop=?
               ORDER BY created DESC,id LIMIT 5))
           ORDER BY created DESC,id`,
              ctx.shop,
              ctx.shop,
            )
            .map((job) => progress(ctx, job, false))
        : [],
    };
  },
  // Settle writes whose result was never proven, by reading only. The
  // worker never sends a fulfillment mutation.
  async tick(ctx) {
    const pending = ctx.d.all(
      `SELECT order_tag,job,seq FROM fulfillment_writes
       WHERE shop=? AND state IN('sending','uncertain')
       GROUP BY order_tag,job,seq ORDER BY min(updated),min(created) LIMIT 10`,
      ctx.shop,
    );
    const memo = {};
    for (const row of pending) {
      try {
        if (!(await reconcile(ctx, row.order_tag, memo))) continue;
        const target = ctx.d.one(
          "SELECT * FROM fulfillment_targets WHERE shop=? AND job=? AND seq=?",
          ctx.shop,
          row.job,
          row.seq,
        );
        if (target?.state === "planned")
          await closeIfComplete(ctx, target, memo);
      } catch {
        // Shopify is unavailable. The write stays unsettled for the next
        // pass and is given up for manual review after a day.
      }
    }
  },
  erase: {
    // customers/redact lists the buyer's orders. Nothing here is keyed by
    // customer, and shop erasure is covered by the stores cascade.
    order(ctx, id) {
      const tag = orderTag(ctx, id);
      // Tracking details belong to the one order of their job.
      ctx.d.run(
        `UPDATE fulfillment_jobs SET tracking=NULL WHERE shop=? AND id IN(
           SELECT job FROM fulfillment_targets WHERE shop=? AND order_tag=?)`,
        ctx.shop,
        ctx.shop,
        tag,
      );
      ctx.d.run(
        "DELETE FROM fulfillment_writes WHERE shop=? AND order_tag=?",
        ctx.shop,
        tag,
      );
      ctx.d.run(
        "DELETE FROM fulfillment_targets WHERE shop=? AND order_tag=?",
        ctx.shop,
        tag,
      );
    },
  },
  expire(ctx) {
    const old = ctx.d.all(
      "SELECT id FROM fulfillment_jobs WHERE shop=? AND updated<=? LIMIT 50",
      ctx.shop,
      ctx.now - retention,
    );
    for (const { id } of old) {
      ctx.d.run(
        "DELETE FROM fulfillment_writes WHERE shop=? AND job=?",
        ctx.shop,
        id,
      );
      ctx.d.run(
        "DELETE FROM fulfillment_targets WHERE shop=? AND job=?",
        ctx.shop,
        id,
      );
      ctx.d.run(
        "DELETE FROM fulfillment_jobs WHERE shop=? AND id=?",
        ctx.shop,
        id,
      );
    }
    return old.length === 50;
  },
  panel: "panel.html",
};
