// Catalog-scale preorder drafts (parity rows 30 to 33). The small-store
// review in targeting.js and the 25-row CSV in campaign-admin.html are
// untouched. This feature adds a background job for sources that exceed
// them. See engine.js for the job itself.
import { z } from "zod";
import { normalizeTag } from "../../targeting.js";
import {
  advance,
  cancelJob,
  confirmJob,
  editorKey,
  eraseShop,
  excludeProduct,
  expireJobs,
  exportRows,
  findJob,
  latestJob,
  listRows,
  migrate,
  retryJob,
  startJob,
  summary,
  uploadRows,
} from "./engine.js";

const job = z.uuid();
const numeric = z.string().regex(/^[1-9]\d{0,23}$/);
const startInput = z.strictObject({
  action: z.literal("catalogRulesStart"),
  kind: z.enum([
    "tag",
    "collection",
    "vendor",
    "productType",
    "catalog",
    "csv",
  ]),
  value: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
  name: z.string().trim().min(1).max(120),
  date: z.iso.date().optional(),
});
const uploadInput = z.strictObject({
  action: z.literal("catalogRulesUpload"),
  job,
  offset: z.number().int().min(2).max(1_000_000),
  rows: z.array(z.tuple([numeric, z.string().max(120), z.iso.date()])).max(60),
  last: z.boolean().default(false),
});
const statusInput = z.strictObject({
  action: z.enum(["catalogRulesStatus", "catalogRulesAdvance"]),
  job: job.optional(),
});
const rowsInput = z.strictObject({
  action: z.literal("catalogRulesRows"),
  job,
  view: z.enum(["all", "included", "excluded"]).default("all"),
  product: numeric.optional(),
  after: numeric.optional(),
});
const exportInput = z.strictObject({
  action: z.literal("catalogRulesExport"),
  job,
  part: z.enum(["products", "variants"]),
  after: numeric.optional(),
});
const excludeInput = z.strictObject({
  action: z.literal("catalogRulesExclude"),
  job,
  product: numeric,
  excluded: z.boolean(),
});
const confirmInput = z.strictObject({
  action: z.literal("catalogRulesConfirm"),
  job,
  stamp: z.number().int().nonnegative(),
  reviewed: z.literal(true),
});
const jobInput = (action) => z.strictObject({ action: z.literal(action), job });

// Batch drafts belong to the campaign tools. Without them the feature
// answers as if it were switched off.
function guard(ctx) {
  if (ctx.env.CAMPAIGN_TOOLS !== "1" || !ctx.env.DATA_KEY)
    ctx.fail("not_found", 404);
  // The session subject identifies the editor. Nothing in the body does.
  return editorKey(ctx.env.DATA_KEY, ctx.shop, ctx.subject);
}
function view(ctx, editor, id) {
  const row = id ? findJob(ctx.d, ctx.shop, id) : latestJob(ctx.d, ctx.shop);
  return row ? summary(ctx.d, row, editor) : null;
}
// The same normalisation as the small-store review.
function source(ctx, input) {
  const { kind } = input;
  if (kind === "csv") {
    if (input.value !== undefined || input.date !== undefined)
      ctx.fail("unsupported_terms", 400);
    return { ...input, value: "" };
  }
  if (input.value === undefined || input.date === undefined)
    ctx.fail("unsupported_terms", 400);
  if (kind === "catalog")
    return { ...input, value: z.literal("all").parse(input.value) };
  if (kind === "collection")
    return {
      ...input,
      value: "gid://shopify/Collection/" + numeric.parse(input.value),
    };
  return { ...input, value: normalizeTag(input.value) };
}

export default {
  name: "catalog-rules",
  flag: "FEATURE_CATALOG_RULES",
  migrate,
  actions: {
    catalogRulesStart: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = source(ctx, startInput.parse(ctx.body));
        const result = startJob(ctx.d, ctx.shop, editor, input);
        return { ...result, job: view(ctx, editor, result.id) };
      },
    },
    catalogRulesUpload: {
      handler(ctx) {
        const editor = guard(ctx);
        return uploadRows(ctx.d, ctx.shop, editor, uploadInput.parse(ctx.body));
      },
    },
    catalogRulesStatus: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = statusInput.parse(ctx.body);
        return { ok: true, job: view(ctx, editor, input.job) };
      },
    },
    // An open panel drives the job with the staff session between worker
    // passes. Each call does a bounded amount of work under the shop lock.
    catalogRulesAdvance: {
      async handler(ctx) {
        const editor = guard(ctx);
        const input = statusInput.parse(ctx.body);
        await advance(ctx.d, ctx.shop, ctx.g, { budget: 2500 });
        return { ok: true, job: view(ctx, editor, input.job) };
      },
    },
    catalogRulesRows: {
      handler(ctx) {
        guard(ctx);
        return listRows(ctx.d, ctx.shop, rowsInput.parse(ctx.body));
      },
    },
    // The exclusion list in pages, for the panel's CSV export.
    catalogRulesExport: {
      handler(ctx) {
        guard(ctx);
        return exportRows(ctx.d, ctx.shop, exportInput.parse(ctx.body));
      },
    },
    catalogRulesExclude: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = excludeInput.parse(ctx.body);
        const result = excludeProduct(ctx.d, ctx.shop, editor, input);
        return { ...result, job: view(ctx, editor, input.job) };
      },
    },
    catalogRulesConfirm: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = confirmInput.parse(ctx.body);
        const result = confirmJob(ctx.d, ctx.shop, editor, input);
        return { ...result, job: view(ctx, editor, input.job) };
      },
    },
    catalogRulesCancel: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = jobInput("catalogRulesCancel").parse(ctx.body);
        const result = cancelJob(ctx.d, ctx.shop, input);
        return { ...result, job: view(ctx, editor, input.job) };
      },
    },
    catalogRulesRetry: {
      handler(ctx) {
        const editor = guard(ctx);
        const input = jobInput("catalogRulesRetry").parse(ctx.body);
        const result = retryJob(ctx.d, ctx.shop, editor, input);
        return { ...result, job: view(ctx, editor, input.job) };
      },
    },
  },
  // The worker continues a job when no panel is open.
  async tick(ctx) {
    if (ctx.env.CAMPAIGN_TOOLS !== "1") return;
    await advance(ctx.d, ctx.shop, ctx.g, { budget: 6000 });
  },
  // Job tables hold catalog data only and cascade from the stores row. This
  // also covers a purge that reaches the hook before the cascade.
  erase: {
    shop(ctx) {
      eraseShop(ctx.d, ctx.shop);
    },
  },
  expire(ctx) {
    return expireJobs(ctx.d, ctx.shop, ctx.now);
  },
  load(ctx) {
    const available =
      Boolean(ctx.staff.canEdit) &&
      ctx.env.CAMPAIGN_TOOLS === "1" &&
      Boolean(ctx.env.DATA_KEY);
    if (!available) return { available: false };
    return {
      available: true,
      job: view(ctx, editorKey(ctx.env.DATA_KEY, ctx.shop, ctx.subject)),
    };
  },
  panel: "panel.html",
};
