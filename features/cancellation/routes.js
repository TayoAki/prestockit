// Public routes under /f/cancellation/. Nothing is authenticated for us here:
// the portal authorizes from the signed link token, the customer-account
// endpoints from Shopify's customer account session token. The request body
// never decides which shop, order or customer is acted on.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { domain } from "../../shop.js";
import { manageLink, resolveLink } from "./link.js";
import {
  announce,
  authorizeOrder,
  requiredAuthority,
  assess,
  cancelOrder,
  outcome,
  queries,
  readOrder,
  reconcile,
  request,
} from "./engine.js";
import { pageLanguages, policy, render } from "./page.js";
import { negotiate } from "../i18n/t.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const limit = (max, key) =>
  rateLimit({ windowMs: 60000, limit: max, keyGenerator: key });

// https://shopify.dev/docs/api/customer-account-ui-extensions/latest/target-apis/platform-apis/session-token-api
// HS256 with the app's client secret. aud is the client ID, dest the shop
// domain, sub the customer GID (present only for a signed-in customer when
// the app has protected customer data access and read_customers).
export function verifySessionToken(env, token, now = Date.now()) {
  const secret = env.SHOPIFY_API_SECRET;
  const audience = env.SHOPIFY_API_KEY;
  if (!secret || !audience || typeof token !== "string" || token.length > 4096)
    return;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)))
    return;
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  } catch {
    return;
  }
  if (header?.alg !== "HS256" || !claims || typeof claims !== "object") return;
  const expected = createHmac("sha256", secret)
    .update(parts[0] + "." + parts[1])
    .digest();
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return;
  const seconds = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp <= seconds) return;
  if (claims.nbf !== undefined && !(claims.nbf <= seconds + 5)) return;
  if (
    Array.isArray(claims.aud)
      ? !claims.aud.includes(audience)
      : claims.aud !== audience
  )
    return;
  // Admin-issued tokens carry a staff user in sub. They are not buyers.
  if (typeof claims.iss === "string" && claims.iss.endsWith("/admin")) return;
  if (typeof claims.dest !== "string") return;
  const shop = claims.dest.replace(/^https:\/\//, "");
  if (!domain.test(shop)) return;
  const customer =
    typeof claims.sub === "string" &&
    /^gid:\/\/shopify\/Customer\/[1-9]\d{0,23}$/.test(claims.sub)
      ? claims.sub
      : undefined;
  return { shop, customer };
}

const accountBody = z.strictObject({
  orderId: z.string().regex(/^gid:\/\/shopify\/Order\/[1-9]\d{0,23}$/),
});

// The current answer for one order: our own request if there is one, else a
// verdict from a fresh Shopify read.
async function inspect(ctx, shop, orderId, g) {
  let row = request(ctx.d, shop, orderId);
  if (row?.state === "pending")
    row = await ctx.serial(shop, async () => {
      const fresh = request(ctx.d, shop, orderId);
      try {
        return fresh?.state === "pending"
          ? await reconcile(ctx, fresh, g)
          : fresh;
      } finally {
        announce(ctx, shop);
      }
    });
  if (row && row.state !== "failed") return { row };
  return {
    verdict: assess(ctx.d, ctx.env, shop, await readOrder(g, orderId)),
  };
}

export function routes(router, ctx) {
  // Buyers cancel without the merchant (App Store requirement 5.4.8): the
  // shop's agreement state closes nothing here (owner decision,
  // docs/review-notes.md G6). Only with CANCELLATION_REQUIRE_GRANT=1 does a
  // shop need a qualifying grant (requiredAuthority in engine.js).
  const mayServe = (shop) => {
    const authority = requiredAuthority(ctx);
    return !authority || authority.canServe(shop);
  };
  // ---- Buyer portal -------------------------------------------------------
  const page = (req, res, next) => {
    res.set("Content-Security-Policy", policy);
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.set("Cache-Control", "private, no-store");
    res.set("Referrer-Policy", "no-referrer");
    res.set("X-Content-Type-Options", "nosniff");
    res.vary("Accept-Language");
    // Three languages, or all 24 with FEATURE_I18N=1 (features/i18n).
    const languages = pageLanguages(ctx.env);
    const wide = languages.length > 3;
    const chosen = languages.includes(req.query.lang) ? req.query.lang : null;
    req.portal = {
      lang:
        chosen ??
        (wide
          ? negotiate(req, languages)
          : req.acceptsLanguages(...languages) || "en"),
      explicit: chosen !== null,
      languages,
    };
    res.set("Content-Language", req.portal.lang);
    next();
  };
  const send = (req, res, status, view) =>
    res.status(status).send(render({ ...req.portal, ...view }));
  const resolve = (req, res, next) => {
    const target = resolveLink(ctx, req.params.token);
    if (
      !target ||
      !ctx.permitted(target.shop) ||
      !mayServe(target.shop) ||
      !ctx.d.one("SELECT 1 FROM stores WHERE shop=?", target.shop)
    )
      return send(req, res, 404, { kind: "invalid" });
    req.portal.shop = target.shop;
    req.portal.orderId = target.orderId;
    req.portal.path = "/f/cancellation/m/" + req.params.token;
    next();
  };
  // Limits. Nothing with a constant key runs before the link or the session
  // token is checked, so requests without a valid one cannot use up anyone
  // else's budget. Before the check there is only the per-link limit, whose
  // key is the token itself. After it, a per-shop limit protects that shop's
  // Shopify budget and counts valid requests only.
  const perToken = (max) => limit(max, (req) => digest(req.params.token));
  const perShop = (max) => limit(max, (req) => req.portal.shop);

  router.get(
    "/m/:token",
    page,
    perToken(30),
    resolve,
    perShop(600),
    async (req, res) => {
      const { shop, orderId, path } = req.portal;
      try {
        const g = await ctx.offline(shop);
        if (!(await authorizeOrder(ctx, shop, orderId, g)))
          return send(req, res, 404, { kind: "invalid" });
        const { row, verdict } = await inspect(ctx, shop, orderId, g);
        if (row) {
          if (row.state === "pending")
            return send(req, res, 200, { kind: "progress", path });
          return send(req, res, 200, {
            kind: "done",
            name: ctx.v.open(shop, row.label).name,
            refund: { amount: row.refund_amount, currencyCode: row.currency },
            refundState: row.state === "review" ? "review" : row.refund_state,
          });
        }
        const common = {
          path,
          name: verdict.name,
          shopName: verdict.shopName,
          lines: verdict.lines,
        };
        if (verdict.state === "cancelled")
          return send(req, res, 200, { ...common, kind: "already" });
        if (verdict.state !== "eligible")
          return send(req, res, 200, {
            ...common,
            kind: "ineligible",
            reason: verdict.reason,
          });
        return send(req, res, 200, {
          ...common,
          kind: req.query.confirm === "1" ? "confirm" : "review",
          refund: verdict.refund,
          mode: verdict.mode,
          retry: req.query.retry === "1",
        });
      } catch {
        return send(req, res, 503, { kind: "error", path });
      }
    },
  );
  router.post(
    "/m/:token",
    page,
    perToken(6),
    resolve,
    perShop(120),
    async (req, res) => {
      const { shop, orderId, path, lang, explicit } = req.portal;
      try {
        const result = await ctx.serial(shop, async () => {
          const g = await ctx.offline(shop);
          if (!(await authorizeOrder(ctx, shop, orderId, g))) return null;
          return cancelOrder(ctx, shop, orderId, "link", g);
        });
        if (!result) return send(req, res, 404, { kind: "invalid" });
        const query = new URLSearchParams();
        if (
          result.state === "ineligible" &&
          ["try_again", "refused"].includes(result.reason)
        )
          query.set("retry", "1");
        if (explicit) query.set("lang", lang);
        // Post, redirect, get: a reload never submits the form again.
        return res.redirect(303, path + (query.size ? "?" + query : ""));
      } catch {
        return send(req, res, 503, { kind: "error", path });
      }
    },
  );

  // ---- Customer account extension ----------------------------------------
  // Extensions run in a web worker without a stable origin, so any origin
  // may call. The bearer token is the only authority.
  const cors = (req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Max-Age", "600");
    res.set("Cache-Control", "private, no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    next();
  };
  const authenticate = (req, res, next) => {
    const bearer = /^Bearer ([A-Za-z0-9._-]+)$/.exec(
      req.get("Authorization") ?? "",
    );
    const session = bearer && verifySessionToken(ctx.env, bearer[1]);
    if (
      !session ||
      !ctx.permitted(session.shop) ||
      !mayServe(session.shop) ||
      !ctx.d.one("SELECT 1 FROM stores WHERE shop=?", session.shop)
    )
      return res.status(401).json({ error: "unauthorized" });
    if (!session.customer)
      return res.status(403).json({ error: "customer_required" });
    req.buyer = session;
    next();
  };
  // Runs fn only for an order that belongs to the signed-in customer. A
  // missing order and someone else's order get the same answer.
  const account = (fn) => async (req, res) => {
    const body = accountBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const { shop, customer } = req.buyer;
    const orderId = body.data.orderId.split("/").pop();
    try {
      const g = await ctx.offline(shop);
      const owner = await g(queries.owner, { id: body.data.orderId });
      if (
        !owner?.order ||
        owner.order.customer?.id !== customer ||
        !(await authorizeOrder(ctx, shop, orderId, g))
      )
        return res.status(404).json({ error: "not_found" });
      return res.json(await fn(shop, orderId, g));
    } catch {
      return res.status(503).json({ error: "unavailable" });
    }
  };
  const perBuyer = (max) =>
    limit(max, (req) => digest(req.buyer.shop + "\n" + req.buyer.customer));
  const perStore = (max) => limit(max, (req) => req.buyer.shop);

  router.options(["/account/status", "/account/cancel"], cors, (req, res) =>
    res.sendStatus(204),
  );
  router.post(
    "/account/status",
    cors,
    authenticate,
    perStore(600),
    perBuyer(30),
    account(async (shop, orderId, g) => {
      const manageUrl = manageLink(ctx, shop, orderId);
      const { row, verdict } = await inspect(ctx, shop, orderId, g);
      if (row)
        return {
          eligible: false,
          reason: outcome(row).state,
          ...(row.state === "review" ? { refundState: "review" } : {}),
          lines: [],
          refund: { amount: row.refund_amount, currencyCode: row.currency },
          manageUrl,
        };
      const eligible = verdict.state === "eligible";
      return {
        eligible,
        ...(eligible
          ? {}
          : {
              reason:
                verdict.state === "cancelled" ? "cancelled" : verdict.reason,
            }),
        lines: verdict.lines,
        refund: verdict.refund,
        manageUrl,
      };
    }),
  );
  router.post(
    "/account/cancel",
    cors,
    authenticate,
    perStore(120),
    perBuyer(12),
    account((shop, orderId, g) =>
      ctx.serial(shop, () => cancelOrder(ctx, shop, orderId, "account", g)),
    ),
  );
}
