// Public API for a merchant's own developers: versioned read endpoints for
// offers, ship dates and waitlist counts, and restock signup for a custom
// storefront. Authenticated by per-shop keys. Documented in docs/api.md.
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifications } from "../../alerts.js";
import { waitlistEnabled, withdraw } from "../../mail.js";
import { FeatureError } from "../../feature-kit.js";
import { rememberMarket, signupGate } from "../markets/gate.js";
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
const productQuery = z.strictObject({
  after: z.string().regex(numeric).optional(),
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
  // The buyer's country as the merchant's own server knows it (ISO 3166-1
  // alpha-2). Only the store's market signup rule reads it
  // (features/markets): the caller holds the store's secret key, so this is
  // the merchant's statement, not a browser's.
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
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

// Documented in docs/api.md. Keep the two in step.
export const limits = Object.freeze({
  reads: 300,
  writes: 60,
  failures: 30,
  guesses: 30,
  // Both signup endpoints answer no sooner than this, whatever happened.
  floor: 50,
});
const limited = (limit, keyGenerator, extra = {}) =>
  rateLimit({
    windowMs: 60000,
    limit,
    keyGenerator,
    // RateLimit and RateLimit-Policy on every answer, Retry-After on a 429.
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "rate_limited" },
    ...extra,
  });
// The caller's address as Express resolved it. It follows the app's
// "trust proxy" setting and nothing else, so a forged X-Forwarded-For
// header changes nothing the deployment did not choose to trust.
const address = (req) => ipKeyGenerator(req.ip ?? "unknown");
// Resolves once `ms` have passed since `started`.
const until = (started, ms) =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, ms - (Date.now() - started))),
  );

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
    // Failed authentications are counted twice: per presented key
    // identifier and per caller address. Neither count ever includes a
    // request that carried a valid key.
    const unauthorized = {
      requestWasSuccessful: (req, res) => res.statusCode !== 401,
      skipSuccessfulRequests: true,
    };
    const failures = limited(
      limits.failures,
      (req) => presentedId(req.get("authorization")) ?? "none",
      unauthorized,
    );
    const guesses = limited(limits.guesses, address, unauthorized);
    const reads = limited(limits.reads, (req) => req.apiKey.id);
    const writes = limited(limits.writes, (req) => req.apiKey.shop);

    router.use((req, res, next) => {
      res.set({
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      });
      next();
    });
    // When the deployment tells Express which proxy to trust, the address
    // is the caller's own, and an address over its budget of failures is
    // refused before its key is even looked at: that is what limits
    // guessing. Without that setting every caller shares the proxy's
    // address, so blocking it would let one stranger lock out every
    // merchant. Then only further failures are refused (below).
    router.use((req, res, next) =>
      req.app.get("trust proxy") ? guesses(req, res, next) : next(),
    );
    router.use((req, res, next) => {
      const key = verifyKey(d, req.get("authorization"), Date.now());
      if (!key || !ctx.permitted(key.shop)) {
        const refuse = () =>
          failures(req, res, () =>
            res
              .status(401)
              .set("WWW-Authenticate", 'Bearer realm="prestockit"')
              .json({ error: "unauthorized" }),
          );
        return req.app.get("trust proxy")
          ? refuse()
          : guesses(req, res, refuse);
      }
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
      const { after } = productQuery.parse(req.query);
      const product = productState(
        d,
        env,
        req.apiKey.shop,
        id,
        req.now,
        ctx.withinPlan,
        after,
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

    // What a signup request leads to. Nothing here depends on whether the
    // address is known: the two refusals that look at the request at all
    // (alert_unavailable, qa_inbox_only) depend on the variant and on the
    // configured test inbox.
    const signup = (shop, input) => {
      if (!mailReady(env, shop)) return [503, { error: "mail_unavailable" }];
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
        return [409, { error: "alert_unavailable" }];
      // Outside production only the QA inbox can be enrolled, as on the proxy.
      if (
        env.localInbox
          ? input.email !== "restock@example.test"
          : env.NODE_ENV !== "production" && input.email !== env.QA_INBOX
      )
        return [403, { error: "qa_inbox_only" }];
      // The store's market signup rule (features/markets). It depends on
      // the stated country only, never on the address. A store that
      // restricts signups by market refuses a request without a country.
      const market = signupGate(d, env, shop, input.country);
      if (!market.ok) return [409, { error: market.reason }];
      const started = Date.now();
      const result = alerts.subscribePublic(
        shop,
        input.variantId,
        input.email,
        true,
        input.locale,
        input.previousReceipt,
        undefined,
        market.market && { market: market.market },
      );
      // The store's hourly signup quota. It counts every address alike.
      if (result === false) return [429, { error: "rate_limited" }, 60];
      if (market.market)
        rememberMarket(d, env, shop, {
          id: input.variantId,
          email: input.email,
          market: market.market,
          since: started,
        });
      // The same answer for a new request, a duplicate, a withdrawn and a
      // suppressed address, so the API never confirms that an address is
      // known. `confirm` follows the store's double opt-in setting only.
      return [
        202,
        {
          accepted: true,
          receipt: result.receipt,
          ...(result.confirm === true ? { confirm: true } : {}),
        },
      ];
    };
    router.post("/v1/restock-signups", write, async (req, res) => {
      const started = Date.now();
      const [status, body, retry] = signup(
        req.apiKey.shop,
        signupBody.parse(req.body),
      );
      // A floor under the response time hides the small difference
      // between storing a new request and recognising an old one.
      await until(started, limits.floor);
      if (retry) res.set("Retry-After", String(retry));
      res.status(status).json(body);
    });
    router.post("/v1/restock-signups/withdraw", write, async (req, res) => {
      const started = Date.now();
      withdraw(d, withdrawBody.parse(req.body).receipt, req.apiKey.shop);
      await until(started, limits.floor);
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
