// Backend for the POS UI extension in extensions/prestockit-pos.
//
// These are public routes (features/README.md, `routes`), so nothing is
// checked for us. Every request is authorized from the POS session token:
// a Shopify ID token signed with the app's client secret. The shop comes
// from the token's `dest` claim and never from the body.
import { createHmac, timingSafeEqual } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifications, recipientDigest } from "../../alerts.js";
import { waitlistEnabled } from "../../mail.js";
import { posCountry, rememberMarket, signupGate } from "../markets/gate.js";
import { domain } from "../../shop.js";
import { fill, language, strings } from "./strings.js";

const decode = (part) =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

// Returns { shop, subject } or null. The checks Shopify lists for an ID
// token (https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens):
// strict compact JWS, HS256 with the client secret, `exp` in the future,
// `nbf` in the past, `aud` equal to the client ID, `iss` exactly the shop's
// https origin followed by /admin, `dest` exactly the shop's https origin.
// Ten seconds of clock allowance, as in Shopify's own library. `sub` is
// read, not validated, as that page says.
export function verifySession(env, authorization, now = Date.now()) {
  const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]{43})$/.exec(
    authorization ?? "",
  );
  if (!match || !env.SHOPIFY_API_SECRET || !env.SHOPIFY_API_KEY) return null;
  const [, head, body, signature] = match;
  const expected = createHmac("sha256", env.SHOPIFY_API_SECRET)
    .update(head + "." + body)
    .digest("base64url");
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature)))
    return null;
  try {
    if (decode(head).alg !== "HS256") return null;
    const claims = decode(body);
    const seconds = now / 1000;
    const origin = /^https:\/\/([a-z0-9][a-z0-9-]*\.myshopify\.com)$/.exec(
      typeof claims.dest === "string" ? claims.dest : "",
    );
    if (
      !origin ||
      !domain.test(origin[1]) ||
      claims.iss !== claims.dest + "/admin" ||
      claims.aud !== env.SHOPIFY_API_KEY ||
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp < seconds - 10 ||
      (claims.nbf !== undefined &&
        !(typeof claims.nbf === "number" && claims.nbf <= seconds + 10))
    )
      return null;
    const subject = ["string", "number"].includes(typeof claims.sub)
      ? String(claims.sub).slice(0, 64)
      : "";
    return { shop: origin[1], subject };
  } catch {
    return null;
  }
}

const origins = [
  "https://cdn.shopify.com",
  "https://extensions.shopifycdn.com",
];
const variant = z.string().regex(/^\d{1,20}$/);
const offerInput = z.strictObject({ variant });
const alertInput = z.strictObject({
  variant,
  email: z.email().max(254),
  // Staff confirm that the customer asked for this message.
  consent: z.literal(true),
  locale: z.string().max(35).optional(),
});
const handoffInput = alertInput.extend({ key: z.uuid() });

export const mailReady = (env) =>
  Boolean(
    env.RESEND_API_KEY &&
    env.MAIL_FROM &&
    (env.NODE_ENV === "production" ||
      z.email().safeParse(env.QA_INBOX).success),
  );
const testInbox = (env, email) =>
  env.NODE_ENV !== "production" && email !== env.QA_INBOX;

// Send (or send again) the stored message of one handoff row. The message
// is sealed with the row so that a retry carries the identical payload.
export async function deliverHandoff(ctx, shop, row) {
  if (row.state !== "pending" || !row.payload) return row.state;
  const result = await ctx.mail.send(shop, {
    key: "handoff-" + row.key,
    ...ctx.v.open(shop, row.payload),
  });
  const state =
    result === "accepted"
      ? "sent"
      : result === "retry" || result === "uncertain"
        ? "pending"
        : "failed";
  // The address is kept only while a retry is still possible.
  ctx.d.run(
    `UPDATE channels_handoffs SET state=?,attempts=attempts+1,updated=?,
     payload=CASE WHEN ?='pending' THEN payload ELSE NULL END
     WHERE shop=? AND key=?`,
    state,
    Date.now(),
    state,
    shop,
    row.key,
  );
  return result === "blocked" || result === "unavailable" ? result : state;
}

export function posRoutes(router, ctx) {
  const { d, env } = ctx;
  const alerts = notifications(d, ctx.v, env);
  router.use("/pos", (req, res, next) => {
    // Shopify documents these two origins for POS UI extensions. Others
    // get "*", which browsers only honour for requests without cookies:
    // the bearer token, not the origin, is the authority here.
    const origin = req.get("origin");
    res.vary("Origin");
    res.set({
      "Access-Control-Allow-Origin": origins.includes(origin) ? origin : "*",
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "600",
      "Content-Security-Policy": "default-src 'none'",
      "X-Robots-Tag": "noindex",
      "Cache-Control": "private, no-store",
    });
    if (req.method === "OPTIONS") return res.sendStatus(204);
    if (req.method !== "POST") return res.sendStatus(405);
    // "Never verify a request with a missing or empty client secret."
    if (!env.SHOPIFY_API_SECRET || !env.SHOPIFY_API_KEY)
      return res.status(500).json({ error: "server" });
    const session = verifySession(env, req.get("authorization"));
    if (!session) return res.status(401).json({ error: "session" });
    const { shop } = session;
    if (
      !ctx.permitted(shop) ||
      !d.one("SELECT 1 FROM stores WHERE shop=?", shop)
    )
      return res.status(403).json({ error: "shop" });
    if (!ctx.accepted(shop))
      return res.status(403).json({ error: "agreement" });
    req.posShop = shop;
    next();
  });
  router.use(
    "/pos",
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (req) => req.posShop,
    }),
  );
  const item = (shop, id) =>
    d.one(
      "SELECT id,title,url,stock,plan,eta FROM items WHERE shop=? AND id=? AND url IS NOT NULL",
      shop,
      id,
    );
  const waitlist = (shop, row) =>
    Boolean(row) &&
    !row.plan &&
    row.stock <= 0 &&
    mailReady(env) &&
    waitlistEnabled(d, shop, row.id);
  const guard = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof z.ZodError)
        return res.status(400).json({ error: "input" });
      next(error);
    }
  };

  // What can staff do for this variant right now?
  router.post(
    "/pos/offer",
    guard((req, res) => {
      const { variant: id } = offerInput.parse(req.body);
      const row = item(req.posShop, id);
      res.json({
        state: row?.plan
          ? "preorder"
          : waitlist(req.posShop, row)
            ? "waitlist"
            : "none",
        title: row?.title ?? null,
        eta: row?.plan ? row.eta : null,
        url: row?.plan ? row.url + "?variant=" + row.id : null,
        mail: mailReady(env),
      });
    }),
  );

  // In-person restock alert. It goes through the same store as a storefront
  // signup, so the built-in sending, unsubscribe link, retention, erasure
  // and export all apply without a second copy of the address.
  router.post(
    "/pos/alert",
    guard(async (req, res) => {
      const shop = req.posShop;
      const input = alertInput.parse(req.body);
      if (!mailReady(env)) return res.status(503).json({ error: "mail" });
      if (
        !waitlist(shop, item(shop, input.variant)) ||
        // New signups pause at the plan limit, as on the storefront.
        !ctx.withinPlan(shop, "alerts")
      )
        return res.status(409).json({ error: "unavailable" });
      if (testInbox(env, input.email))
        return res.status(403).json({ error: "test_inbox" });
      // Market signup rule (features/markets). An in-person signup belongs
      // to the country the merchant saved for Shopify POS, never to a value
      // the device sends.
      const market = signupGate(d, env, shop, posCountry(d, env, shop));
      if (!market.ok) return res.status(409).json({ error: "unavailable" });
      const started = Date.now();
      const result = await ctx.serial(shop, () =>
        alerts.subscribePublic(
          shop,
          input.variant,
          input.email,
          false,
          input.locale,
          undefined,
          undefined,
          market.market && { market: market.market },
        ),
      );
      if (result === false) return res.status(429).json({ error: "limit" });
      if (market.market)
        rememberMarket(d, env, shop, {
          id: input.variant,
          email: input.email,
          market: market.market,
          since: started,
        });
      // The same answer whether or not the address was already registered.
      res.status(202).json({ accepted: true });
    }),
  );

  // "Take a preorder" in store. POS cannot charge a preorder purchase
  // option, so the customer receives the product link and completes the
  // preorder online, with the real terms and their own payment method.
  router.post(
    "/pos/handoff",
    guard(async (req, res) => {
      const shop = req.posShop;
      const input = handoffInput.parse(req.body);
      const find = () =>
        d.one(
          "SELECT * FROM channels_handoffs WHERE shop=? AND key=?",
          shop,
          input.key,
        );
      const prior = find();
      // A repeated key reports the first outcome and sends nothing new.
      if (prior) return res.json({ state: prior.state });
      if (!mailReady(env)) return res.status(503).json({ error: "mail" });
      const row = item(shop, input.variant);
      if (!row?.plan || !row.eta)
        return res.status(409).json({ error: "unavailable" });
      if (testInbox(env, input.email))
        return res.status(403).json({ error: "test_inbox" });
      const day = Date.now() - 86400000;
      if (
        d.one(
          "SELECT 1 FROM channels_handoffs WHERE shop=? AND created>? LIMIT 1 OFFSET 199",
          shop,
          day,
        )
      )
        return res.status(429).json({ error: "limit" });
      const recipient = recipientDigest(env.DATA_KEY, shop, input.email);
      // One link per customer and variant per day is plenty.
      if (
        d.one(
          "SELECT 1 FROM channels_handoffs WHERE shop=? AND recipient=? AND id=? AND created>? AND state IN('pending','sent')",
          shop,
          recipient,
          row.id,
          day,
        )
      )
        return res.json({ state: "sent" });
      // No address receives more than a handful of links a day from one
      // shop, whatever products they are for.
      if (
        d.one(
          "SELECT 1 FROM channels_handoffs WHERE shop=? AND recipient=? AND created>? LIMIT 1 OFFSET 4",
          shop,
          recipient,
          day,
        )
      )
        return res.status(429).json({ error: "limit" });
      const text = strings[language(input.locale)].mail;
      const values = {
        title: row.title,
        date: row.eta,
        url: row.url + "?variant=" + row.id,
      };
      const subject = fill(text.subject, values)
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .slice(0, 200);
      d.run(
        "INSERT INTO channels_handoffs(shop,key,id,recipient,payload,state,created,updated) VALUES(?,?,?,?,?,'pending',?,?)",
        shop,
        input.key,
        row.id,
        recipient,
        ctx.v.seal(shop, {
          to: input.email,
          subject,
          text: fill(text.text, values),
        }),
        Date.now(),
        Date.now(),
      );
      const state = await ctx.serial(shop, () =>
        deliverHandoff(ctx, shop, find()),
      );
      if (state === "blocked")
        return res.status(403).json({ error: "test_inbox" });
      if (state === "unavailable")
        return res.status(503).json({ error: "mail" });
      res.status(state === "pending" ? 202 : 200).json({ state });
    }),
  );
}
