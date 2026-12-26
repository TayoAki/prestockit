// Fulfillment control for preorders (parity rows 21, 22 and 34).
// Contract: features/README.md. Logic and safety notes: engine.js.
//
// Owner tasks (access scopes, Partner Dashboard and shopify.app.example.toml).
// Checked against the 2026-10 Admin GraphQL reference:
//   write_merchant_managed_fulfillment_orders  every mutation here
//     (fulfillmentOrderOpen, Hold, ReleaseHold, Split, Reschedule). Each one
//     also requires the staff member's "fulfill and ship orders" permission,
//     which Shopify enforces because the writes use the staff token.
//   read_merchant_managed_fulfillment_orders   every read, also the worker's.
//     The FulfillmentOrder object needs protected customer data access.
//   read_third_party_fulfillment_orders        read only. Without it Shopify
//     does not return fulfillment orders assigned to a fulfillment service,
//     so they are reported as "not_visible" instead of "third_party".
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

const orderId = z.string().regex(/^[1-9]\d{0,19}$/);
const jobId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const start = z
  .strictObject({
    action: z.literal("fulfillmentStart"),
    // Chosen by the browser once per intended job, so a repeated request
    // (lost response, double click) finds the job instead of making another.
    request: jobId,
    kind: z.enum(["hold", "release", "split", "reschedule"]),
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
  })
  .refine((body) => (body.kind === "reschedule") === Boolean(body.date));
const byJob = (action) =>
  z.strictObject({ action: z.literal(action), job: jobId });
const single = z.strictObject({
  action: z.literal("fulfillmentOrder"),
  order: orderId,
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

export default {
  name: "fulfillment",
  flag: "FEATURE_FULFILLMENT",
  migrate,
  actions: {
    fulfillmentStart: {
      ...access,
      handler(ctx) {
        const body = start.parse(ctx.body);
        const { request, kind, orders, variant, release, date } = body;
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
            `INSERT INTO fulfillment_jobs(shop,id,kind,fulfill_at,variant,release,digest,total,created,updated)
             VALUES(?,?,?,?,?,?,?,?,?,?)`,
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
  },
  // Every unfinished job and the five most recent ones, without any order
  // detail, so each interrupted or never-run job can be continued. Jobs
  // expire after the retention period and at most 60 start per hour. Order
  // details are only returned by the actions above.
  load(ctx) {
    if (!ctx.staff.canReport) return { canAct: false, jobs: [] };
    return {
      canAct: true,
      jobs: ctx.d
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
        .map((job) => progress(ctx, job, false)),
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
