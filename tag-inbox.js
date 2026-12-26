import { randomUUID } from "node:crypto";
import { delayOrderTag } from "./mail.js";
import { tagSettings, tagPaidOrder, tagErased } from "./order-tags.js";
import { entitlement } from "./billing.js";

const minute = 60000;
export function migrateTagInbox(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS order_tag_inbox(
 shop TEXT NOT NULL REFERENCES stores ON DELETE CASCADE,
 order_tag TEXT NOT NULL, payload TEXT, generation TEXT NOT NULL,
 revision INTEGER NOT NULL, queued INTEGER NOT NULL, due INTEGER NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0, claim TEXT,
 PRIMARY KEY(shop,order_tag));
 CREATE INDEX IF NOT EXISTS order_tag_next ON order_tag_inbox(shop,due);
 CREATE TRIGGER IF NOT EXISTS purge_tag_jobs AFTER UPDATE OF generation ON installations
 WHEN old.generation IS NOT new.generation BEGIN
 DELETE FROM order_tag_inbox WHERE shop=old.shop;
 END;
 CREATE TRIGGER IF NOT EXISTS discard_tag_jobs AFTER UPDATE ON order_tag_rules
 WHEN old.revision<>new.revision OR new.enabled=0 BEGIN
 DELETE FROM order_tag_inbox WHERE shop=old.shop;
 END;`);
}
export function forgetPaidOrder(d, shop, orderTag) {
  d.run(
    "delete from order_tag_inbox where shop=? and order_tag=?",
    shop,
    orderTag,
  );
}
export function paidTags(d, v, env, signing) {
  function consent(shop) {
    if (env.ORDER_TAGS !== "1" || !signing?.accepted(shop)) return;
    return signing.forShop(shop)?.revision;
  }
  // Shopify sends only admin_graphql_api_id on this subscription. Neither
  // the body, customer information nor the human order name is ever stored.
  function accept(shop, gid, triggered, now = Date.now()) {
    const agreement = consent(shop);
    if (!agreement) return;
    const settings = tagSettings(d, shop, env);
    if (!settings.enabled) return;
    const match =
      typeof gid === "string" &&
      /^gid:\/\/shopify\/Order\/([1-9]\d{0,23})$/.exec(gid);
    const clock = Date.parse(triggered);
    if (
      !match ||
      !Number.isSafeInteger(clock) ||
      clock < settings.activeFrom ||
      clock < now - 86400000 ||
      clock > now + minute ||
      tagErased(d, shop, env, match[1])
    )
      return;
    const digest = delayOrderTag(env.DATA_KEY, shop, gid);
    d.run(
      `INSERT OR IGNORE INTO order_tag_inbox(shop,order_tag,payload,generation,revision,queued,due)
   SELECT i.shop,?,?,i.generation,r.revision,?,? FROM installations i
   JOIN order_tag_rules r USING(shop,generation) WHERE i.shop=? AND r.enabled=1
    AND r.revision=? AND r.agreement=? AND NOT EXISTS(
      SELECT 1 FROM order_tag_runs WHERE shop=i.shop AND order_tag=?)`,
      digest,
      v.seal(shop, { gid, agreement, revision: settings.revision }),
      now,
      now,
      shop,
      settings.revision,
      agreement,
      digest,
    );
  }
  async function tick(shop, g, now = Date.now()) {
    if (env.ORDER_TAGS !== "1") return;
    const rows = d.all(
      "select order_tag from order_tag_inbox where shop=? and due<=? and queued>? and payload is not null order by due limit 5",
      shop,
      now,
      now - 86400000,
    );
    if (!rows.length) return;
    const agreement = consent(shop);
    if (!agreement || !(await entitlement(env, shop, g)).allowed) return;
    for (const row of rows) {
      const claimedAt = Math.max(now, Date.now());
      const claim = randomUUID();
      const key = [shop, row.order_tag];
      const job = d.one(
        `update order_tag_inbox set due=?,claim=?,attempts=attempts+1 where shop=? and order_tag=? and due<=? and queued>?
    AND exists(select 1 from installations i join order_tag_rules r using(shop,generation)
    where i.shop=order_tag_inbox.shop and i.generation=order_tag_inbox.generation and r.revision=order_tag_inbox.revision and r.agreement=? and r.enabled=1)
    returning payload,attempts,revision,queued`,
        claimedAt + 5 * minute,
        claim,
        ...key,
        claimedAt,
        claimedAt - 86400000,
        agreement,
      );
      if (!job) continue;
      let state = "retry";
      try {
        const info = v.open(shop, job.payload);
        if (
          info.agreement !== agreement ||
          info.revision !== job.revision ||
          delayOrderTag(env.DATA_KEY, shop, info.gid) !== row.order_tag ||
          consent(shop) !== agreement
        )
          state = "disabled";
        else {
          v.audit(shop, "preorder_tag_check");
          // tagPaidOrder reserves its own durable run BEFORE any mutation.
          // Retry only an explicitly safe read failure, never an ambiguous write.
          ({ state } = await tagPaidOrder(
            d,
            shop,
            g,
            env,
            info.gid,
            agreement,
            job.revision,
            job.queued + 86400000,
          ));
        }
      } catch {
        // Access or read failure. The service's write receipt makes any
        // later read observe a pending result instead of replaying the write.
        state = "retry";
      }
      if (state === "retry" && job.attempts < 5)
        d.run(
          "update order_tag_inbox set due=?,claim=null where shop=? and order_tag=? and claim=?",
          Math.max(claimedAt, Date.now()) + minute * 2 ** job.attempts,
          ...key,
          claim,
        );
      else if (state === "retry")
        d.run(
          "update order_tag_inbox set payload=null, claim=null where shop=? and order_tag=? and claim=?",
          ...key,
          claim,
        );
      else
        d.run(
          "delete from order_tag_inbox where shop=? and order_tag=? and claim=?",
          ...key,
          claim,
        );
    }
  }
  return { accept, tick };
}
