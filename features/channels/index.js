// Channels, wholesale (B2B), in-store (POS) and bundle awareness.
// What Shopify allows on each channel, with sources: docs/channels.md.
// Bundle compatibility table: docs/compatibility.md.
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";
import {
  attributeOrder,
  deliverHandoff,
  mailReady,
  migrateHandoffs,
  orderTag,
  posReport,
  posRoutes,
} from "./pos.js";
import {
  companiesQuery,
  createDraft,
  draftView,
  inspect,
  reconcileDraft,
} from "./shopify.js";
import { language, strings } from "./strings.js";
import { heldLaunches, notifyHeld } from "./launch.js";
import {
  cancelDraft,
  eraseCustomer,
  eraseOrder,
  expireWholesale,
  markOrder,
  markTags,
  migrateWholesale,
  wholesaleReport,
  wholesaleTick,
} from "./wholesale.js";

const day = 86400000;
const denied = (error) => error?.name === "ShopifyScopeDenied";
const id = z.string().regex(/^\d{1,20}$/);
const checkInput = z.strictObject({ action: z.literal("channelsCheck"), id });
const acknowledgeInput = z.strictObject({
  action: z.literal("channelsAcknowledge"),
  id,
  digest: z.string().regex(/^[\w-]{43}$/),
});
const b2bInput = z.strictObject({
  action: z.literal("channelsB2bSet"),
  id,
  mode: z.enum(["excluded", "draft", "unset"]),
});
const companiesInput = z.strictObject({
  action: z.literal("channelsCompanies"),
  query: z.string().trim().max(60).default(""),
});
const draftInput = z.strictObject({
  action: z.literal("channelsDraftCreate"),
  key: z.uuid(),
  id,
  quantity: z.int().min(1).max(9999),
  location: z.string().regex(/^gid:\/\/shopify\/CompanyLocation\/\d{1,20}$/),
  locale: z.string().max(35).optional(),
});
const cancelInput = z.strictObject({
  action: z.literal("channelsWholesaleCancel"),
  key: z.uuid(),
});

const item = (ctx, variant) =>
  ctx.d.one(
    "SELECT id,title,plan,eta FROM items WHERE shop=? AND id=? AND url IS NOT NULL",
    ctx.shop,
    variant,
  ) ?? ctx.fail("unknown_variant", 404);
const b2bMode = (d, shop, variant) =>
  d.one("SELECT mode FROM channels_b2b WHERE shop=? AND id=?", shop, variant)
    ?.mode ?? null;

// Read Shopify, apply the rules, remember the result for the dashboard.
async function check(d, shop, g, row, now) {
  const result = await inspect(g, row, b2bMode(d, shop, row.id));
  if (!result) return null;
  d.run(
    `INSERT INTO channels_checks(shop,id,checked,result) VALUES(?,?,?,?)
     ON CONFLICT(shop,id) DO UPDATE SET checked=excluded.checked,result=excluded.result`,
    shop,
    row.id,
    now,
    JSON.stringify(result),
  );
  return result;
}
function stored(d, shop, variant) {
  const row = d.one(
    "SELECT checked,result,ack FROM channels_checks WHERE shop=? AND id=?",
    shop,
    variant,
  );
  if (!row) return null;
  const result = JSON.parse(row.result);
  return {
    ...result,
    checked: row.checked,
    acknowledged: !result.attention || row.ack === result.digest,
  };
}

// For the integrator: the built-in publish path can call this before an
// offer goes live and refuse unless `ok` is true (exact wiring:
// docs/verification/channels.md, "Shared edit"). It reads the database
// only. `ok` is true only when a check of this variant
//   - exists and found the variant in Shopify,
//   - was made before go-live (a check made while an offer was live says
//     nothing about what publishing will do),
//   - is at most `maxAge` old, and
//   - found nothing that needs attention, or the merchant acknowledged
//     exactly the warnings of that check.
// Everything else, including a result it cannot parse, is a refusal.
export function clearanceState(
  d,
  shop,
  variant,
  now = Date.now(),
  maxAge = day,
) {
  const refuse = (reason) => ({ ok: false, reason });
  let result;
  try {
    result = stored(d, shop, String(variant));
  } catch {
    return refuse("unchecked");
  }
  if (!result || !Array.isArray(result.warnings)) return refuse("unchecked");
  if (result.missing) return refuse("missing");
  if (result.phase !== "before") return refuse("live");
  if (
    !Number.isFinite(result.checked) ||
    result.checked > now + 60000 ||
    now - result.checked > maxAge
  )
    return refuse("stale");
  if (!result.acknowledged) return refuse("attention");
  return { ok: true, reason: null };
}
export function clearance(d, shop, variant, now = Date.now(), maxAge = day) {
  return clearanceState(d, shop, variant, now, maxAge).ok;
}

// For the timed launch worker (launches.js): make the check again right
// before a scheduled start, and answer like clearanceState. A confirmation
// is bound to the digest of the warnings it was given for, so it carries
// over only when Shopify still says exactly the same. Throws when Shopify
// cannot be read: the caller must treat that as "not cleared".
export async function recheck(d, shop, g, variant, now = Date.now()) {
  const row = d.one(
    "SELECT id,title,plan,eta FROM items WHERE shop=? AND id=? AND url IS NOT NULL",
    shop,
    String(variant),
  );
  // An older stored result must never clear a variant Shopify has lost.
  if (!row || !(await check(d, shop, g, row, now)))
    return { ok: false, reason: "missing" };
  return clearanceState(d, shop, row.id, now);
}

function bounded(d, sql, ...values) {
  return d.run(sql, ...values).changes === 500;
}

export default {
  name: "channels",
  flag: "FEATURE_CHANNELS",
  migrate(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS channels_checks(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        id TEXT NOT NULL,checked INTEGER NOT NULL,result TEXT NOT NULL,ack TEXT,
        PRIMARY KEY(shop,id));
      CREATE TABLE IF NOT EXISTS channels_b2b(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        id TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN('excluded','draft')),
        updated INTEGER NOT NULL,PRIMARY KEY(shop,id));
      -- Intent of one draftOrderCreate. No company, contact or buyer value.
      CREATE TABLE IF NOT EXISTS channels_drafts(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        key TEXT NOT NULL,id TEXT NOT NULL,quantity INTEGER NOT NULL,
        tag TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN('pending','created','rejected','absent')),
        draft TEXT,name TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,
        PRIMARY KEY(shop,key));
      CREATE INDEX IF NOT EXISTS channels_drafts_age ON channels_drafts(shop,created);
      -- One emailed preorder link requested at the till. payload is the
      -- sealed message and exists only while a retry is still possible.
      CREATE TABLE IF NOT EXISTS channels_handoffs(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        key TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,payload TEXT,
        state TEXT NOT NULL CHECK(state IN('pending','sent','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,updated INTEGER NOT NULL,
        PRIMARY KEY(shop,key));
      CREATE INDEX IF NOT EXISTS channels_handoffs_age ON channels_handoffs(shop,created);
      CREATE INDEX IF NOT EXISTS channels_handoffs_person ON channels_handoffs(shop,recipient);
    `);
    migrateHandoffs(db);
    migrateWholesale(db);
  },
  actions: {
    // Read-only towards Shopify, so any staff member with app access may run it.
    channelsCheck: {
      canEdit: false,
      async handler(ctx) {
        const input = checkInput.parse(ctx.body);
        const row = item(ctx, input.id);
        const result = await check(ctx.d, ctx.shop, ctx.g, row, ctx.now);
        if (!result) return { ok: false, reason: "missing" };
        return { ok: true, id: row.id, check: stored(ctx.d, ctx.shop, row.id) };
      },
    },
    channelsAcknowledge: {
      handler(ctx) {
        const input = acknowledgeInput.parse(ctx.body);
        // Only the warnings that were actually shown can be acknowledged.
        const changed = ctx.d.run(
          `UPDATE channels_checks SET ack=? WHERE shop=? AND id=?
           AND json_extract(result,'$.digest')=?`,
          input.digest,
          ctx.shop,
          input.id,
          input.digest,
        ).changes;
        return changed ? { ok: true } : { ok: false, reason: "stale" };
      },
    },
    channelsB2bSet: {
      handler(ctx) {
        const input = b2bInput.parse(ctx.body);
        const row = item(ctx, input.id);
        if (input.mode === "unset")
          ctx.d.run(
            "DELETE FROM channels_b2b WHERE shop=? AND id=?",
            ctx.shop,
            row.id,
          );
        else
          ctx.d.run(
            `INSERT INTO channels_b2b(shop,id,mode,updated) VALUES(?,?,?,?)
             ON CONFLICT(shop,id) DO UPDATE SET mode=excluded.mode,updated=excluded.updated`,
            ctx.shop,
            row.id,
            input.mode,
            ctx.now,
          );
        // The decision changes the warnings, so the old check is void.
        ctx.d.run(
          "DELETE FROM channels_checks WHERE shop=? AND id=?",
          ctx.shop,
          row.id,
        );
        return { ok: true, mode: input.mode === "unset" ? null : input.mode };
      },
    },
    // Company names are shown to the merchant and never stored.
    channelsCompanies: {
      async handler(ctx) {
        const input = companiesInput.parse(ctx.body);
        try {
          const { companyLocations } = await ctx.g(companiesQuery, {
            query: input.query || null,
          });
          return {
            ok: true,
            locations: companyLocations.nodes.map((node) => ({
              id: node.id,
              label: [node.company?.name, node.name]
                .filter(Boolean)
                .join(" · ")
                .slice(0, 160),
            })),
          };
        } catch (error) {
          if (denied(error)) return { ok: false, reason: "scope" };
          throw error;
        }
      },
    },
    // Uses the staff member's own token, so Shopify applies their draft
    // order permission as well as the app's scope.
    channelsDraftCreate: {
      async handler(ctx) {
        const input = draftInput.parse(ctx.body);
        const row = item(ctx, input.id);
        if (!row.plan || !row.eta) return { ok: false, reason: "no_offer" };
        if (b2bMode(ctx.d, ctx.shop, row.id) !== "draft")
          return { ok: false, reason: "b2b_mode" };
        return createDraft(ctx.d, ctx.shop, ctx.g, {
          key: input.key,
          item: row,
          quantity: input.quantity,
          location: input.location,
          locale: language(input.locale),
          v: ctx.v,
          env: ctx.env,
        });
      },
    },
    // Before the buyer completed the draft, cancelling a wholesale preorder
    // deletes the draft order. Afterwards it is an order, and the buyer (or
    // the merchant, through the order tools) cancels it like any preorder.
    // The staff member's own token is used, so Shopify applies their
    // permission to delete draft orders.
    channelsWholesaleCancel: {
      handler(ctx) {
        const input = cancelInput.parse(ctx.body);
        return cancelDraft(ctx, input.key, ctx.g);
      },
    },
  },
  routes: posRoutes,
  // Webhooks only mark or record. The worker reads Shopify.
  webhooks: {
    "orders/create"(ctx, payload) {
      markTags(ctx.d, ctx.shop, payload?.tags);
      attributeOrder(ctx, payload);
    },
    "orders/cancelled": (ctx, payload) =>
      markOrder(ctx.d, ctx.shop, payload?.id),
    "orders/edited": (ctx, payload) =>
      markOrder(ctx.d, ctx.shop, payload?.order_edit?.order_id),
  },
  events: {
    // A buyer cancelled through the cancellation feature. The units leave
    // the count at once; the next read confirms what is left.
    "preorder.cancelled"(ctx, event) {
      if (!/^\d{1,24}$/.test(String(event?.orderId ?? ""))) return;
      if (event.whole)
        ctx.d.run(
          "UPDATE channels_wholesale SET state='cancelled',recheck=0,updated=? WHERE shop=? AND order_id=? AND state IN('ordered','fulfilled')",
          Date.now(),
          ctx.shop,
          String(event.orderId),
        );
      else markOrder(ctx.d, ctx.shop, event.orderId);
    },
  },
  erase: {
    // customers/redact. A handoff row is found by the same keyed digest
    // the built-in alerts use, so no address has to be decrypted.
    customer(ctx, payload) {
      // Wholesale preorders are found by the contact's customer ID.
      eraseCustomer(ctx, payload?.customer?.id);
      const email = payload?.customer?.email;
      if (typeof email !== "string" || !email) return;
      ctx.d.run(
        "DELETE FROM channels_handoffs WHERE shop=? AND recipient=?",
        ctx.shop,
        recipientDigest(ctx.env.DATA_KEY, ctx.shop, email),
      );
    },
    order(ctx, orderId) {
      eraseOrder(ctx, orderId);
      ctx.d.run(
        "DELETE FROM channels_pos_orders WHERE shop=? AND order_tag=?",
        ctx.shop,
        orderTag(ctx.env, ctx.shop, orderId),
      );
    },
  },
  expire(ctx) {
    const { d, shop, now } = ctx;
    // A link that could not be sent within a day is given up, and the
    // sealed address goes with it.
    d.run(
      "UPDATE channels_handoffs SET state='failed',payload=NULL,updated=? WHERE shop=? AND state='pending' AND created<=?",
      now,
      shop,
      now - day,
    );
    const more = [
      bounded(
        d,
        `DELETE FROM channels_handoffs WHERE shop=? AND rowid IN(
         SELECT rowid FROM channels_handoffs WHERE shop=? AND created<=? LIMIT 500)`,
        shop,
        shop,
        now - 30 * day,
      ),
      bounded(
        d,
        `DELETE FROM channels_drafts WHERE shop=? AND rowid IN(
         SELECT rowid FROM channels_drafts WHERE shop=? AND created<=? LIMIT 500)`,
        shop,
        shop,
        now - 180 * day,
      ),
      bounded(
        d,
        `DELETE FROM channels_checks WHERE shop=? AND rowid IN(
         SELECT rowid FROM channels_checks WHERE shop=? AND checked<=? LIMIT 500)`,
        shop,
        shop,
        now - 90 * day,
      ),
      bounded(
        d,
        `DELETE FROM channels_pos_orders WHERE shop=? AND rowid IN(
         SELECT rowid FROM channels_pos_orders WHERE shop=? AND created<=? LIMIT 500)`,
        shop,
        shop,
        now - 400 * day,
      ),
      expireWholesale(ctx),
    ];
    return more.some(Boolean);
  },
  async tick(ctx) {
    const { d, shop, g } = ctx;
    // 0. Timed launches the re-check held: tell the merchant once.
    await notifyHeld(ctx);
    // 1. Emailed preorder links that the provider throttled or left open.
    for (const row of d.all(
      "SELECT * FROM channels_handoffs WHERE shop=? AND state='pending' AND payload IS NOT NULL AND updated<=? ORDER BY created LIMIT 10",
      shop,
      ctx.now - 60000,
    ))
      await deliverHandoff(ctx, shop, row);
    // 2. Draft orders whose answer was lost. Reading only.
    for (const row of d.all(
      "SELECT * FROM channels_drafts WHERE shop=? AND state='pending' AND created<=? ORDER BY created LIMIT 5",
      shop,
      ctx.now - 30000,
    ))
      try {
        await reconcileDraft(d, shop, g, row, ctx.now);
      } catch (error) {
        // Without the scope the create was refused too. Nothing to find.
        if (!denied(error)) throw error;
      }
    // 3. Wholesale preorders: follow each draft into its order, tell buyers
    // about a moved ship date, send what is due.
    await wholesaleTick(ctx);
    // 4. Keep the warnings fresh without anyone pressing a button.
    // Live offers: a merchant can lift the purchase-option requirement in
    // Shopify at any time. Saved drafts that are not live yet: the warning
    // has to be on the dashboard before the offer is published. A stored
    // result from the other phase (a draft that went live, an offer that
    // was paused) is replaced on the next pass.
    const stale = ctx.now - 6 * 3600000;
    const due = [
      ...d.all(
        `SELECT i.id,i.title,i.plan,i.eta FROM items i
         LEFT JOIN channels_checks c ON c.shop=i.shop AND c.id=i.id
         WHERE i.shop=? AND i.plan IS NOT NULL AND i.url IS NOT NULL
           AND (coalesce(c.checked,0)<=? OR json_extract(c.result,'$.phase')<>'live')
         ORDER BY coalesce(c.checked,0) LIMIT 3`,
        shop,
        stale,
      ),
      ...d.all(
        `SELECT i.id,i.title,i.plan,i.eta FROM items i
         JOIN draft_history h ON h.shop=i.shop AND h.id=i.id AND h.name<>''
           AND h.revision=(SELECT max(revision) FROM draft_history
             WHERE shop=i.shop AND id=i.id)
         LEFT JOIN channels_checks c ON c.shop=i.shop AND c.id=i.id
         WHERE i.shop=? AND i.plan IS NULL AND i.url IS NOT NULL
           AND (coalesce(c.checked,0)<=? OR json_extract(c.result,'$.phase')<>'before')
         ORDER BY coalesce(c.checked,0) LIMIT 3`,
        shop,
        stale,
      ),
    ];
    for (const row of due)
      try {
        if (!(await check(d, shop, g, row, ctx.now)))
          // Shopify no longer has the variant. Do not ask again every pass.
          d.run(
            `INSERT INTO channels_checks(shop,id,checked,result) VALUES(?,?,?,?)
             ON CONFLICT(shop,id) DO UPDATE SET checked=excluded.checked,result=excluded.result`,
            shop,
            row.id,
            ctx.now,
            JSON.stringify({
              phase: row.plan ? "live" : "before",
              // Never a clearance: there is nothing to publish.
              missing: true,
              warnings: [],
              attention: false,
              digest: "",
            }),
          );
      } catch (error) {
        if (!denied(error)) throw error;
        break;
      }
  },
  panel: "panel.html",
  load(ctx) {
    const { d, shop } = ctx;
    return {
      canEdit: Boolean(ctx.staff.canEdit),
      mail: mailReady(ctx.env),
      text: strings,
      // Scheduled starts the launch-time re-check held. Owner and editors.
      held: ctx.staff.canEdit ? heldLaunches(d, shop) : [],
      offers: d
        .all(
          "SELECT id,title,eta FROM items WHERE shop=? AND plan IS NOT NULL AND url IS NOT NULL ORDER BY title,id LIMIT 50",
          shop,
        )
        .map((row) => ({
          ...row,
          b2b: b2bMode(d, shop, row.id),
          check: stored(d, shop, row.id),
        })),
      // Checks and decisions made for products whose offer is not live yet.
      checks: d
        .all(
          `SELECT c.id,i.title FROM channels_checks c JOIN items i USING(shop,id)
           WHERE c.shop=? AND i.plan IS NULL ORDER BY c.checked DESC LIMIT 20`,
          shop,
        )
        .map((row) => ({
          ...row,
          b2b: b2bMode(d, shop, row.id),
          check: stored(d, shop, row.id),
        })),
      drafts: d
        .all(
          // Unanswered requests first, so one can never scroll out of view.
          "SELECT * FROM channels_drafts WHERE shop=? ORDER BY state='pending' DESC,created DESC LIMIT 10",
          shop,
        )
        .map(draftView),
      // Wholesale preorders, for the report and the dashboard line.
      wholesale: wholesaleReport(ctx),
      pos: posReport(d, shop, ctx.now),
    };
  },
};
