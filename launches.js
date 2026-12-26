import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CampaignError,
  checkOffer,
  requireChannelReview,
  requireStandaloneProduct,
  guardOffer,
  finishOffer,
} from "./campaigns.js";
import { entitlement } from "./billing.js";
import { family, fromStock, publish, sync } from "./shop.js";
import { clearanceState, recheck } from "./features/channels/index.js";

const minute = 60000;
const id = z.string().regex(/^[1-9]\d{0,23}$/);
const base = { action: z.literal("launch"), id };
const input = z.discriminatedUnion("mode", [
  z.strictObject({ ...base, mode: z.literal("cancel"), run: z.uuid() }),
  z.strictObject({
    ...base,
    mode: z.literal("preview"),
    revision: z.int().positive(),
    start: z.int().positive(),
  }),
  z.strictObject({
    ...base,
    mode: z.literal("confirm"),
    revision: z.int().positive(),
    start: z.int().positive(),
    proof: z.string().max(100),
    channels: z.literal(true),
    capacity: z.literal(true),
  }),
]);
export const launchTimezone = `query LaunchTimezone { shop { ianaTimezone } }`;
// With the channels feature on, the merchant's own channel check stands in
// for the operator-recorded channel review (campaigns.js): fresh and
// confirmed when the launch is scheduled, and made again by the worker
// right before the launch fires. With the feature off the operator review
// is required exactly as before.
const selfServe = (env) => env.FEATURE_CHANNELS === "1";
// Why the worker held a launch instead of publishing it. A held launch
// published nothing, and the merchant is told (features/channels/launch.js).
const holds = new Set(["channels_attention", "channels_unavailable"]);
export function migrateLaunches(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS launches(
 shop TEXT NOT NULL,id TEXT NOT NULL,run TEXT NOT NULL UNIQUE,revision INTEGER NOT NULL,
 starts INTEGER NOT NULL,zone TEXT NOT NULL,eta TEXT NOT NULL,confirmed INTEGER NOT NULL,
 authorization TEXT NOT NULL,actor TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,
 PRIMARY KEY(shop,id,revision),
 FOREIGN KEY(shop,id,revision) REFERENCES draft_history(shop,id,revision) ON DELETE CASCADE);
 CREATE UNIQUE INDEX IF NOT EXISTS one_pending_launch ON launches(shop,id) WHERE state IN ('queued','checking');
 CREATE INDEX IF NOT EXISTS launch_due ON launches(shop,state,starts);`);
  // 'pending' while the merchant still has to be told about a held launch.
  if (
    !db
      .prepare("pragma table_info(launches)")
      .all()
      .some((column) => column.name === "notice")
  )
    db.exec("ALTER TABLE launches ADD COLUMN notice TEXT");
}
function deny(code) {
  throw new CampaignError(code, 409);
}
function tag(secret, ...fields) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["timed-launch-v1", ...fields]))
    .digest("hex");
}
function binding(secret, shop, generation, agreement, r) {
  return tag(
    secret,
    shop,
    generation,
    agreement,
    r.actor,
    r.run,
    r.id,
    r.revision,
    r.starts,
    r.zone,
    r.eta,
    r.confirmed,
    r.fingerprint,
  );
}
export function scheduled(d, shop) {
  return d.all(
    `select id,run,revision,starts,zone,eta,state,reason from launches where shop=? and
   (state in ('queued','checking') or confirmed>?) order by (state='queued') desc,starts desc limit 50`,
    shop,
    Date.now() - 30 * 86400000,
  );
}
function generationOf(d, shop) {
  return d.one("select generation from installations where shop=?", shop)
    ?.generation;
}
function candidate(d, shop, id) {
  // A variant presold from stock (features/quantity-caps) denies overselling
  // and holds stock. fromStock is always false without that feature.
  const terms = fromStock(d, shop, id)
    ? "i.policy='DENY' and i.stock>0"
    : "i.policy='CONTINUE' and i.stock<=0";
  return d.one(
    `select i.*,h.revision,h.date,h.fingerprint,c.price,c.currency from items i
   join draft_history h using(shop,id) join catalog_meta c using(shop,id)
   join protections p using(shop,id)
   where i.shop=? and i.id=? and i.url is not null and ${terms} and i.planonly=1
   and i.plan is null and i.has_group=0 order by h.revision desc limit 1`,
    shop,
    id,
  );
}
export async function launchAction(d, shop, subject, agreement, env, g, body) {
  const x = input.parse(body);
  if (!subject || !agreement || env.LAUNCH_SCHEDULER !== "1")
    deny("launch_blocked");
  if (x.mode === "cancel") {
    const result = d.run(
      "update launches set state='cancelled' where shop=? and id=? and run=? and state='queued'",
      shop,
      x.id,
      x.run,
    );
    if (!result.changes) deny("draft_conflict");
    return { cancelled: true };
  }
  const generation = generationOf(d, shop);
  if (!generation) deny("launch_blocked");
  const billing = await entitlement(env, shop, g);
  if (!billing.allowed || billing.ending) deny("launch_blocked");
  const {
    shop: { ianaTimezone: zone },
  } = await g(launchTimezone, {});
  if (!zone) deny("launch_blocked");
  await sync(d, shop, g);
  const now = Date.now(),
    actor = tag(env.DATA_KEY, shop, generation, String(subject));
  const r = candidate(d, shop, x.id);
  if (!r || r.revision !== x.revision || generation !== generationOf(d, shop))
    deny("draft_conflict");
  if (
    !checkOffer(d, shop, r, {
      action: "publish",
      id: r.id,
      revision: r.revision,
      date: r.date,
      capacity: true,
      channels: true,
    })
  )
    deny("draft_conflict");
  if (
    x.start < now + minute ||
    x.start >= Date.parse(r.date + "T12:00Z") - 2 * minute ||
    x.start > now + 30 * 86400000
  )
    deny("launch_time");
  if (selfServe(env)) {
    // Under 24 hours old, made before go-live, warnings confirmed.
    if (!clearanceState(d, shop, r.id, now).ok) deny("channels_check_required");
  } else requireChannelReview(d, shop, r, env, null, x.start);
  const count = d.one(
    "select count(*) n from launches where shop=? and state in ('queued','checking')",
    shop,
  ).n;
  if (
    count >= 10 ||
    d.one(
      "select 1 from launches where shop=? and state in ('queued','checking') and abs(starts-?) < ?",
      shop,
      x.start,
      2 * minute,
    ) ||
    d.one(
      // A held launch published nothing, so its draft can be scheduled again.
      "select 1 from launches where shop=? and id=? and ((revision=? and state<>'held') or state in ('queued','checking'))",
      shop,
      x.id,
      x.revision,
    )
  )
    deny("launch_conflict");
  const exp =
    x.mode === "preview" ? now + 5 * minute : Number(x.proof.split(".")[0]);
  const proof =
    exp +
    "." +
    tag(
      env.DATA_KEY,
      shop,
      generation,
      actor,
      agreement,
      x.id,
      r.revision,
      r.date,
      r.title,
      r.price,
      r.currency,
      r.fingerprint,
      x.start,
      zone,
      exp,
    );
  const local = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "long",
    timeZone: zone,
  }).format(x.start);
  if (x.mode === "preview")
    return {
      local,
      zone,
      title: r.title,
      price: r.price,
      currency: r.currency,
      eta: r.date,
      proof,
    };
  if (x.proof !== proof || !Number.isSafeInteger(exp) || exp <= now)
    deny("preview_changed");
  const row = {
    actor,
    fingerprint: r.fingerprint,
    run: randomUUID(),
    id: x.id,
    revision: r.revision,
    starts: x.start,
    zone,
    eta: r.date,
    confirmed: now,
  };
  d.atomic(() => {
    d.run(
      "delete from launches where shop=? and id=? and revision=? and state='held'",
      shop,
      x.id,
      r.revision,
    );
    d.run(
      `insert into launches(shop,id,run,revision,starts,zone,eta,confirmed,authorization,actor,state,reason)
       values(?,?,?,?,?,?,?,?,?,?,'queued',null)`,
      shop,
      x.id,
      row.run,
      r.revision,
      x.start,
      zone,
      r.date,
      now,
      binding(env.DATA_KEY, shop, generation, agreement, row),
      actor,
    );
  });
  return { run: row.run };
}
export async function runLaunches(
  d,
  shop,
  agreement,
  env,
  g,
  transport = fetch,
) {
  // A restarted worker cannot safely infer whether the remote mutation ran.
  // The normal pending-plan reconciliation handles that case without replay.
  d.run(
    "update launches set state='review',reason=coalesce(reason,'interrupted') where shop=? and state='checking'",
    shop,
  );
  if (env.LAUNCH_SCHEDULER !== "1" || !agreement) {
    d.run(
      "update launches set state='skipped',reason='disabled' where shop=? and state='queued'",
      shop,
    );
    return;
  }
  const now = Date.now();
  d.run(
    "update launches set state='skipped',reason='missed_window' where shop=? and state='queued' and starts<=?",
    shop,
    now - 2 * minute,
  );
  const r = d.one(
    "select l.*,h.fingerprint from launches l join draft_history h using(shop,id,revision) where l.shop=? and l.state='queued' and l.starts<=? order by l.starts limit 1",
    shop,
    now,
  );
  if (
    !r ||
    !d.run(
      "update launches set state='checking' where shop=? and run=? and state='queued'",
      shop,
      r.run,
    ).changes
  )
    return;
  const end = (state, reason = null) =>
    d.run(
      "update launches set state=?,reason=? where shop=? and run=? and state='checking'",
      state,
      reason,
      shop,
      r.run,
    );
  const fresh = () => {
    if (Date.now() >= r.starts + 2 * minute) deny("missed_window");
    if (
      env.LAUNCH_SCHEDULER !== "1" ||
      r.authorization !==
        binding(env.DATA_KEY, shop, generationOf(d, shop), agreement, r) ||
      !d.one(
        "select 1 from launches where shop=? and run=? and state='checking' and authorization=?",
        shop,
        r.run,
        r.authorization,
      )
    )
      deny("approval_changed");
  };
  let writing = false;
  try {
    fresh();
    const billing = await entitlement(env, shop, g);
    if (!billing.allowed || billing.ending) deny("launch_blocked");
    const info = await g(launchTimezone, {});
    if (info.shop.ianaTimezone !== r.zone) deny("approval_changed");
    await sync(d, shop, g);
    const item = candidate(d, shop, r.id);
    if (!item || item.revision !== r.revision || item.date !== r.eta)
      deny("draft_conflict");
    const body = {
      action: "publish",
      id: r.id,
      revision: r.revision,
      date: r.eta,
      capacity: true,
      channels: true,
    };
    fresh();
    let channelGate;
    if (selfServe(env)) {
      // The merchant's check is made again now, with what Shopify says at
      // launch time. The earlier confirmation only covers exactly the
      // warnings it was given for, so a new one holds the launch.
      let state;
      try {
        state = await recheck(d, shop, g, item.id, Date.now());
      } catch {
        deny("channels_unavailable");
      }
      if (!state.ok)
        deny(
          state.reason === "attention"
            ? "channels_attention"
            : "channels_unavailable",
        );
      // Read again inside the guard's transaction, in place of the operator
      // review: a check that changed while the storefront was inspected
      // holds the launch too.
      channelGate = () => {
        if (!clearanceState(d, shop, item.id).ok) deny("channels_attention");
      };
    }
    const guarded = await guardOffer(
      d,
      shop,
      item,
      body,
      env,
      transport,
      async () => {
        await sync(d, shop, g);
        await requireStandaloneProduct(g, item.product_gid);
        fresh();
      },
      r.run,
      channelGate,
    );
    if (!guarded) deny("draft_conflict");
    const before = family(d, shop, item);
    // Bind this run to its one guarded publish. An interruption before this
    // point cannot be resolved by a later manual publication.
    if (!end("checking", "check_shopify").changes) deny("approval_changed");
    writing = true;
    await publish(d, shop, g, item, r.eta, true);
    d.run(
      `UPDATE offer_changes SET plan=(SELECT plan FROM items WHERE shop=? AND id=?)
       WHERE shop=? AND id=? AND revision=? AND operation='publish' AND phase='pending'`,
      shop,
      r.id,
      shop,
      r.id,
      r.revision,
    );
    await sync(d, shop, g);
    d.atomic(() => {
      finishOffer(d, shop, r.id, body, before);
      if (!end("published").changes) deny("repair_required");
    });
  } catch (error) {
    const reason =
      error instanceof CampaignError ? error.message : "unavailable";
    if (!writing && holds.has(reason)) {
      // Nothing was written to Shopify. The merchant is told by email and
      // in the dashboard.
      d.run(
        "update launches set state='held',reason=?,notice='pending' where shop=? and run=? and state='checking'",
        reason,
        shop,
        r.run,
      );
      return;
    }
    end(writing ? "review" : "skipped", writing ? "check_shopify" : reason);
  }
}
