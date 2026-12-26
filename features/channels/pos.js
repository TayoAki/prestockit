// Backend for the POS UI extension in extensions/prestockit-pos.
//
// These are public routes (features/README.md, `routes`), so nothing is
// checked for us. Every request is authorized from the POS session token:
// a Shopify ID token signed with the app's client secret. The shop comes
// from the token's `dest` claim and never from the body.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifications, recipientDigest } from "../../alerts.js";
import { publicPlans } from "../../campaigns.js";
import { waitlistEnabled } from "../../mail.js";
import { posCountry, rememberMarket, signupGate } from "../markets/gate.js";
import { domain } from "../../shop.js";
import { qrPng } from "./qr.js";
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
// What staff chose at the till, and where. The location and the pinned
// staff member are reported by the device (POS Session API) and are used
// for attribution only: nothing is authorized from them.
const numeric = z.string().regex(/^\d{1,20}$/);
const choice = {
  quantity: z.int().min(1).max(99).default(1),
  location: numeric.optional(),
  staff: numeric.optional(),
};
const handoffInput = alertInput.extend({ key: z.uuid(), ...choice });
const linkInput = z.strictObject({
  key: z.uuid(),
  variant,
  locale: z.string().max(35).optional(),
  ...choice,
});
const codePattern = /^[A-Za-z0-9_-]{16}$/;
// The line item property that carries the hand-off into the order. The
// underscore keeps it out of most themes' carts; Shopify shows it on the
// order. It is a random code and says nothing about the buyer.
export const property = "_prestockit_pos";
const linkAge = 30 * 86400000;

export function migrateHandoffs(db) {
  const columns = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('channels_handoffs')")
      .all()
      .map(({ name }) => name),
  );
  for (const [name, type] of [
    // The public code of the hand-off link (/f/channels/h/<code>).
    ["code", "TEXT"],
    ["quantity", "INTEGER NOT NULL DEFAULT 1"],
    // POS location and pinned staff member as the device reported them,
    // and the signed-in account from the session token.
    ["location", "TEXT"],
    ["staff", "TEXT"],
    ["subject", "TEXT"],
    ["mode", "TEXT NOT NULL DEFAULT 'email'"],
    ["opened", "INTEGER"],
  ])
    if (!columns.has(name))
      db.exec(`ALTER TABLE channels_handoffs ADD COLUMN ${name} ${type}`);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS channels_handoffs_code ON channels_handoffs(code) WHERE code IS NOT NULL;
    -- An online order that came from a POS hand-off. No buyer value: the
    -- order is a keyed digest.
    CREATE TABLE IF NOT EXISTS channels_pos_orders(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_tag TEXT NOT NULL,code TEXT NOT NULL,location TEXT,staff TEXT,
      units INTEGER NOT NULL,created INTEGER NOT NULL,
      PRIMARY KEY(shop,order_tag));
    CREATE INDEX IF NOT EXISTS channels_pos_orders_age ON channels_pos_orders(shop,created);
  `);
}

export function orderTag(env, shop, order) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  return createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(["channels-pos-v1", shop, String(order)]))
    .digest("hex");
}

const handoffUrl = (env, code) =>
  env.APP_URL.replace(/\/+$/, "") + "/f/channels/h/" + code;
const linkReady = (env) => /^https:\/\/[^\s/]+/.test(env.APP_URL ?? "");

// orders/create: an order whose line carries a hand-off code is attributed
// to the POS location and staff member of that hand-off. Idempotent.
export function attributeOrder(ctx, payload) {
  const { d, env, shop } = ctx;
  const order = /^\d{1,24}$/.exec(String(payload?.id ?? ""))?.[0];
  if (!order || !Array.isArray(payload.line_items)) return;
  const units = new Map();
  for (const line of payload.line_items.slice(0, 250)) {
    const properties = Array.isArray(line?.properties) ? line.properties : [];
    const code = properties.find((entry) => entry?.name === property)?.value;
    if (typeof code !== "string" || !codePattern.test(code)) continue;
    const count = Number.isSafeInteger(line.quantity) ? line.quantity : 0;
    units.set(code, (units.get(code) ?? 0) + count);
  }
  for (const [code, count] of units) {
    const row = d.one(
      "SELECT location,staff FROM channels_handoffs WHERE shop=? AND code=?",
      shop,
      code,
    );
    if (!row) continue;
    d.run(
      "INSERT OR IGNORE INTO channels_pos_orders(shop,order_tag,code,location,staff,units,created) VALUES(?,?,?,?,?,?,?)",
      shop,
      orderTag(env, shop, order),
      code,
      row.location,
      row.staff,
      count,
      Date.now(),
    );
    // One order per hand-off is the rule; a second one keeps the first.
    break;
  }
}

// What the hand-offs of the last 30 days led to, per POS location and
// staff member. IDs only.
export function posReport(d, shop, now = Date.now()) {
  const since = now - linkAge;
  const places = d.all(
    `SELECT h.location,h.staff,count(*) links,
       coalesce(sum(h.opened IS NOT NULL),0) opened,
       coalesce(sum((SELECT count(*) FROM channels_pos_orders o WHERE o.shop=h.shop AND o.code=h.code)),0) orders,
       coalesce(sum((SELECT coalesce(sum(o.units),0) FROM channels_pos_orders o WHERE o.shop=h.shop AND o.code=h.code)),0) units
     FROM channels_handoffs h
     WHERE h.shop=? AND h.created>? AND h.code IS NOT NULL
     GROUP BY h.location,h.staff ORDER BY links DESC LIMIT 50`,
    shop,
    since,
  );
  const sum = (name) => places.reduce((total, row) => total + row[name], 0);
  return {
    links: sum("links"),
    opened: sum("opened"),
    orders: sum("orders"),
    units: sum("units"),
    places,
  };
}

export const mailReady = (env) =>
  Boolean(
    env.RESEND_API_KEY &&
    env.MAIL_FROM &&
    (env.NODE_ENV === "production" ||
      z.email().safeParse(env.QA_INBOX).success),
  );
const testInbox = (env, email) =>
  env.NODE_ENV !== "production" && email !== env.QA_INBOX;

// A plan ID alone can outlive a paused, expired or unprotected offer.
function item(d, shop, id) {
  return d.one(
    `SELECT i.id,i.title,i.url,i.stock,i.plan,i.eta,i.product_gid,p.id AS pending
     FROM items i LEFT JOIN pending_plans p USING(shop,id)
     WHERE i.shop=? AND i.id=? AND i.url IS NOT NULL`,
    shop,
    id,
  );
}
function activeOffer(ctx, shop, row) {
  const product = /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(
    row?.product_gid ?? "",
  );
  if (!product || !row.plan || !ctx.withinPlan(shop, "orders")) return false;
  return publicPlans(ctx.d, shop, [product[1]], Date.now()).some(
    (line) => line.id === row.id,
  );
}
function fresh(d, shop) {
  const now = Date.now();
  return !!d.one(
    `SELECT 1 FROM catalog_health JOIN stores USING(shop)
     WHERE shop=? AND state='ready' AND dirty=0 AND completed BETWEEN ? AND ?`,
    shop,
    now - 600000,
    now,
  );
}
function productLink(row) {
  const url = new URL(row.url);
  if (url.protocol !== "https:" || url.username || url.password)
    throw Error("Invalid POS product URL");
  url.searchParams.set("variant", row.id);
  return url.href;
}

// Send (or send again) the stored message of one handoff row. The message
// is sealed with the row so that a retry carries the identical payload.
export async function deliverHandoff(ctx, shop, row) {
  if (!row || row.state !== "pending" || !row.payload)
    return row?.state ?? "failed";
  if (!fresh(ctx.d, shop)) return "pending";
  const current = item(ctx.d, shop, row.id);
  if (!activeOffer(ctx, shop, current)) {
    ctx.d.run(
      "UPDATE channels_handoffs SET state='failed',payload=NULL,updated=? WHERE shop=? AND key=? AND state='pending'",
      Date.now(),
      shop,
      row.key,
    );
    return "failed";
  }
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

const newCode = () => randomBytes(12).toString("base64url");
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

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
    req.posSubject = session.subject;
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
  const waitlist = (shop, row) =>
    Boolean(row) &&
    !row.plan &&
    !row.pending &&
    row.stock != null &&
    row.stock <= 0 &&
    fresh(d, shop) &&
    ctx.withinPlan(shop, "alerts") &&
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
      const row = item(d, req.posShop, id);
      const active = activeOffer(ctx, req.posShop, row);
      res.json({
        state: active
          ? "preorder"
          : waitlist(req.posShop, row)
            ? "waitlist"
            : "none",
        title: row?.title ?? null,
        eta: active ? row.eta : null,
        url: active ? productLink(row) : null,
        mail: mailReady(env),
        // Whether a hand-off link (and its QR code) can be made here.
        link: active && linkReady(env),
        max: 99,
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
      if (testInbox(env, input.email))
        return res.status(403).json({ error: "test_inbox" });
      const result = await ctx.serial(shop, () => {
        // Recheck both inventory and merchant policy after queued work.
        if (!waitlist(shop, item(d, shop, input.variant))) return "unavailable";
        const market = signupGate(d, env, shop, posCountry(d, env, shop));
        if (!market.ok) return "unavailable";
        const started = Date.now();
        const accepted = alerts.subscribePublic(
          shop,
          input.variant,
          input.email,
          false,
          input.locale,
          undefined,
          undefined,
          market.market && { market: market.market },
        );
        if (accepted !== false && market.market)
          rememberMarket(d, env, shop, {
            id: input.variant,
            email: input.email,
            market: market.market,
            since: started,
          });
        return accepted;
      });
      if (result === "unavailable")
        return res.status(409).json({ error: "unavailable" });
      if (result === false) return res.status(429).json({ error: "limit" });
      // The same answer whether or not the address was already registered.
      res.status(202).json({
        accepted: true,
        ...(result?.confirm === true ? { confirm: true } : {}),
      });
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
      const recipient = recipientDigest(env.DATA_KEY, shop, input.email);
      const answer = (state) =>
        res.status(state === "pending" ? 202 : 200).json({ state });
      const prior = find();
      // A repeated key reports the first outcome and sends nothing new.
      if (prior) {
        if (
          prior.recipient !== recipient ||
          prior.id !== input.variant ||
          prior.quantity !== input.quantity
        )
          return res.status(409).json({ error: "unavailable" });
        return answer(prior.state);
      }
      if (!mailReady(env)) return res.status(503).json({ error: "mail" });
      const row = item(d, shop, input.variant);
      if (!activeOffer(ctx, shop, row))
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
      // One link per customer and variant per day is plenty.
      const existing = d.one(
        "SELECT state,quantity FROM channels_handoffs WHERE shop=? AND recipient=? AND id=? AND created>? AND state IN('pending','sent')",
        shop,
        recipient,
        row.id,
        day,
      );
      if (existing) {
        if (existing.quantity !== input.quantity)
          return res.status(409).json({ error: "unavailable" });
        return answer(existing.state);
      }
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
      // The link carries the variant and quantity staff chose into the
      // online preorder (the page at /h/<code> below).
      const code = linkReady(env) ? newCode() : null;
      const values = {
        title: row.title,
        date: row.eta,
        quantity: input.quantity,
        url: code ? handoffUrl(env, code) : productLink(row),
      };
      const subject = fill(text.subject, values)
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .slice(0, 200);
      d.run(
        "INSERT INTO channels_handoffs(shop,key,id,recipient,payload,state,created,updated,code,quantity,location,staff,subject,mode) VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,'email')",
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
        code,
        input.quantity,
        input.location ?? null,
        input.staff ?? null,
        req.posSubject || null,
      );
      const state = await ctx.serial(shop, () =>
        deliverHandoff(ctx, shop, find()),
      );
      if (state === "blocked")
        return res.status(403).json({ error: "test_inbox" });
      if (state === "unavailable")
        return res.status(503).json({ error: "mail" });
      answer(state);
    }),
  );

  // The same hand-off without an address: staff show the link, or its QR
  // code, and the customer opens it on their own phone. No mail is sent
  // and nothing about the customer is stored.
  router.post(
    "/pos/link",
    guard((req, res) => {
      const shop = req.posShop;
      const input = linkInput.parse(req.body);
      if (!linkReady(env)) return res.status(503).json({ error: "config" });
      const answer = (code) =>
        res.json({
          url: handoffUrl(env, code),
          qr: handoffUrl(env, code).replace("/h/", "/q/") + ".png",
        });
      const prior = d.one(
        "SELECT code,mode,id,quantity FROM channels_handoffs WHERE shop=? AND key=?",
        shop,
        input.key,
      );
      // A repeated key shows the first link again.
      if (prior)
        return prior.code &&
          prior.mode === "qr" &&
          prior.id === input.variant &&
          prior.quantity === input.quantity
          ? answer(prior.code)
          : res.status(409).json({ error: "unavailable" });
      const row = item(d, shop, input.variant);
      if (!activeOffer(ctx, shop, row))
        return res.status(409).json({ error: "unavailable" });
      if (
        d.one(
          "SELECT 1 FROM channels_handoffs WHERE shop=? AND created>? LIMIT 1 OFFSET 199",
          shop,
          Date.now() - 86400000,
        )
      )
        return res.status(429).json({ error: "limit" });
      const code = newCode();
      d.run(
        "INSERT INTO channels_handoffs(shop,key,id,recipient,payload,state,created,updated,code,quantity,location,staff,subject,mode) VALUES(?,?,?,'',NULL,'sent',?,?,?,?,?,?,?,'qr')",
        shop,
        input.key,
        row.id,
        Date.now(),
        Date.now(),
        code,
        input.quantity,
        input.location ?? null,
        input.staff ?? null,
        req.posSubject || null,
      );
      answer(code);
    }),
  );

  // Public: what the link and the QR code open. The code is the whole
  // capability, and all it gives is a page that leads to the shop's own
  // cart. Limits are per code, never per caller address.
  const open = rateLimit({
    windowMs: 60000,
    limit: 60,
    keyGenerator: (req) => "h:" + String(req.params.code).slice(0, 16),
  });
  const handoff = (code) => {
    if (!codePattern.test(code ?? "")) return null;
    const row = d.one(
      "SELECT shop,id,quantity,created FROM channels_handoffs WHERE code=?",
      code,
    );
    if (
      !row ||
      Date.now() - row.created > linkAge ||
      !ctx.permitted(row.shop) ||
      !ctx.accepted(row.shop) ||
      !d.one("SELECT 1 FROM stores WHERE shop=?", row.shop)
    )
      return null;
    return row;
  };
  const headers = (res, form = "'none'") =>
    res.set({
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action " +
        form,
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
  router.get("/h/:code", open, (req, res) => {
    const text =
      strings[language(req.acceptsLanguages()[0] ?? "en")].handoffPage;
    const page = (status, body, extra) =>
      headers(res, extra)
        .status(status)
        .type("html")
        .send(
          '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
            escape(text.title) +
            "</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1f2933}button,a.b{display:block;width:100%;box-sizing:border-box;margin:16px 0;padding:14px;border:0;border-radius:8px;background:#173933;color:#fff;font:inherit;font-weight:600;text-align:center;text-decoration:none}</style></head><body>" +
            body +
            "</body></html>",
        );
    const row = handoff(req.params.code);
    if (!row) return page(404, "<p>" + escape(text.gone) + "</p>");
    const offer = item(d, row.shop, row.id);
    let origin, product;
    try {
      const link = productLink(offer);
      origin = new URL(link).origin;
      product = escape(link);
    } catch {
      return page(404, "<p>" + escape(text.gone) + "</p>");
    }
    if (!activeOffer(ctx, row.shop, offer))
      // The offer ended since the link was made. The product page says
      // what applies now.
      return page(
        410,
        "<h1>" +
          escape(offer.title) +
          "</h1><p>" +
          escape(text.ended) +
          '</p><a class="b" href="' +
          product +
          '">' +
          escape(text.view) +
          "</a>",
      );
    d.run(
      "UPDATE channels_handoffs SET opened=coalesce(opened,?) WHERE code=?",
      Date.now(),
      req.params.code,
    );
    const hidden = (name, value) =>
      '<input type="hidden" name="' +
      escape(name) +
      '" value="' +
      escape(value) +
      '">';
    // The theme's own product form contract: POST /cart/add with the
    // variant, the quantity and the preorder selling plan. Shopify then
    // shows the cart, and the ship date and terms again at checkout.
    page(
      200,
      "<h1>" +
        escape(offer.title) +
        "</h1><p>" +
        escape(fill(text.quantity, { count: row.quantity })) +
        "<br>" +
        escape(fill(text.ships, { date: offer.eta })) +
        "</p><p>" +
        escape(text.terms) +
        '</p><form method="post" action="' +
        escape(origin + "/cart/add") +
        '">' +
        hidden("id", offer.id) +
        hidden("quantity", row.quantity) +
        hidden("selling_plan", offer.plan) +
        hidden("properties[" + property + "]", req.params.code) +
        "<button>" +
        escape(text.continue) +
        '</button></form><p><a href="' +
        product +
        '">' +
        escape(text.view) +
        "</a></p>",
      origin,
    );
  });
  router.get("/q/:code.png", open, (req, res) => {
    if (!handoff(req.params.code) || !linkReady(env))
      return headers(res).sendStatus(404);
    headers(res)
      .type("png")
      .send(qrPng(handoffUrl(env, req.params.code), 6));
  });
}
