// Guided switch from STOQ and other preorder or waitlist apps (finish-plan
// 5.3): an ordered checklist with automatic detection of finished steps,
// and a monthly cost comparison at the merchant's own volumes.
//
// Environment: FEATURE_SWITCH=1 turns it on. Prices: see pricing.js.
import { z } from "zod";
import { compare, competitorPlans, ourPlans, sources } from "./pricing.js";
import { detected, stepIds, steps } from "./steps.js";
import { copy } from "./copy.js";

const day = 86400000;
const saveInput = z.strictObject({
  action: z.literal("switchSave"),
  source: z.enum(sources),
  done: z.array(z.enum(stepIds)).max(stepIds.length),
});
const compareInput = z.strictObject({
  action: z.literal("switchCompare"),
  source: z.enum(sources),
  orders: z.number().int().min(0).max(1000000),
  alerts: z.number().int().min(0).max(10000000),
  current: z.number().min(0).max(100000).optional(),
});

function progress(d, shop) {
  const row = d.one(
    "SELECT source,done FROM switch_progress WHERE shop=?",
    shop,
  );
  if (!row) return null;
  let done = [];
  try {
    done = JSON.parse(row.done).filter((id) => stepIds.includes(id));
  } catch {}
  return { source: sources.includes(row.source) ? row.source : "stoq", done };
}
// Alerts sent in the last 30 days: the merchant's own alert volume.
const alertVolume = (d, shop, now) =>
  d.one(
    "SELECT count(*) n FROM alerts WHERE shop=? AND sent>?",
    shop,
    now - 30 * day,
  ).n;

export default {
  name: "switch",
  flag: "FEATURE_SWITCH",
  migrate(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS switch_progress(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      source TEXT NOT NULL, done TEXT NOT NULL, updated INTEGER NOT NULL)`);
  },
  actions: {
    // The checklist is the merchant's own note. Saving it changes nothing
    // in Shopify and nothing in the other app.
    switchSave: {
      handler(ctx) {
        const { source, done } = saveInput.parse(ctx.body);
        const kept = steps[source].filter((id) => done.includes(id));
        ctx.d.run(
          `INSERT INTO switch_progress(shop,source,done,updated) VALUES(?,?,?,?)
           ON CONFLICT(shop) DO UPDATE SET source=excluded.source,
             done=excluded.done, updated=excluded.updated`,
          ctx.shop,
          source,
          JSON.stringify(kept),
          ctx.now,
        );
        return { ok: true, source, done: kept };
      },
    },
    switchCompare: {
      canEdit: false,
      handler(ctx) {
        const { action: _, ...input } = compareInput.parse(ctx.body);
        return { ok: true, ...compare(ctx.env, input) };
      },
    },
  },
  load(ctx) {
    const listed = competitorPlans(ctx.env);
    return {
      progress: progress(ctx.d, ctx.shop),
      detected: detected(ctx.d, ctx.shop),
      steps,
      usage: { alerts: alertVolume(ctx.d, ctx.shop, ctx.now) },
      priced: {
        ours: Boolean(ourPlans(ctx.env)),
        listed: sources.filter((source) => listed[source]),
      },
      copy,
    };
  },
  panel: "panel.html",
};
