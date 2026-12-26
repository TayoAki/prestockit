// Public API for a merchant's own developers: versioned read endpoints for
// offers, ship dates and waitlist counts, and restock signup for a custom
// storefront. Authenticated by per-shop keys. Documented in docs/api.md.
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifications } from "../../alerts.js";
import { waitlistEnabled, withdraw } from "../../mail.js";
import { FeatureError } from "../../feature-kit.js";
import {
  activeKeys,
  createKey,
  expireKeys,
  keyLimit,
  listKeys,
  migrateKeys,
  presentedId,
  revokeKey,
  verifyKey,
} from "./keys.js";
import {
  catalogFresh,
  mailReady,
  offerPage,
  productState,
  variantStates,
  waitlistPage,
} from "./state.js";

const numeric = /^[1-9][0-9]{0,23}$/;
const resource = (type) =>
  z
    .string()
    .max(80)
    .transform((value) =>
      value.startsWith("gid://shopify/" + type + "/")
        ? value.slice(("gid://shopify/" + type + "/").length)
        : value,
    )
    .pipe(z.string().regex(numeric));
const variantId = resource("ProductVariant");
const receipt = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const page = z.strictObject({
  after: z.string().regex(numeric).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const variantsQuery = z.strictObject({
  ids: z
    .string()
    .max(4000)
    .transform((value) => value.split(","))
    .pipe(
      z
        .array(variantId)
        .min(1)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length),
    ),
});
const signupBody = z.strictObject({
  variantId,
  email: z.email().max(254),
  // The buyer's language as the storefront knows it ("de", "pt-BR"). Any
  // well-formed tag is accepted. The alert email uses that language when
  // the shop has it, otherwise the shop's default: never an error.
  locale: z
    .string()
    .regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/)
    .default("en"),
  // The storefront attests that the buyer asked for this one alert.
  confirmed: z.literal(true),
  previousReceipt: receipt.optional(),
});
const withdrawBody = z.strictObject({ receipt });
const createBody = z.strictObject({
  action: z.literal("publicApiCreateKey"),
  label: z.string().trim().min(1).max(60),
  scope: z.enum(["read", "write"]),
});
const revokeBody = z.strictObject({
  action: z.literal("publicApiRevokeKey"),
  id: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
});

const limited = (limit, keyGenerator) =>
  rateLimit({
    windowMs: 60000,
    limit,
    keyGenerator,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "rate_limited" },
  });

export default {
  name: "public-api",
  flag: "FEATURE_PUBLIC_API",
  migrate: migrateKeys,

  actions: {
    publicApiCreateKey: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const { label, scope } = createBody.parse(ctx.body);
        if (activeKeys(ctx.d, ctx.shop) >= keyLimit)
          return { ok: false, reason: "limit" };
        // The only time the secret exists outside the caller's hands.
        return {
          ok: true,
          ...createKey(ctx.d, ctx.shop, label, scope, ctx.now),
        };
      },
    },
    publicApiRevokeKey: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const { id } = revokeBody.parse(ctx.body);
        // Idempotent. A second call, or another shop's id, changes nothing.
        return { ok: true, revoked: revokeKey(ctx.d, ctx.shop, id, ctx.now) };
      },
    },
  },

  load(ctx) {
    if (!ctx.staff.owner) return { owner: false };
    return {
      owner: true,
      base: String(ctx.env.APP_URL).replace(/\/$/, "") + "/f/public-api/v1",
      limit: keyLimit,
      keys: listKeys(ctx.d, ctx.shop),
    };
  },

  routes(router, ctx) {
    const { d, env } = ctx;
    // The built-in signup path, so quotas, suppression, receipts and the
    // sealed address behave exactly as they do for the theme block.
    const alerts = notifications(d, ctx.v, env);
    const failures = limited(
      30,
      (req) => presentedId(req.get("authorization")) ?? "none",
    );
    const reads = limited(300, (req) => req.apiKey.id);
    const writes = limited(60, (req) => req.apiKey.shop);

    router.use((req, res, next) => {
      res.set({
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      });
      const key = verifyKey(d, req.get("authorization"), Date.now());
      if (!key || !ctx.permitted(key.shop))
        return failures(req, res, () =>
          res
            .status(401)
            .set("WWW-Authenticate", 'Bearer realm="prestockit"')
            .json({ error: "unauthorized" }),
        );
      if (!ctx.accepted(key.shop))
        return res.status(403).json({ error: "agreement_required" });
      req.apiKey = key;
      next();
    });
    const write = (req, res, next) =>
      req.apiKey.scope === "write"
        ? writes(req, res, next)
        : res.status(403).json({ error: "read_only_key" });
    // Offers come from the synced catalog. Say so instead of serving a
    // stale answer that would hide a live offer or show an ended one.
    const fresh = (req, res, next) => {
      req.now = Date.now();
      if (catalogFresh(d, req.apiKey.shop, req.now)) return next();
      res
        .set("Retry-After", "30")
        .status(503)
        .json({ error: "catalog_syncing" });
    };

    router.get("/v1", reads, (req, res) =>
      res.json({
        api: "prestockit",
        version: "v1",
        shop: req.apiKey.shop,
        scope: req.apiKey.scope,
        serverNow: Date.now(),
      }),
    );
    router.get("/v1/variants", reads, fresh, (req, res) => {
      const { ids } = variantsQuery.parse(req.query);
      res.json({
        serverNow: req.now,
        variants: variantStates(
          d,
          env,
          req.apiKey.shop,
          ids,
          req.now,
          ctx.withinPlan,
        ),
      });
    });
    router.get("/v1/products/:id", reads, fresh, (req, res) => {
      const id = z.string().regex(numeric).parse(req.params.id);
      const product = productState(
        d,
        env,
        req.apiKey.shop,
        id,
        req.now,
        ctx.withinPlan,
      );
      if (!product) return res.status(404).json({ error: "not_found" });
      res.json({ serverNow: req.now, product });
    });
    router.get("/v1/offers", reads, fresh, (req, res) => {
      const { after = "", limit } = page.parse(req.query);
      res.json({
        serverNow: req.now,
        ...offerPage(
          d,
          env,
          req.apiKey.shop,
          after,
          limit,
          req.now,
          ctx.withinPlan,
        ),
      });
    });
    router.get("/v1/waitlist", reads, (req, res) => {
      const { after = "", limit } = page.parse(req.query);
      const now = Date.now();
      res.json({
        serverNow: now,
        ...waitlistPage(d, req.apiKey.shop, after, limit, now),
      });
    });

    router.post("/v1/restock-signups", write, (req, res) => {
      const { shop } = req.apiKey;
      const input = signupBody.parse(req.body);
      if (!mailReady(env, shop))
        return res.status(503).json({ error: "mail_unavailable" });
      if (
        !d.one(
          "select 1 from items where shop=? and id=? and url is not null and stock<=0",
          shop,
          input.variantId,
        ) ||
        !waitlistEnabled(d, shop, input.variantId) ||
        // New signups pause at the plan limit, as on the storefront.
        !ctx.withinPlan(shop, "alerts")
      )
        return res.status(409).json({ error: "alert_unavailable" });
      // Outside production only the QA inbox can be enrolled, as on the proxy.
      if (
        env.localInbox
          ? input.email !== "restock@example.test"
          : env.NODE_ENV !== "production" && input.email !== env.QA_INBOX
      )
        return res.status(403).json({ error: "qa_inbox_only" });
      const result = alerts.subscribePublic(
        shop,
        input.variantId,
        input.email,
        true,
        input.locale,
        input.previousReceipt,
      );
      if (result === false)
        return res.status(429).json({ error: "rate_limited" });
      // The same answer for a new request, a duplicate and a suppressed
      // address, so the API never confirms that an address is known.
      res.status(202).json({ accepted: true, receipt: result.receipt });
    });
    router.post("/v1/restock-signups/withdraw", write, (req, res) => {
      withdraw(d, withdrawBody.parse(req.body).receipt, req.apiKey.shop);
      // Also 202 for an unknown code. A receipt is never confirmed or denied.
      res.status(202).json({ accepted: true });
    });

    router.use((req, res) => res.status(404).json({ error: "not_found" }));
    router.use((error, req, res, next) => {
      if (res.headersSent) return next(error);
      if (error instanceof z.ZodError || error.status === 400)
        return res.status(400).json({ error: "invalid_request" });
      if (error instanceof FeatureError)
        return res.status(error.status).json({ error: error.message });
      console.error("Public API failed", error?.name ?? "Error");
      res.status(500).json({ error: "internal" });
    });
  },

  erase: {
    // The cascade from stores already removed the keys. Stay safe if a
    // store row was removed without it.
    shop(ctx) {
      ctx.d.run("DELETE FROM public_api_keys WHERE shop=?", ctx.shop);
    },
  },
  // Revoked keys stay listed for 30 days so the owner can see what was
  // revoked, then go. Signups live in the built-in alerts table, which the
  // built-in erasure and retention already cover.
  expire: (ctx) => expireKeys(ctx.d, ctx.shop, ctx.now),
  panel: "panel.html",
};
