import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CampaignError } from "./campaigns.js";

const minute = 60000;
const day = 86400000;
export function migrateRules(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_rules(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      revision INTEGER NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
      threshold INTEGER NOT NULL CHECK(threshold BETWEEN 0 AND 9999),
      observed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS stock_baseline(
      shop TEXT NOT NULL, id TEXT NOT NULL, quantity INTEGER NOT NULL,
      PRIMARY KEY(shop,id),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS stock_crossings(
      shop TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      observed INTEGER NOT NULL, threshold INTEGER NOT NULL,
      prior INTEGER NOT NULL, quantity INTEGER NOT NULL,
      PRIMARY KEY(shop, observed, id),
      FOREIGN KEY(shop,id) REFERENCES items(shop,id) ON DELETE CASCADE);
  `);
}
const revision = z
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const threshold = z.int().min(0).max(9999);
const proof = z.string().regex(/^\d{1,16}\.[a-f0-9]{64}$/);
const action = z.literal("stockRules");
const input = z.discriminatedUnion("mode", [
  z.strictObject({ action, mode: z.literal("load") }),
  z.strictObject({ action, mode: z.literal("preview"), revision, threshold }),
  z.strictObject({
    action,
    mode: z.literal("enable"),
    revision,
    threshold,
    proof,
  }),
  z.strictObject({ action, mode: z.literal("disable"), revision, proof }),
]);
function stale() {
  throw new CampaignError("dry_run_stale", 409);
}
function current(d, shop, now) {
  const row = d.one(
    `SELECT a.generation,s.dirty,h.completed,h.attempted,h.state,
     coalesce(r.revision,0) revision,coalesce(r.enabled,0) enabled,
     coalesce(r.threshold,5) threshold,coalesce(r.observed,0) observed
     FROM installations a JOIN stores s USING(shop)
     LEFT JOIN catalog_health h USING(shop) LEFT JOIN stock_rules r USING(shop)
     WHERE a.shop=?`,
    shop,
  );
  if (!row) return;
  row.fresh =
    row.dirty === 0 &&
    row.state === "ready" &&
    Number.isSafeInteger(row.completed) &&
    row.attempted > 0 &&
    row.attempted <= row.completed &&
    row.completed >= row.observed &&
    row.completed <= now &&
    now - row.completed < 5 * minute;
  return row;
}
// Use verified online quantities only. Unlisted, missing and unknown variants
// lose their baseline, so their return cannot invent a threshold crossing.
const catalog = `FROM items i JOIN catalog_meta c USING(shop,id)
 WHERE i.shop=? AND i.url IS NOT NULL AND typeof(i.stock)='integer'`;
function baseline(d, shop) {
  d.run("DELETE FROM stock_baseline WHERE shop=?", shop);
  d.run(
    "INSERT INTO stock_baseline SELECT i.shop,i.id,i.stock " + catalog,
    shop,
  );
}
export function observeStock(d, shop, now = Date.now()) {
  let changes = 0;
  d.atomic(() => {
    const row = current(d, shop, now);
    if (!row?.fresh || !row.enabled || row.completed <= row.observed) return;
    changes = d.run(
      `INSERT INTO stock_crossings
      SELECT i.shop,i.id,?,?,?,b.quantity,i.stock
      FROM items i JOIN catalog_meta c USING(shop,id) JOIN stock_baseline b USING(shop,id)
      WHERE i.shop=? AND i.url IS NOT NULL AND typeof(i.stock)='integer'
      AND (b.quantity<=?)<>(i.stock<=?)`,
      row.revision,
      row.completed,
      row.threshold,
      shop,
      row.threshold,
      row.threshold,
    ).changes;
    baseline(d, shop);
    d.run(
      "UPDATE stock_rules SET observed=? WHERE shop=?",
      row.completed,
      shop,
    );
    d.run(
      `DELETE FROM stock_crossings WHERE shop=? AND
      (observed<=? OR rowid NOT IN (SELECT rowid FROM stock_crossings WHERE shop=? ORDER BY observed DESC,id DESC LIMIT 200))`,
      shop,
      now - 30 * day,
      shop,
    );
  });
  return changes;
}
function restocks(d, shop) {
  // A positive sibling is enough to withdraw an offer from the current widget.
  // Never infer that Shopify checkout or an external protection has changed.
  return d.all(
    `WITH back AS (
    SELECT product_gid,count(*) n FROM items WHERE shop=? AND url IS NOT NULL AND stock>0 GROUP BY product_gid)
    SELECT i.id,i.title,b.n AS inStock,
      CASE WHEN i.planonly=1 AND i.has_group=1 AND c.group_ref=i.groupid AND p.id IS NOT NULL
         THEN 1 ELSE 0 END AS recognized
    FROM items i JOIN back b USING(product_gid)
      JOIN catalog_meta c USING(shop,id) LEFT JOIN protections p USING(shop,id)
    WHERE i.shop=? AND i.plan IS NOT NULL AND i.url IS NOT NULL
    ORDER BY i.id LIMIT 20`,
    shop,
    shop,
  );
}
function suggestions(d, shop, now) {
  // Aggregate requests inside SQLite. No addresses, recipient keys or order
  // references cross the reporting boundary. Require every sibling to qualify.
  return d.all(
    `WITH waiting AS (
      SELECT id,count(*) n,max(created) latest FROM alerts
      WHERE shop=? AND sent IS NULL AND attempt<7 AND created>? AND created<=?
      GROUP BY id
    ), eligible AS (
      SELECT i.product_gid,i.id,i.title,i.variant_count,w.n,w.latest,
        CASE WHEN i.stock<=0 AND typeof(i.stock)='integer' AND i.policy='DENY'
          AND i.planonly=0 AND i.plan IS NULL AND i.has_group=0
          AND c.group_ref IS NULL AND c.price IS NOT NULL AND c.currency IS NOT NULL
          AND c.handle IS NOT NULL AND p.id IS NULL AND coalesce(a.enabled,1)=1
          AND NOT EXISTS (SELECT 1 FROM pending_plans x WHERE x.shop=i.shop AND x.id=i.id)
          THEN 1 ELSE 0 END AS ready
      FROM items i LEFT JOIN catalog_meta c USING(shop,id)
      LEFT JOIN alert_preferences a USING(shop,id)
      LEFT JOIN protections p USING(shop,id)
      LEFT JOIN waiting w ON w.id=i.id
      WHERE i.shop=? AND i.product_gid IS NOT NULL AND i.url IS NOT NULL
    ), products AS (
      SELECT product_gid,sum(n) requests,max(latest) latest,count(*) variants
      FROM eligible GROUP BY product_gid
      HAVING min(ready)=1 AND count(variant_count)=count(*) AND min(variant_count)=count(*)
        AND max(variant_count)=count(*) AND sum(n)>=3
      ORDER BY requests DESC,product_gid LIMIT 10
    )
    SELECT p.requests,p.latest,p.variants,i.id,i.title
    FROM products p JOIN eligible i ON i.product_gid=p.product_gid
    WHERE i.id=(SELECT t.id FROM eligible t WHERE t.product_gid=p.product_gid ORDER BY t.n DESC,t.id LIMIT 1)
    ORDER BY p.requests DESC,p.product_gid`,
    shop,
    now - 90 * day,
    now,
    shop,
  );
}
export function stockRules(
  d,
  shop,
  actor,
  key,
  body,
  { owner = false, now = Date.now() } = {},
) {
  const command = input.parse(body);
  let result;
  d.atomic(() => {
    const row = current(d, shop, now);
    if (!row || !actor || !key) throw new CampaignError("staff_access", 403);
    const {
      generation,
      revision,
      enabled,
      threshold,
      completed,
      observed,
      fresh,
    } = row;
    const sign = (expires, ...values) =>
      expires +
      "." +
      createHmac("sha256", key)
        .update(
          JSON.stringify([
            "stock-v1",
            generation,
            shop,
            String(actor),
            revision,
            expires,
            ...values,
          ]),
        )
        .digest("hex");
    function verify(expected, expires) {
      if (
        !Number.isSafeInteger(expires) ||
        expires <= now ||
        command.proof.length !== expected.length ||
        !timingSafeEqual(Buffer.from(command.proof), Buffer.from(expected))
      )
        stale();
    }
    if (command.mode === "load") {
      result = {
        revision,
        threshold,
        enabled: Boolean(enabled),
        fresh,
        completed,
        observed,
        ...(enabled ? { proof: sign(now + 10 * minute, "disable") } : {}),
        events: d.all(
          `SELECT x.id,i.title,x.observed,x.threshold,x.prior,x.quantity
        FROM stock_crossings x JOIN items i USING(shop,id)
        WHERE x.shop=? AND x.observed>? ORDER BY x.observed DESC,x.id DESC LIMIT 20`,
          shop,
          now - 30 * day,
        ),
        restocks: fresh ? restocks(d, shop) : [],
        ...(owner === true && fresh
          ? { suggestions: suggestions(d, shop, now) }
          : {}),
      };
      return;
    }
    if (command.revision !== revision) stale();
    const expires = command.proof
      ? Number(command.proof.split(".")[0])
      : Math.min(now + 3 * minute, completed + 5 * minute);
    if (command.mode === "disable") {
      if (!enabled) stale();
      verify(sign(expires, "disable"), expires);
      d.run(
        "UPDATE stock_rules SET enabled=0,revision=revision+1 WHERE shop=?",
        shop,
      );
      d.run("DELETE FROM stock_baseline WHERE shop=?", shop);
      result = { revision: revision + 1, enabled: false };
      return;
    }
    if (!fresh) stale();
    const records = d.all(
      "SELECT i.id,i.title,i.stock " + catalog + " ORDER BY i.id",
      shop,
    );
    const token = sign(
      expires,
      "enable",
      completed,
      command.threshold,
      records,
    );
    if (command.mode === "preview") {
      const matches = records.filter((r) => r.stock <= command.threshold);
      result = {
        revision,
        completed,
        matched: matches.length,
        total: records.length,
        examples: matches.slice(0, 10),
        proof: token,
        expires,
      };
      return;
    }
    verify(token, expires);
    d.run(
      `INSERT INTO stock_rules VALUES(?,?,1,?,?) ON CONFLICT(shop) DO UPDATE
      SET revision=excluded.revision, enabled=1,threshold=excluded.threshold,observed=excluded.observed`,
      shop,
      revision + 1,
      command.threshold,
      completed,
    );
    baseline(d, shop);
    result = { revision: revision + 1, enabled: true };
  });
  return result;
}
