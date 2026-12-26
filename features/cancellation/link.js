// Signed "manage preorder" links. Other features import manageLink to put the
// link in their emails, so its name and signature are a public contract.
import { randomBytes } from "node:crypto";
import { signLink, verifyLink } from "../../feature-kit.js";
import { domain } from "../../shop.js";

const purpose = "cancellation";
const orderPattern = /^[1-9]\d{0,23}$/;
const tokenPattern = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export function migrateLinks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cancellation_links(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL,
      touched INTEGER NOT NULL,
      PRIMARY KEY(shop,order_id));
    CREATE INDEX IF NOT EXISTS cancellation_links_age ON cancellation_links(shop,touched);
  `);
}

// manageLink(ctx, shop, orderId) -> absolute https URL string.
//
// ctx is any feature or app context (only ctx.d and ctx.env are used), shop
// is the myshopify domain and orderId the numeric order ID as a string.
// The token is "<nonce>.<signature>". The nonce is random and per order, the
// signature binds shop, order and nonce. Neither carries buyer data, the
// order ID or the shop, and the token is not a delivery idempotency key.
// Calling it again for the same order returns the same link and renews its
// retention. The link opens the portal only while FEATURE_CANCELLATION=1.
export function manageLink(ctx, shop, orderId) {
  const { d, env } = ctx;
  if (typeof shop !== "string" || !domain.test(shop))
    throw Error("Invalid shop");
  if (typeof orderId !== "string" || !orderPattern.test(orderId))
    throw Error("Invalid order");
  if (!/^https:\/\//.test(env.APP_URL ?? "")) throw Error("Missing app URL");
  const now = Date.now();
  d.run(
    `INSERT INTO cancellation_links(shop,order_id,nonce,created,touched)
     VALUES(?,?,?,?,?)
     ON CONFLICT(shop,order_id) DO UPDATE SET touched=excluded.touched`,
    shop,
    orderId,
    randomBytes(16).toString("base64url"),
    now,
    now,
  );
  const { nonce } = d.one(
    "SELECT nonce FROM cancellation_links WHERE shop=? AND order_id=?",
    shop,
    orderId,
  );
  return (
    env.APP_URL.replace(/\/+$/, "") +
    "/f/cancellation/m/" +
    nonce +
    "." +
    signLink(env, purpose, [shop, orderId, nonce])
  );
}

// The shop and order a token authorizes, or undefined. Unknown, forged,
// erased and expired links are indistinguishable to the caller.
export function resolveLink(ctx, token) {
  if (typeof token !== "string" || token.length > 66) return;
  const match = tokenPattern.exec(token);
  if (!match) return;
  const row = ctx.d.one(
    "SELECT shop,order_id FROM cancellation_links WHERE nonce=?",
    match[1],
  );
  if (!row) return;
  if (
    !verifyLink(ctx.env, purpose, [row.shop, row.order_id, match[1]], match[2])
  )
    return;
  return { shop: row.shop, orderId: row.order_id };
}
