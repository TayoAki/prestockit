// Per-shop API keys. The secret is shown once and only a digest is stored.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const keyLimit = 10;
export const revokedRetention = 30 * 86400000;
const shape = /^psk_([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/;
const digest = (id, secret) =>
  createHash("sha256")
    .update(id + "." + secret)
    .digest("hex");

export function migrateKeys(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS public_api_keys(
    shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN('read','write')),
    digest TEXT NOT NULL,
    created INTEGER NOT NULL,
    revoked INTEGER,
    last_used INTEGER);
  CREATE INDEX IF NOT EXISTS public_api_keys_shop ON public_api_keys(shop,created);`);
}

export function createKey(d, shop, label, scope, now) {
  const id = randomBytes(12).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  d.run(
    "INSERT INTO public_api_keys(shop,id,label,scope,digest,created) VALUES(?,?,?,?,?,?)",
    shop,
    id,
    label,
    scope,
    digest(id, secret),
    now,
  );
  return { id, key: "psk_" + id + "." + secret };
}

export function activeKeys(d, shop) {
  return d.one(
    "SELECT count(*) AS n FROM public_api_keys WHERE shop=? AND revoked IS NULL",
    shop,
  ).n;
}

export function listKeys(d, shop) {
  return d
    .all(
      `SELECT id,label,scope,created,revoked,last_used FROM public_api_keys
       WHERE shop=? ORDER BY created DESC,id LIMIT 50`,
      shop,
    )
    .map((row) => ({
      id: row.id,
      label: row.label,
      scope: row.scope,
      created: row.created,
      revoked: row.revoked,
      lastUsed: row.last_used,
    }));
}

export function revokeKey(d, shop, id, now) {
  return (
    d.run(
      "UPDATE public_api_keys SET revoked=? WHERE shop=? AND id=? AND revoked IS NULL",
      now,
      shop,
      id,
    ).changes > 0
  );
}

// The identifier part of a presented credential, for rate limiting only.
export function presentedId(header) {
  const match =
    typeof header === "string" &&
    /^Bearer psk_([A-Za-z0-9_-]{16})\./.exec(header);
  return match ? match[1] : null;
}

// Returns { shop, id, scope } for a live key, otherwise null.
export function verifyKey(d, header, now) {
  if (typeof header !== "string" || header.length > 80) return null;
  const match = shape.exec(header.replace(/^Bearer /, ""));
  if (!match || !header.startsWith("Bearer ")) return null;
  const row = d.one(
    "SELECT shop,id,scope,digest,revoked,last_used FROM public_api_keys WHERE id=?",
    match[1],
  );
  // Compare a digest even for an unknown id, so timing does not reveal ids.
  const expected = Buffer.from(row?.digest ?? digest("", ""), "hex");
  const given = Buffer.from(digest(match[1], match[2]), "hex");
  if (!timingSafeEqual(expected, given) || !row || row.revoked != null)
    return null;
  // One write an hour is enough to show the owner that a key is in use.
  if ((row.last_used ?? 0) < now - 3600000)
    d.run("UPDATE public_api_keys SET last_used=? WHERE id=?", now, row.id);
  return { shop: row.shop, id: row.id, scope: row.scope };
}

export function expireKeys(d, shop, now) {
  return (
    d.run(
      `DELETE FROM public_api_keys WHERE rowid IN (
         SELECT rowid FROM public_api_keys
         WHERE shop=? AND revoked IS NOT NULL AND revoked<=? LIMIT 500)`,
      shop,
      now - revokedRetention,
    ).changes >= 500
  );
}
