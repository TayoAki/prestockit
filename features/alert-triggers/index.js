// Alert triggers (parity rows 70, 74, 80, 81, 82). Everything here is inert
// unless FEATURE_ALERT_TRIGGERS is "1", except migrate, erase and expire.
//
// The built-in sender renews active holds and may append an invitation to
// request reminders. Follow-ups require a separate buyer opt-in. Reminders,
// any-option and first-publication alerts use ctx.mail.send, which records
// intent before each provider request.
import { randomBytes, randomUUID } from "node:crypto";
import { urlencoded } from "express";
import { signLink } from "../../feature-kit.js";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import {
  alertHolds,
  confirmAvailability,
  recipientDigest,
} from "../../alerts.js";
import { privateAlertLink } from "../../alert-link.js";
import { catalogLevels } from "../../inventory.js";
import { retryWindow } from "../../mail.js";
import { planGate } from "../plans/meter.js";
import { confirmationNeeded, signupPolicy } from "../signup/core.js";
import { signupGate, storefrontCountry } from "../markets/gate.js";
import {
  checkText,
  confirmation,
  confirmPage,
  reminderPage,
  appendReminder,
  mailLocale,
  message,
  page,
  pickLocale,
} from "./text.js";

const day = 86400000;
// A hold lapses unless a worker pass renews it, so switching the feature off
// returns the built-in path to its normal behaviour within ten minutes.
export const lease = 600000;
// A location reading only clears a hold while it is this fresh.
const fresh = 120000;
const lifetime = { any: 90 * day, launch: 180 * day };
// Double opt-in for the two waitlists: how long the link works, and how long
// an unconfirmed request is kept (the same periods as features/signup).
export const confirmLifetime = 2 * day;
const unconfirmedRetention = 3 * day;
const productGid = (id) => "gid://shopify/Product/" + id;
const variantGid = (id) => "gid://shopify/ProductVariant/" + id;
export const productState = `query AlertTriggersProducts($ids:[ID!]!){nodes(ids:$ids){... on Product{id title handle status onlineStoreUrl publishedAt}}}`;
export const locationNames = `query AlertTriggersLocations{locations(first:50){nodes{id name}}}`;

const numeric = z.string().regex(/^[1-9]\d{0,23}$/);
const mailReady = (env) =>
  Boolean(env.RESEND_API_KEY && env.MAIL_FROM && !env.localInbox);

// Per-variant values override the shop's. NULL inherits.
const joins = `left join alert_triggers_shop ts on ts.shop=i.shop
  left join alert_triggers_variants tv on tv.shop=i.shop and tv.id=i.id`;
const fmax = "coalesce(tv.followup_max,ts.followup_max,0)";
const fhours = "coalesce(tv.followup_hours,ts.followup_hours,24)";
const locs = "coalesce(tv.locations,ts.locations)";
const gsize = "coalesce(tv.group_size,ts.group_size,0)";
const gmin = "coalesce(tv.group_minutes,ts.group_minutes,15)";
const restricted = `(${locs} is not null and ${locs}<>'*')`;
const pendingAlert = `exists(select 1 from alerts a where a.shop=i.shop and a.id=i.id and a.sent is null and a.attempt<7)`;

function allowedSet(value) {
  if (!value || value === "*") return null;
  return new Set(JSON.parse(value));
}

function migrate(db) {
  db.exec(`
    ${alertHolds};
    CREATE TABLE IF NOT EXISTS alert_triggers_shop(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      followup_max INTEGER NOT NULL DEFAULT 0 CHECK(followup_max BETWEEN 0 AND 3),
      followup_hours INTEGER NOT NULL DEFAULT 24 CHECK(followup_hours BETWEEN 1 AND 168),
      locations TEXT,
      group_size INTEGER NOT NULL DEFAULT 0 CHECK(group_size BETWEEN 0 AND 1000),
      group_minutes INTEGER NOT NULL DEFAULT 15 CHECK(group_minutes BETWEEN 1 AND 1440),
      any_option INTEGER NOT NULL DEFAULT 0 CHECK(any_option IN(0,1)),
      updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS alert_triggers_variants(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,
      followup_max INTEGER CHECK(followup_max BETWEEN 0 AND 3),
      followup_hours INTEGER CHECK(followup_hours BETWEEN 1 AND 168),
      locations TEXT,
      group_size INTEGER CHECK(group_size BETWEEN 0 AND 1000),
      group_minutes INTEGER CHECK(group_minutes BETWEEN 1 AND 1440),
      PRIMARY KEY(shop,id));
    CREATE TABLE IF NOT EXISTS alert_triggers_source(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,checked INTEGER NOT NULL,online INTEGER,counted INTEGER,
      state TEXT NOT NULL CHECK(state IN('ok','short','unknown')),
      basis TEXT,levels TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(shop,id));
    CREATE TABLE IF NOT EXISTS alert_triggers_groups(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,last_release INTEGER NOT NULL,
      PRIMARY KEY(shop,id));
    CREATE TABLE IF NOT EXISTS alert_triggers_released(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL,id TEXT NOT NULL,released INTEGER NOT NULL,
      PRIMARY KEY(shop,code));
    CREATE TABLE IF NOT EXISTS alert_triggers_followups(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,email TEXT NOT NULL,
      created INTEGER NOT NULL,count INTEGER NOT NULL DEFAULT 0,last INTEGER,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN('waiting','purchased')),
      message TEXT,started INTEGER,retry INTEGER NOT NULL DEFAULT 0,
      UNIQUE(shop,code));
    CREATE INDEX IF NOT EXISTS alert_triggers_followup_person
      ON alert_triggers_followups(shop,recipient);
    CREATE TABLE IF NOT EXISTS alert_triggers_products(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      product TEXT NOT NULL,title TEXT NOT NULL,
      launch INTEGER NOT NULL DEFAULT 1 CHECK(launch IN(0,1)),
      created INTEGER NOT NULL,checked INTEGER NOT NULL DEFAULT 0,
      published INTEGER,url TEXT,
      PRIMARY KEY(shop,product));
    CREATE TABLE IF NOT EXISTS alert_triggers_waitlist(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN('any','launch')),product TEXT NOT NULL,
      recipient TEXT NOT NULL,email TEXT NOT NULL,code TEXT NOT NULL UNIQUE,
      locale TEXT NOT NULL DEFAULT 'en',created INTEGER NOT NULL,
      seen TEXT NOT NULL DEFAULT '[]',sent INTEGER,variant TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,message TEXT,started INTEGER,
      retry INTEGER NOT NULL DEFAULT 0,
      UNIQUE(shop,kind,product,recipient));
    CREATE INDEX IF NOT EXISTS alert_triggers_waitlist_person
      ON alert_triggers_waitlist(shop,recipient);
    -- A withdrawal, erasure or replacement must remove the stored opt-in
    -- and sealed retry now, even if the feature worker is disabled.
    CREATE TRIGGER IF NOT EXISTS alert_triggers_withdraw AFTER DELETE ON alerts BEGIN
      DELETE FROM alert_triggers_followups WHERE shop=OLD.shop AND code=OLD.code;
      DELETE FROM alert_triggers_released WHERE shop=OLD.shop AND code=OLD.code;
      DELETE FROM alert_holds WHERE shop=OLD.shop AND id=OLD.id AND code=OLD.code;
    END;
    CREATE TRIGGER IF NOT EXISTS alert_triggers_replace AFTER UPDATE OF code,id,recipient ON alerts
      WHEN OLD.code IS NOT NEW.code OR OLD.id IS NOT NEW.id OR OLD.recipient IS NOT NEW.recipient BEGIN
      DELETE FROM alert_triggers_followups WHERE shop=OLD.shop AND code=OLD.code;
      DELETE FROM alert_triggers_released WHERE shop=OLD.shop AND code=OLD.code;
      DELETE FROM alert_holds WHERE shop=OLD.shop AND id=OLD.id AND code=OLD.code;
    END;
  `);
  // Existing single-alert subscriptions never authorize reminders.
  const followupColumns = db
    .prepare("PRAGMA table_info(alert_triggers_followups)")
    .all();
  for (const name of ["opted_max", "opted_hours", "opted_at"]) {
    if (!followupColumns.some((column) => column.name === name))
      db.exec(
        "ALTER TABLE alert_triggers_followups ADD COLUMN " + name + " INTEGER",
      );
  }
  db.exec(
    "UPDATE alert_triggers_followups SET email='',message=null WHERE opted_at IS NULL AND (email<>'' OR message IS NOT NULL)",
  );
  // Double opt-in. pending=1 until the buyer opens the signed link: such a
  // row is never alerted. confirm_message is the sealed confirmation mail
  // (a retry must repeat it exactly) and confirm_state its last outcome.
  const columns = db
    .prepare("PRAGMA table_info(alert_triggers_waitlist)")
    .all()
    .map(({ name }) => name);
  for (const [name, type] of [
    ["pending", "INTEGER NOT NULL DEFAULT 0"],
    ["confirm_message", "TEXT"],
    ["confirm_state", "TEXT"],
  ])
    if (!columns.includes(name))
      db.exec(`ALTER TABLE alert_triggers_waitlist ADD COLUMN ${name} ${type}`);
}

// Whether a waitlist signup must be confirmed by email first. The rule is
// the shop's own, from features/signup, so the waitlists cannot be a way
// around it. Off while FEATURE_SIGNUP is off. A policy that cannot be read
// counts as "confirm".
export function confirmRequired(d, env, shop, country) {
  if (env.FEATURE_SIGNUP !== "1") return false;
  try {
    return confirmationNeeded(signupPolicy(d, env, shop), country);
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Row 74: which inventory locations count, and the source shown per variant.

// Read one variant's quantity at each location. allowed is a Set of location
// IDs, or null when every location counts. Any answer that cannot be read in
// full is "unknown", which never clears a hold.
export async function measure(ctx, g, id, basis, minimum = 1) {
  const { d, shop } = ctx;
  const allowed = allowedSet(basis);
  const gid = variantGid(id);
  const levels = [];
  const seen = new Set();
  let online = null,
    counted = 0,
    state = "unknown",
    after = null;
  try {
    for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
      const variant = (await g(catalogLevels, { id: gid, after }))
        ?.productVariant;
      const stock = variant?.inventoryItem;
      const nodes = stock?.inventoryLevels?.nodes;
      if (
        variant?.id !== gid ||
        stock?.tracked !== true ||
        !Number.isSafeInteger(variant.sellableOnlineQuantity) ||
        !Array.isArray(nodes)
      )
        throw Error("Unusable inventory answer");
      online = variant.sellableOnlineQuantity;
      for (const node of nodes) {
        const location = /^gid:\/\/shopify\/Location\/([1-9]\d{0,23})$/.exec(
          node?.location?.id ?? "",
        )?.[1];
        const available = node?.quantities?.find?.(
          (q) => q?.name === "available",
        )?.quantity;
        if (!location || seen.has(location) || !Number.isSafeInteger(available))
          throw Error("Unusable inventory level");
        seen.add(location);
        const counts = !allowed || allowed.has(location);
        if (counts) counted += Math.max(0, available);
        levels.push({ location, available, counts });
      }
      const next = stock.inventoryLevels.pageInfo;
      if (!next?.hasNextPage) {
        // Shopify's online total already nets out reservations, so the
        // counted quantity can never promise more than it does.
        state = Math.min(counted, online) >= minimum ? "ok" : "short";
        break;
      }
      after = next.endCursor;
      if (!after) throw Error("Missing inventory cursor");
    }
  } catch {
    state = "unknown";
  }
  const checked = Date.now();
  d.run(
    `insert into alert_triggers_source(shop,id,checked,online,counted,state,basis,levels)
     select shop,?,?,?,?,?,?,? from stores where shop=?
     on conflict(shop,id) do update set checked=excluded.checked,online=excluded.online,
       counted=excluded.counted,state=excluded.state,basis=excluded.basis,levels=excluded.levels`,
    id,
    checked,
    online,
    state === "unknown" ? null : counted,
    state,
    basis ?? null,
    JSON.stringify(state === "unknown" ? [] : levels),
    shop,
  );
  return { state, online, counted, levels, checked };
}

const restrictedPending = `select i.id,i.stock,i.url,coalesce(p.minimum,1) minimum,${locs} basis,
    src.state,src.checked,src.basis measured
  from items i ${joins}
  left join alert_preferences p on p.shop=i.shop and p.id=i.id
  left join alert_triggers_source src on src.shop=i.shop and src.id=i.id
  where i.shop=? and ${restricted} and ${pendingAlert}`;

// Database only. A restricted variant with waiting requests is held unless a
// fresh reading under the current restriction found enough stock.
export function applyLocationHolds(ctx, now = Date.now()) {
  const { d, shop } = ctx;
  const held = [];
  for (const row of d.all(restrictedPending, shop)) {
    const cleared =
      row.url &&
      row.stock >= row.minimum &&
      row.state === "ok" &&
      row.measured === row.basis &&
      row.checked >= now - fresh;
    if (cleared) continue;
    held.push(row.id);
    d.run(
      `insert into alert_holds(shop,id,code,until_ms) values(?,?,'',?)
       on conflict(shop,id,code) do update set until_ms=excluded.until_ms`,
      shop,
      row.id,
      now + lease,
    );
  }
  d.run(
    "delete from alert_holds where shop=? and code='' and id not in (select value from json_each(?))",
    shop,
    JSON.stringify(held),
  );
}

async function locationStep(ctx) {
  const { d, shop, g } = ctx;
  // Renew before any request, so a slow or failing Shopify cannot let a
  // lease lapse while the restriction is still configured.
  applyLocationHolds(ctx);
  const due = d
    .all(restrictedPending, shop)
    .filter((row) => row.url && row.stock >= row.minimum)
    .sort((a, b) => (a.checked ?? 0) - (b.checked ?? 0))
    .slice(0, 15);
  for (const row of due) await measure(ctx, g, row.id, row.basis, row.minimum);
  if (due.length) applyLocationHolds(ctx);
}

// ---------------------------------------------------------------------------
// Row 81: release the built-in restock emails in timed groups.

// Database only. Every waiting request of a grouped variant is held by its
// own code. A group of N codes is released every M minutes while the variant
// can be sold. A released request stays released through its retries.
export function applyGroups(ctx, now = Date.now()) {
  const { d, shop } = ctx;
  const grouped = d.all(
    `select i.id,i.stock,i.url,coalesce(p.minimum,1) minimum,${gsize} size,${gmin} minutes,
      (select last_release from alert_triggers_groups r where r.shop=i.shop and r.id=i.id) last
     from items i ${joins}
     left join alert_preferences p on p.shop=i.shop and p.id=i.id
     where i.shop=? and ${gsize}>0 and ${pendingAlert}`,
    shop,
  );
  d.atomic(() => {
    d.run(
      `delete from alert_triggers_released where shop=? and code not in
        (select code from alerts where shop=? and sent is null and attempt<7)`,
      shop,
      shop,
    );
    d.run(
      `delete from alert_holds where shop=? and code<>'' and (
         id not in (select value from json_each(?))
         or code not in (select code from alerts where shop=? and sent is null and attempt<7))`,
      shop,
      JSON.stringify(grouped.map((row) => row.id)),
      shop,
    );
    for (const row of grouped) {
      const waiting = `from alerts a where a.shop=? and a.id=? and a.sent is null and a.attempt<7
        and not exists(select 1 from alert_triggers_released r where r.shop=a.shop and r.code=a.code)`;
      const sellable =
        row.url &&
        row.stock >= row.minimum &&
        !d.one(
          "select 1 from alert_holds where shop=? and id=? and code='' and until_ms>?",
          shop,
          row.id,
          now,
        );
      if (sellable && (row.last ?? 0) + row.minutes * 60000 <= now) {
        const next = d.all(
          `select a.code ${waiting} order by a.created,a.code limit ?`,
          shop,
          row.id,
          row.size,
        );
        for (const { code } of next) {
          d.run(
            "insert or ignore into alert_triggers_released(shop,code,id,released) values(?,?,?,?)",
            shop,
            code,
            row.id,
            now,
          );
          d.run(
            "delete from alert_holds where shop=? and id=? and code=?",
            shop,
            row.id,
            code,
          );
        }
        if (next.length)
          d.run(
            `insert into alert_triggers_groups(shop,id,last_release) values(?,?,?)
             on conflict(shop,id) do update set last_release=excluded.last_release`,
            shop,
            row.id,
            now,
          );
      }
      d.run(
        `insert into alert_holds(shop,id,code,until_ms) select a.shop,a.id,a.code,? ${waiting}
         on conflict(shop,id,code) do update set until_ms=excluded.until_ms`,
        now + lease,
        shop,
        row.id,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Shared send helpers.

function suppressed(d, shop, recipient) {
  // Same rule as the built-in path: never write again to an address that
  // hard-bounced or complained in the last 30 days.
  return Boolean(
    d.one(
      `select 1 from alerts a join mail_jobs j on j.shop=a.shop and j.alert_code=a.code
       where a.shop=? and a.recipient=? and a.sent>? and j.state in ('bounced','complained','suppressed') limit 1`,
      shop,
      recipient,
      Date.now() - 30 * day,
    ),
  );
}

// One fresh read per variant and pass, with the same test the built-in path
// applies before it claims a delivery.
async function confirmed(ctx, cache, id, minimum) {
  if (!cache.has(id)) {
    const gid = variantGid(id);
    const node = (await ctx.g(confirmAvailability, { ids: [gid] }))?.nodes?.[0];
    cache.set(
      id,
      node?.id === gid &&
        node.inventoryItem?.tracked === true &&
        Number.isSafeInteger(node.sellableOnlineQuantity) &&
        node.product?.status === "ACTIVE" &&
        node.product.requiresSellingPlan === false &&
        (!node.product.publishedAt ||
          Date.parse(node.product.publishedAt) <= Date.now()) &&
        Boolean(node.product.onlineStoreUrl || node.product.publishedAt)
        ? node.sellableOnlineQuantity
        : 0,
    );
  }
  return cache.get(id) >= minimum;
}

async function sourceAllows(ctx, sources, id, basis, minimum) {
  if (!allowedSet(basis)) return true;
  if (!sources.has(id))
    sources.set(id, (await measure(ctx, ctx.g, id, basis, minimum)).state);
  return sources.get(id) === "ok";
}

function storefrontLink(url, variant) {
  if (!URL.canParse(url)) return null;
  const link = new URL(url);
  if (link.protocol !== "https:" || link.username || link.password) return null;
  if (variant) link.searchParams.set("variant", variant);
  return link.href;
}

// ---------------------------------------------------------------------------
// Row 70: follow-up reminders.

// The initial message is still a single alert. Only a deliberate POST with
// the same address subscribes the buyer. No address is stored in the URL or
// kept by this feature until the buyer asks for additional mail.
export function offerReminders({ d, shop, env }, row, mail) {
  const settings = d.one(
    `select ${fmax} maximum,${fhours} hours,
     (select locale from mail_languages m where m.shop=i.shop and m.code=?) locale
     from items i ${joins} where i.shop=? and i.id=?`,
    row.code,
    shop,
    row.id,
  );
  if (!settings?.maximum) return;
  d.run(
    `insert or ignore into alert_triggers_followups(shop,code,id,recipient,email,created)
    values(?,?,?,?,'',?)`,
    shop,
    row.code,
    row.id,
    row.recipient,
    Date.now(),
  );
  const key = [row.code, settings.maximum, settings.hours].join(".");
  const signature = signLink(env, "alert-triggers", ["remind", shop, key]);
  appendReminder(
    mail,
    pickLocale(settings.locale),
    env.APP_URL + "/f/alert-triggers/remind/" + key + "." + signature,
  );
}

function reminderRequest(ctx, token) {
  const match = /^([\w-]{3,96})\.([1-3])\.([1-9]\d{0,2})\.([\w-]{43})$/.exec(
    token,
  );
  if (!match) return;
  const [, code, maximum, hours, signature] = match;
  const row = ctx.d.one(
    `select f.shop,f.seq,f.recipient,${fmax} maximum,${fhours} hours
     from alert_triggers_followups f
     join alerts a on a.shop=f.shop and a.code=f.code and a.recipient=f.recipient
     join items i on i.shop=f.shop and i.id=f.id ${joins}
     where f.code=? and f.state='waiting' and f.opted_at is null and a.sent>?
     and i.url is not null and i.stock>0`,
    code,
    Date.now() - confirmLifetime,
  );
  if (
    !row ||
    row.maximum !== Number(maximum) ||
    row.hours !== Number(hours) ||
    !ctx.permitted(row.shop) ||
    (ctx.accepted && !ctx.accepted(row.shop)) ||
    !ctx.token.verify(
      ["remind", row.shop, [code, maximum, hours].join(".")],
      signature,
    ) ||
    suppressed(ctx.d, row.shop, row.recipient)
  )
    return;
  return row;
}

// Database only. Drop every reminder that may no longer be sent: the request
// was withdrawn, erased, renewed or expired; the first email failed or
// bounced; the limit is reached or the merchant switched reminders off; or
// the variant sold out after the alert went out.
export function pruneFollowups(ctx) {
  const { d, shop } = ctx;
  d.run(
    `delete from alert_triggers_followups where shop=? and seq in (
      select f.seq from alert_triggers_followups f
      left join alerts a on a.shop=f.shop and a.code=f.code
      left join items i on i.shop=f.shop and i.id=f.id ${joins}
      where f.shop=? and (a.code is null or (a.sent is null and a.attempt>=7)
        or f.count>=${fmax} or f.count>=f.opted_max
        or (a.sent is not null and (i.url is null or i.stock<1))
        or exists(select 1 from mail_jobs j where j.shop=a.shop and j.alert_code=a.code
          and j.state in ('bounced','complained','suppressed','failed'))))`,
    shop,
    shop,
  );
}

async function followupStep(ctx, cache, sources) {
  const { d, v, shop, env } = ctx;
  // The built-in path erases the address the moment its email is accepted.
  // Reserve only the digest so an intervening purchase can disable the offer.
  d.run(
    `insert or ignore into alert_triggers_followups(shop,code,id,recipient,email,created)
     select a.shop,a.code,a.id,a.recipient,'',? from alerts a
     join items i on i.shop=a.shop and i.id=a.id ${joins}
     where a.shop=? and a.sent is null and a.attempt<7 and a.email is not null and a.email<>''
       and ${fmax}>0`,
    Date.now(),
    shop,
  );
  pruneFollowups(ctx);
  if (!mailReady(env)) return;
  const now = Date.now();
  const due = d.all(
    `select f.seq,f.code,f.id,f.recipient,f.email,f.count,f.message,f.started,
       i.title,i.url,i.stock,i.planonly,coalesce(p.minimum,1) minimum,coalesce(p.enabled,1) and coalesce(ap.email_enabled,1) enabled,
       ${locs} basis,
       (select locale from mail_languages m where m.shop=f.shop and m.code=f.code) locale,
       exists(select 1 from pending_plans pp where pp.shop=f.shop and pp.id=f.id) pending
     from alert_triggers_followups f
     join alerts a on a.shop=f.shop and a.code=f.code
     join items i on i.shop=f.shop and i.id=f.id ${joins}
     left join alert_preferences p on p.shop=i.shop and p.id=i.id
     left join alert_pacing ap on ap.shop=i.shop and ap.id=i.id
     where f.shop=? and f.state='waiting' and f.opted_at is not null and a.sent is not null and f.retry<=?
       and (f.message is not null or coalesce(f.last,f.opted_at)+max(f.opted_hours,${fhours})*3600000<=?)
     order by f.message is null,coalesce(f.last,a.sent),f.seq limit 10`,
    shop,
    now,
    now,
  );
  const drop = (seq) =>
    d.run(
      "delete from alert_triggers_followups where shop=? and seq=?",
      shop,
      seq,
    );
  const defer = (seq, ms) =>
    d.run(
      "update alert_triggers_followups set retry=? where shop=? and seq=?",
      Date.now() + ms,
      shop,
      seq,
    );
  // The removal page does not take the shop lock. Read the request again
  // after every await, immediately before the provider call.
  const stillWanted = (row) =>
    d.one(
      `select 1 from alert_triggers_followups f join alerts a on a.shop=f.shop and a.code=f.code
       where f.shop=? and f.seq=? and f.state='waiting' and a.sent is not null`,
      shop,
      row.seq,
    );
  for (const row of due) {
    let mail;
    if (suppressed(d, shop, row.recipient)) {
      drop(row.seq);
      continue;
    }
    const link = row.url && storefrontLink(row.url, row.id);
    if (
      !link ||
      row.planonly ||
      !row.enabled ||
      row.pending ||
      row.stock < row.minimum ||
      !(await sourceAllows(ctx, sources, row.id, row.basis, row.minimum)) ||
      !(await confirmed(ctx, cache, row.id, row.minimum))
    ) {
      defer(row.seq, 600000);
      continue;
    }
    if (!stillWanted(row)) continue;
    if (row.message) {
      // The provider forgets an idempotency key after about a day.
      if (Date.now() - row.started >= retryWindow) {
        drop(row.seq);
        continue;
      }
      mail = v.open(shop, row.message);
    } else {
      v.audit(shop, "followup_delivery");
      mail = {
        key: "fu." + row.seq + "." + (row.count + 1),
        to: v.open(shop, row.email),
        ...message("followup", mailLocale(env, d, shop, row.locale), {
          title: row.title,
          link,
          remove: privateAlertLink(env, shop, row.code),
        }),
      };
      // A retry must carry the identical payload, so keep it sealed.
      d.run(
        "update alert_triggers_followups set message=?,started=? where shop=? and seq=?",
        v.seal(shop, mail),
        Date.now(),
        shop,
        row.seq,
      );
    }
    if (!stillWanted(row)) continue;
    const outcome = await ctx.mail.send(shop, mail);
    if (outcome === "accepted")
      d.run(
        `update alert_triggers_followups set count=count+1,last=?,message=null,started=null,retry=0
         where shop=? and seq=?`,
        Date.now(),
        shop,
        row.seq,
      );
    else if (["retry", "uncertain", "unavailable"].includes(outcome))
      defer(row.seq, 300000);
    else drop(row.seq);
  }
  // Purge the address as soon as the last reminder is out.
  pruneFollowups(ctx);
}

// ---------------------------------------------------------------------------
// Rows 80 and 82: first-publication and any-option waitlists.

function publishedLink(node, product, shop, now) {
  if (
    node?.id !== productGid(product) ||
    node.status !== "ACTIVE" ||
    (node.publishedAt && !(Date.parse(node.publishedAt) <= now))
  )
    return null;
  if (node.onlineStoreUrl) return storefrontLink(node.onlineStoreUrl);
  if (node.publishedAt && node.handle && typeof node.handle === "string")
    return storefrontLink(
      "https://" + shop + "/products/" + encodeURIComponent(node.handle),
    );
  return null;
}

async function launchStep(ctx, published) {
  const { d, shop, g } = ctx;
  const now = Date.now();
  const rows = d.all(
    `select product from alert_triggers_products
     where shop=? and launch=1 and published is null and checked<=? order by checked limit 50`,
    shop,
    now - 120000,
  );
  if (!rows.length) return;
  const { nodes } = await g(productState, {
    ids: rows.map((row) => productGid(row.product)),
  });
  for (const [index, { product }] of rows.entries()) {
    const node = nodes?.[index];
    const url = publishedLink(node, product, shop, now);
    if (url) published.set(product, url);
    // Recorded once. A later unpublish and republish never alerts again.
    d.run(
      `update alert_triggers_products set checked=?,published=?,url=?,title=coalesce(?,title)
       where shop=? and product=? and published is null`,
      now,
      url ? now : null,
      url || null,
      url && typeof node.title === "string" ? node.title.slice(0, 255) : null,
      shop,
      product,
    );
  }
}

const anyReturned = `exists(select 1 from items i where i.shop=w.shop
  and i.product_gid='gid://shopify/Product/'||w.product and i.url is not null
  and i.planonly=0 and i.stock>=1
  and not exists(select 1 from json_each(w.seen) s where s.value=i.id))`;

async function waitlistStep(ctx, cache, sources, published) {
  const { d, v, shop, env } = ctx;
  if (!mailReady(env)) return;
  const now = Date.now();
  const settings = d.one(
    "select group_size,group_minutes,any_option from alert_triggers_shop where shop=?",
    shop,
  );
  // A product whose group quota is used must not occupy the window: rank the
  // unprepared rows per (kind, product) and keep only as many as the group
  // still has room for, so one long list never starves the other products.
  const rows = d.all(
    `with due as (
       select w.*,p.title launch_title,p.url launch_url,
         row_number() over (partition by w.kind,w.product,w.message is null
           order by w.created,w.seq) place
       from alert_triggers_waitlist w
       left join alert_triggers_products p on p.shop=w.shop and p.product=w.product
       where w.shop=? and w.sent is null and w.pending=0 and w.attempts<7 and w.retry<=? and w.created>? and (
         (w.kind='launch' and p.launch=1 and p.published is not null)
         or (w.kind='any' and w.created>? and ?=1 and ${anyReturned})))
     select * from due where message is not null or ?=0 or place<=?-(
       select count(*) from alert_triggers_waitlist x
       where x.shop=due.shop and x.kind=due.kind and x.product=due.product
         and (x.sent>? or (x.sent is null and x.message is not null)))
     order by message is null,created,seq limit 20`,
    shop,
    now,
    now - lifetime.launch,
    now - lifetime.any,
    settings?.any_option ?? 0,
    settings?.group_size ?? 0,
    settings?.group_size ?? 0,
    now - (settings?.group_minutes ?? 0) * 60000,
  );
  // A paced list or retry may span multiple passes. Confirm publication
  // again in a single batch so a product taken offline does not trigger mail.
  const recheck = [
    ...new Set(
      rows
        .filter((r) => r.kind === "launch" && !published.has(r.product))
        .map((r) => r.product),
    ),
  ];
  if (recheck.length) {
    const { nodes } = await ctx.g(productState, {
      ids: recheck.map(productGid),
    });
    recheck.forEach((product, index) =>
      published.set(
        product,
        publishedLink(nodes?.[index], product, shop, Date.now()),
      ),
    );
  }
  const close = (seq, sent, variant) =>
    d.run(
      `update alert_triggers_waitlist set sent=?,variant=?,email='',message=null,
         attempts=case when ? is null then 7 else attempts end
       where shop=? and seq=?`,
      sent,
      variant ?? null,
      sent,
      shop,
      seq,
    );
  const defer = (seq) =>
    d.run(
      "update alert_triggers_waitlist set retry=? where shop=? and seq=?",
      Date.now() + 300000,
      shop,
      seq,
    );
  const stillWanted = (seq) =>
    d.one(
      "select 1 from alert_triggers_waitlist where shop=? and seq=? and sent is null and pending=0",
      shop,
      seq,
    );
  // The shop's group size also paces these messages, per product. The query
  // above already leaves paced rows out. This guards the pass itself.
  const room = new Map();
  const paced = (row) => {
    if (!settings?.group_size) return false;
    const key = row.kind + ":" + row.product;
    if (!room.has(key))
      room.set(
        key,
        settings.group_size -
          d.one(
            `select count(*) n from alert_triggers_waitlist
             where shop=? and kind=? and product=? and (sent>? or (sent is null and message is not null))`,
            shop,
            row.kind,
            row.product,
            Date.now() - settings.group_minutes * 60000,
          ).n,
      );
    if (room.get(key) <= 0) return true;
    room.set(key, room.get(key) - 1);
    return false;
  };
  for (const row of rows) {
    let mail,
      variant = row.variant;
    if (
      suppressed(d, shop, row.recipient) ||
      (row.message && Date.now() - row.started >= retryWindow)
    ) {
      close(row.seq, null);
      continue;
    }
    if (!row.message && paced(row)) continue;
    let title, link;
    if (row.kind === "launch") {
      title = row.launch_title;
      link = published.get(row.product);
      // Retries use the original sealed payload. Never retry a stale URL.
      if (row.message && link !== row.launch_url) link = null;
    } else {
      const options = d.all(
        `select i.id,i.title,i.url,coalesce(p.minimum,1) minimum,${locs} basis
           from items i ${joins}
           left join alert_preferences p on p.shop=i.shop and p.id=i.id
           left join alert_pacing ap on ap.shop=i.shop and ap.id=i.id
           where i.shop=? and i.product_gid=? and i.url is not null and i.planonly=0
             and coalesce(ap.email_enabled,1)=1 and (? is null or i.id=?)
             and i.stock>=coalesce(p.minimum,1) and coalesce(p.enabled,1)=1
             and not exists(select 1 from json_each(?) s where s.value=i.id)
             and not exists(select 1 from pending_plans pp where pp.shop=i.shop and pp.id=i.id)
           order by i.stock desc,i.id limit 3`,
        shop,
        productGid(row.product),
        variant,
        variant,
        row.seen,
      );
      for (const option of options) {
        if (
          (await sourceAllows(
            ctx,
            sources,
            option.id,
            option.basis,
            option.minimum,
          )) &&
          (await confirmed(ctx, cache, option.id, option.minimum))
        ) {
          title = option.title;
          link = storefrontLink(option.url, option.id);
          variant = option.id;
          break;
        }
      }
    }
    if (!link) {
      defer(row.seq);
      continue;
    }
    if (!stillWanted(row.seq)) continue;
    if (row.message) mail = v.open(shop, row.message);
    else {
      v.audit(shop, "waitlist_delivery");
      mail = {
        key: "wl." + row.seq,
        to: v.open(shop, row.email),
        ...message(row.kind, mailLocale(env, d, shop, row.locale), {
          title,
          link,
          remove:
            env.APP_URL +
            "/f/alert-triggers/forget/" +
            row.code +
            "." +
            ctx.token.sign([shop, row.code]),
        }),
      };
      d.run(
        "update alert_triggers_waitlist set message=?,started=?,variant=? where shop=? and seq=?",
        v.seal(shop, mail),
        Date.now(),
        variant ?? null,
        shop,
        row.seq,
      );
    }
    if (!stillWanted(row.seq)) continue;
    d.run(
      "update alert_triggers_waitlist set attempts=attempts+1 where shop=? and seq=?",
      shop,
      row.seq,
    );
    const outcome = await ctx.mail.send(shop, mail);
    if (outcome === "accepted") close(row.seq, Date.now(), variant);
    else if (["retry", "uncertain", "unavailable"].includes(outcome))
      defer(row.seq);
    else close(row.seq, null);
  }
}

// Double opt-in: mail the signed link for one unconfirmed request. The
// message is composed once and kept sealed, so a retry is identical. Nothing
// else is ever sent to an address that has not confirmed.
export async function sendConfirmation(ctx, shop, seq) {
  const { d, v, env } = ctx;
  // Only the launch registry stores Shopify's product title. items.title
  // names a variant, which may already be in stock when the buyer joins.
  const row = d.one(
    `select w.seq,w.kind,w.code,w.locale,w.email,w.confirm_message,p.title product_title
     from alert_triggers_waitlist w
     left join alert_triggers_products p on p.shop=w.shop and p.product=w.product
     where w.shop=? and w.seq=? and w.pending=1 and w.sent is null and w.created>?`,
    shop,
    seq,
    Date.now() - confirmLifetime,
  );
  if (!row || !row.email) return;
  v.audit(shop, "waitlist_confirmation");
  let mail;
  if (row.confirm_message) mail = v.open(shop, row.confirm_message);
  else {
    mail = {
      key: "wc." + row.seq,
      to: v.open(shop, row.email),
      ...confirmation(mailLocale(env, d, shop, row.locale), {
        kind: row.kind,
        title: row.product_title,
        link:
          env.APP_URL +
          "/f/alert-triggers/confirm/" +
          row.code +
          "." +
          ctx.token.sign(["confirm", shop, row.code]),
      }),
    };
    d.run(
      "update alert_triggers_waitlist set confirm_message=? where shop=? and seq=? and pending=1",
      v.seal(shop, mail),
      shop,
      row.seq,
    );
  }
  const outcome = await ctx.mail.send(shop, mail);
  d.run(
    "update alert_triggers_waitlist set confirm_state=? where shop=? and seq=? and pending=1",
    outcome,
    shop,
    row.seq,
  );
  return outcome;
}

async function confirmStep(ctx) {
  const { d, shop, env } = ctx;
  if (!mailReady(env)) return;
  for (const { seq } of d.all(
    `select seq from alert_triggers_waitlist where shop=? and pending=1 and sent is null
       and created>? and created<=?
       and (confirm_state is null or confirm_state in ('retry','uncertain','unavailable'))
     order by created,seq limit 10`,
    shop,
    // The provider forgets an idempotency key after about a day.
    Date.now() - retryWindow,
    Date.now() - 5000,
  ))
    await sendConfirmation(ctx, shop, seq);
}

async function tick(ctx) {
  const { d, shop } = ctx;
  if (
    !d.one(
      `select 1 where exists(select 1 from alert_triggers_shop where shop=?1)
        or exists(select 1 from alert_triggers_variants where shop=?1)
        or exists(select 1 from alert_triggers_products where shop=?1)
        or exists(select 1 from alert_triggers_waitlist where shop=?1)
        or exists(select 1 from alert_triggers_followups where shop=?1)`,
      shop,
    )
  )
    return;
  const cache = new Map(),
    published = new Map(),
    sources = new Map();
  let failure;
  // The holds come first and one failing step does not skip the others. The
  // first error is still reported, so the worker counts the pass as failed.
  for (const step of [
    () => locationStep(ctx),
    () => applyGroups(ctx),
    () => followupStep(ctx, cache, sources),
    () => launchStep(ctx, published),
    () => confirmStep(ctx),
    () => waitlistStep(ctx, cache, sources, published),
  ]) {
    try {
      await step();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

// ---------------------------------------------------------------------------
// Purchases. A subscriber who bought the variant gets no further reminder,
// and one who bought any option of the product leaves its any-option list.

const order = z.object({
  email: z.string().max(254).nullish(),
  contact_email: z.string().max(254).nullish(),
  customer: z.object({ email: z.string().max(254).nullish() }).nullish(),
  line_items: z
    .array(
      z.object({
        variant_id: z.union([z.number(), z.string()]).nullish(),
        product_id: z.union([z.number(), z.string()]).nullish(),
      }),
    )
    .max(1000),
});
function purchased(ctx, payload) {
  const parsed = order.safeParse(payload);
  if (!parsed.success) return;
  const { d, shop, env } = ctx;
  const emails = new Set(
    [
      parsed.data.email,
      parsed.data.contact_email,
      parsed.data.customer?.email,
    ].filter((value) => typeof value === "string" && value.includes("@")),
  );
  const ids = (key) =>
    JSON.stringify([
      ...new Set(
        parsed.data.line_items
          .map((item) => item[key])
          .filter((value) => value != null)
          .map(String),
      ),
    ]);
  for (const email of emails) {
    const recipient = recipientDigest(env.DATA_KEY, shop, email);
    d.run(
      `update alert_triggers_followups set state='purchased',email='',message=null
       where shop=? and recipient=? and id in (select value from json_each(?))`,
      shop,
      recipient,
      ids("variant_id"),
    );
    d.run(
      `delete from alert_triggers_waitlist
       where shop=? and recipient=? and product in (select value from json_each(?))`,
      shop,
      recipient,
      ids("product_id"),
    );
  }
}

// ---------------------------------------------------------------------------
// Storefront signup for the two waitlists.

const joinInput = z.strictObject({
  version: z.literal(1),
  kind: z.enum(["any", "launch"]),
  product: numeric,
  email: z.string().max(254),
  locale: z.string().max(35).optional(),
  // Unverified, from the storefront. It can only skip confirmation where the
  // shop's rule is "EU buyers only".
  country: z.string().max(8).optional(),
});
const receiptPattern =
  /^(w-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/;

export function join(ctx, shop, body, now = Date.now()) {
  const { d, v, env } = ctx;
  const { kind, product, locale, country, ...input } = joinInput.parse(body);
  const email = z.email().max(254).parse(input.email.trim());
  // New signups pause at the plan limit, as on the built-in route.
  if (ctx.withinPlan && !ctx.withinPlan(shop, "alerts"))
    return { status: 409, body: { error: "unavailable" } };
  // Decided before anything about the address is read, so the answer is the
  // same for every address.
  const confirm = confirmRequired(d, env, shop, country);
  const language = mailLocale(env, d, shop, locale);
  const told = confirm ? { confirm: true, check: checkText(language) } : {};
  let seen = [];
  if (kind === "launch") {
    if (
      !d.one(
        "select 1 from alert_triggers_products where shop=? and product=? and launch=1 and published is null",
        shop,
        product,
      )
    )
      return { status: 409, body: { error: "unavailable" } };
  } else {
    const options = d.all(
      `select i.id,i.stock,coalesce(p.enabled,1) enabled from items i
       left join alert_preferences p on p.shop=i.shop and p.id=i.id
       where i.shop=? and i.product_gid=? and i.url is not null`,
      shop,
      productGid(product),
    );
    if (
      !d.one(
        "select 1 from alert_triggers_shop where shop=? and any_option=1",
        shop,
      ) ||
      !options.some((option) => option.stock <= 0 && option.enabled)
    )
      return { status: 409, body: { error: "unavailable" } };
    // Options on sale today are not a "return". Only the others can trigger.
    seen = options.filter((option) => option.stock >= 1).map(({ id }) => id);
  }
  // At a plan limit (FEATURE_PLANS) no NEW alert signup is accepted, as on
  // the built-in route. A build without the plans tables allows everything.
  let allowed = true;
  try {
    allowed = planGate(d, env, shop, "alerts", now).allowed;
  } catch {
    allowed = true;
  }
  if (!allowed) return { status: 409, body: { error: "unavailable" } };
  // A shop-wide limit treats every address alike.
  if (
    d.one(
      "select 1 from alert_triggers_waitlist where shop=? and created>? limit 1 offset 499",
      shop,
      now - 3600000,
    )
  )
    return { status: 429, body: { error: "busy" } };
  // Never reveal an address-specific quota, bounce or earlier request: a
  // duplicate gets a receipt of the same shape that authorizes nothing.
  const neutral = () => ({
    status: 200,
    body: {
      accepted: true,
      receipt:
        "w-" + randomUUID() + "." + randomBytes(32).toString("base64url"),
      ...told,
    },
  });
  const recipient = recipientDigest(env.DATA_KEY, shop, email);
  if (
    suppressed(d, shop, recipient) ||
    d.one(
      "select count(*) n from alert_triggers_waitlist where shop=? and recipient=? and created>?",
      shop,
      recipient,
      now - day,
      // A confirmation is mail to an address nobody has verified: fewer.
    ).n >= (confirm ? 3 : 5)
  )
    return neutral();
  const code = "w-" + randomUUID();
  let created = false;
  d.atomic(() => {
    d.run(
      `delete from alert_triggers_waitlist where shop=? and kind=? and product=? and recipient=?
       and (sent is not null or attempts>=7 or created<=? or (pending=1 and created<=?))`,
      shop,
      kind,
      product,
      recipient,
      now - lifetime[kind],
      now - confirmLifetime,
    );
    created =
      d.run(
        `insert or ignore into alert_triggers_waitlist(shop,kind,product,recipient,email,code,locale,created,seen,pending)
         select shop,?,?,?,?,?,?,?,?,? from stores where shop=?`,
        kind,
        product,
        recipient,
        v.seal(shop, email),
        code,
        language,
        now,
        JSON.stringify(seen),
        confirm ? 1 : 0,
        shop,
      ).changes === 1;
  });
  if (!created) return neutral();
  return {
    status: 200,
    body: {
      accepted: true,
      receipt: code + "." + ctx.token.sign([shop, code]),
      ...told,
    },
    // For the caller that mails the link. Never part of the answer.
    ...(confirm
      ? {
          confirmation: d.one(
            "select seq from alert_triggers_waitlist where shop=? and code=?",
            shop,
            code,
          )?.seq,
        }
      : {}),
  };
}

// Double opt-in. The signed code is the only authority. Returns the row of a
// request that can still be confirmed.
function unconfirmed(ctx, token) {
  if (typeof token !== "string" || token.length > 90) return;
  const match = receiptPattern.exec(token);
  if (!match) return;
  const [, code, signature] = match;
  const row = ctx.d.one(
    "select shop,seq,kind,created from alert_triggers_waitlist where code=? and pending=1 and sent is null",
    code,
  );
  if (
    !row ||
    row.created <= Date.now() - confirmLifetime ||
    !ctx.permitted(row.shop) ||
    (ctx.accepted && !ctx.accepted(row.shop)) ||
    !ctx.token.verify(["confirm", row.shop, code], signature)
  )
    return;
  return row;
}

// The signed code is the only authority. An unknown, forged or used token
// behaves exactly like a valid one.
function forget(ctx, token, shop) {
  if (typeof token !== "string" || token.length > 90) return;
  const match = receiptPattern.exec(token);
  if (!match) return;
  const [, code, signature] = match;
  const row = ctx.d.one(
    "select shop from alert_triggers_waitlist where code=?",
    code,
  );
  if (
    !row ||
    (shop !== undefined && row.shop !== shop) ||
    !ctx.permitted(row.shop) ||
    !ctx.token.verify([row.shop, code], signature)
  )
    return;
  ctx.d.run(
    "delete from alert_triggers_waitlist where shop=? and code=?",
    row.shop,
    code,
  );
}

function proxy(router, ctx) {
  const limit = () =>
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (req) => String(req.query.shop),
    });
  router.post("/join", limit(), (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!mailReady(ctx.env)) return res.sendStatus(503);
    // Market signup rule (features/markets): the market path's country,
    // never the body's. Refused like any other unavailable waitlist.
    if (!signupGate(ctx.d, ctx.env, req.query.shop, storefrontCountry(req)).ok)
      return res.status(409).json({ error: "unavailable" });
    const result = join(ctx, req.query.shop, req.body);
    res.status(result.status).json(result.body);
    // Mail after answering, so timing says nothing about the address. A
    // failure is retried from tick with the same key.
    if (result.confirmation)
      sendConfirmation(ctx, req.query.shop, result.confirmation).catch(() => {
        console.error("Waitlist confirmation deferred");
      });
  });
  router.post("/leave", limit(), (req, res) => {
    res.set("Cache-Control", "no-store");
    const { receipt } = z
      .strictObject({ version: z.literal(1), receipt: z.string().max(90) })
      .parse(req.body);
    forget(ctx, receipt, req.query.shop);
    res.sendStatus(202);
  });
}

function routes(router, ctx) {
  const guard = (req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    });
    next();
  };
  const show = (req, res, done) =>
    res
      .type("html")
      .send(page(pickLocale(req.get("Accept-Language") ?? ""), done));
  router.get("/forget/:token", guard, (req, res) => show(req, res, false));
  router.post(
    "/forget/:token",
    guard,
    rateLimit({ windowMs: 60000, limit: 600, keyGenerator: () => "forget" }),
    (req, res) => {
      forget(ctx, req.params.token);
      show(req, res, true);
    },
  );
  // Double opt-in. A mail scanner may fetch the link, so GET changes
  // nothing: the buyer confirms with the button.
  const confirmLimit = rateLimit({
    windowMs: 60000,
    limit: 600,
    keyGenerator: () => "confirm",
  });
  const reminders = (req, res) => {
    const row = reminderRequest(ctx, req.params.token);
    let state = row ? "ask" : "expired";
    if (row && req.method === "POST") {
      const address =
        typeof req.body?.email === "string"
          ? req.body.email.trim().toLowerCase()
          : "";
      if (
        address.length > 254 ||
        !address ||
        recipientDigest(ctx.env.DATA_KEY, row.shop, address) !== row.recipient
      )
        state = "mismatch";
      else {
        ctx.d.run(
          `update alert_triggers_followups set opted_max=?,opted_hours=?,opted_at=?,email=?
          where shop=? and seq=? and opted_at is null and state='waiting'`,
          row.maximum,
          row.hours,
          Date.now(),
          ctx.v.seal(row.shop, address),
          row.shop,
          row.seq,
        );
        state = "done";
      }
    }
    return res
      .type("html")
      .send(
        reminderPage(pickLocale(req.get("Accept-Language") ?? ""), state, row),
      );
  };
  router.get("/remind/:token", guard, confirmLimit, reminders);
  router.post(
    "/remind/:token",
    guard,
    confirmLimit,
    urlencoded({ extended: false, limit: "2kb", parameterLimit: 1 }),
    reminders,
  );
  const answer = (req, res, state, kind) =>
    res
      .type("html")
      .send(
        confirmPage(pickLocale(req.get("Accept-Language") ?? ""), state, kind),
      );
  router.get("/confirm/:token", guard, confirmLimit, (req, res) => {
    const row = unconfirmed(ctx, req.params.token);
    answer(req, res, row ? "ask" : "expired", row?.kind);
  });
  router.post("/confirm/:token", guard, confirmLimit, (req, res) => {
    const row = unconfirmed(ctx, req.params.token);
    if (!row) return answer(req, res, "expired");
    // The address is now verified. Options on sale at this moment are not a
    // "return", exactly as for a signup that needed no confirmation.
    ctx.d.run(
      `update alert_triggers_waitlist set pending=0,confirm_message=null,confirm_state='confirmed'
       where shop=? and seq=? and pending=1`,
      row.shop,
      row.seq,
    );
    answer(req, res, "done", row.kind);
  });
}

// ---------------------------------------------------------------------------
// Admin.

const location = numeric;
const saveInput = z.strictObject({
  action: z.literal("alertTriggersSave"),
  followupMax: z.int().min(0).max(3),
  followupHours: z.int().min(1).max(168),
  locations: z
    .array(location)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length)
    .nullable(),
  groupSize: z.int().min(0).max(1000),
  groupMinutes: z.int().min(1).max(1440),
  anyOption: z.boolean(),
});
const variantInput = z.union([
  z.strictObject({
    action: z.literal("alertTriggersVariant"),
    id: numeric,
    reset: z.literal(true),
  }),
  z.strictObject({
    action: z.literal("alertTriggersVariant"),
    id: numeric,
    followupMax: z.int().min(0).max(3).nullable(),
    followupHours: z.int().min(1).max(168).nullable(),
    locations: z.union([
      z.null(),
      z.literal("all"),
      z
        .array(location)
        .min(1)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length),
    ]),
    groupSize: z.int().min(0).max(1000).nullable(),
    groupMinutes: z.int().min(1).max(1440).nullable(),
  }),
]);
const sourceInput = z.strictObject({
  action: z.literal("alertTriggersSource"),
  id: numeric,
});
const launchInput = z.strictObject({
  action: z.literal("alertTriggersLaunch"),
  product: numeric,
  enabled: z.boolean(),
});

// A new rule applies before the next built-in send, not one pass later.
function applyNow(ctx) {
  applyLocationHolds(ctx);
  applyGroups(ctx);
  pruneFollowups(ctx);
}

const actions = {
  alertTriggersSave: {
    handler(ctx) {
      const input = saveInput.parse(ctx.body);
      ctx.d.run(
        `insert into alert_triggers_shop(shop,followup_max,followup_hours,locations,group_size,group_minutes,any_option,updated)
         values(?,?,?,?,?,?,?,?) on conflict(shop) do update set followup_max=excluded.followup_max,
           followup_hours=excluded.followup_hours,locations=excluded.locations,group_size=excluded.group_size,
           group_minutes=excluded.group_minutes,any_option=excluded.any_option,updated=excluded.updated`,
        ctx.shop,
        input.followupMax,
        input.followupHours,
        input.locations && JSON.stringify(input.locations),
        input.groupSize,
        input.groupMinutes,
        Number(input.anyOption),
        Date.now(),
      );
      applyNow(ctx);
      return { ok: true };
    },
  },
  alertTriggersVariant: {
    handler(ctx) {
      const input = variantInput.parse(ctx.body);
      if (
        !ctx.d.one(
          "select 1 from items where shop=? and id=?",
          ctx.shop,
          input.id,
        )
      )
        return { ok: false, reason: "unknown_variant" };
      if (input.reset)
        ctx.d.run(
          "delete from alert_triggers_variants where shop=? and id=?",
          ctx.shop,
          input.id,
        );
      else
        ctx.d.run(
          `insert into alert_triggers_variants(shop,id,followup_max,followup_hours,locations,group_size,group_minutes)
           values(?,?,?,?,?,?,?) on conflict(shop,id) do update set followup_max=excluded.followup_max,
             followup_hours=excluded.followup_hours,locations=excluded.locations,
             group_size=excluded.group_size,group_minutes=excluded.group_minutes`,
          ctx.shop,
          input.id,
          input.followupMax,
          input.followupHours,
          input.locations === "all"
            ? "*"
            : input.locations && JSON.stringify(input.locations),
          input.groupSize,
          input.groupMinutes,
        );
      applyNow(ctx);
      return { ok: true };
    },
  },
  // Read only: which locations hold the stock that alerts count.
  alertTriggersSource: {
    canEdit: false,
    async handler(ctx) {
      const { id } = sourceInput.parse(ctx.body);
      const row = ctx.d.one(
        `select i.title,coalesce(p.minimum,1) minimum,${locs} basis from items i ${joins}
         left join alert_preferences p on p.shop=i.shop and p.id=i.id
         where i.shop=? and i.id=?`,
        ctx.shop,
        id,
      );
      if (!row) return { ok: false, reason: "unknown_variant" };
      const reading = await measure(ctx, ctx.g, id, row.basis, row.minimum);
      // Location needs read_locations, read_inventory or read_markets_home
      // (Admin API 2026-10). On any error the IDs are shown instead.
      const names = new Map();
      try {
        for (const node of (await ctx.g(locationNames, {})).locations.nodes)
          names.set(String(node.id).split("/").pop(), String(node.name));
      } catch {
        names.clear();
      }
      return {
        ok: true,
        id,
        title: row.title,
        minimum: row.minimum,
        restricted: Boolean(allowedSet(row.basis)),
        state: reading.state,
        online: reading.online,
        counted: reading.state === "unknown" ? null : reading.counted,
        checked: reading.checked,
        levels:
          reading.state === "unknown"
            ? []
            : reading.levels.map((level) => ({
                ...level,
                name: names.get(level.location) ?? null,
              })),
      };
    },
  },
  alertTriggersLaunch: {
    async handler(ctx) {
      const { product, enabled } = launchInput.parse(ctx.body);
      const { d, shop } = ctx;
      if (!enabled) {
        // Signups for a cancelled launch are buyer data with no purpose left.
        d.atomic(() => {
          d.run(
            "update alert_triggers_products set launch=0 where shop=? and product=?",
            shop,
            product,
          );
          d.run(
            "delete from alert_triggers_waitlist where shop=? and kind='launch' and product=? and sent is null",
            shop,
            product,
          );
        });
        return { ok: true };
      }
      const node = (await ctx.g(productState, { ids: [productGid(product)] }))
        ?.nodes?.[0];
      if (node?.id !== productGid(product) || typeof node.title !== "string")
        return { ok: false, reason: "unknown_product" };
      if (publishedLink(node, product, shop, Date.now()))
        return { ok: false, reason: "already_published" };
      d.run(
        `insert into alert_triggers_products(shop,product,title,launch,created)
         values(?,?,?,1,?) on conflict(shop,product) do update set title=excluded.title,launch=1,
           created=excluded.created,checked=0,published=null,url=null`,
        shop,
        product,
        node.title.slice(0, 255),
        Date.now(),
      );
      return { ok: true, title: node.title.slice(0, 255) };
    },
  },
};

// Counts and settings only. No address ever reaches the dashboard from here.
function load(ctx) {
  const { d, shop } = ctx;
  const now = Date.now();
  const s = d.one("select * from alert_triggers_shop where shop=?", shop);
  const list = (value) => (value && value !== "*" ? JSON.parse(value) : null);
  return {
    canEdit: Boolean(ctx.staff.canEdit),
    mail: mailReady(ctx.env),
    settings: {
      followupMax: s?.followup_max ?? 0,
      followupHours: s?.followup_hours ?? 24,
      locations: list(s?.locations),
      groupSize: s?.group_size ?? 0,
      groupMinutes: s?.group_minutes ?? 15,
      anyOption: Boolean(s?.any_option),
    },
    variants: d
      .all(
        `select tv.*,i.title,src.state,src.online,src.counted,src.checked,
           exists(select 1 from alert_holds h where h.shop=tv.shop and h.id=tv.id and h.code='' and h.until_ms>?) held
         from alert_triggers_variants tv
         left join items i on i.shop=tv.shop and i.id=tv.id
         left join alert_triggers_source src on src.shop=tv.shop and src.id=tv.id
         where tv.shop=? order by i.title,tv.id limit 100`,
        now,
        shop,
      )
      .map((row) => ({
        id: row.id,
        title: row.title,
        followupMax: row.followup_max,
        followupHours: row.followup_hours,
        locations: row.locations === "*" ? "all" : list(row.locations),
        groupSize: row.group_size,
        groupMinutes: row.group_minutes,
        held: Boolean(row.held),
        source: row.state
          ? {
              state: row.state,
              online: row.online,
              counted: row.counted,
              checked: row.checked,
            }
          : null,
      })),
    launches: d
      .all(
        `select p.product,p.title,p.published,
           (select count(*) from alert_triggers_waitlist w where w.shop=p.shop and w.kind='launch'
              and w.product=p.product and w.sent is null and w.pending=0 and w.attempts<7) waiting,
           (select count(*) from alert_triggers_waitlist w where w.shop=p.shop and w.kind='launch'
              and w.product=p.product and w.sent is not null) sent
         from alert_triggers_products p where p.shop=? and p.launch=1
         order by p.published is not null,p.created desc limit 50`,
        shop,
      )
      .map((row) => ({ ...row })),
    waiting: d.one(
      `select
        (select count(*) from alert_triggers_followups where shop=?1 and state='waiting' and opted_at is not null) reminders,
        (select count(*) from alert_triggers_waitlist where shop=?1 and kind='any' and sent is null and pending=0 and attempts<7) anyOption,
        (select count(*) from alert_triggers_waitlist where shop=?1 and sent is null and pending=1) unconfirmed,
        (select count(distinct id) from alert_holds where shop=?1 and code='' and until_ms>?2) heldVariants,
        (select count(*) from alert_holds where shop=?1 and code<>'' and until_ms>?2) queued`,
      shop,
      now,
    ),
  };
}

// ---------------------------------------------------------------------------
// Privacy.

function eraseCustomer(ctx, payload) {
  const { d, shop, env } = ctx;
  const email = payload?.customer?.email;
  if (typeof email === "string" && email.includes("@")) {
    const recipient = recipientDigest(env.DATA_KEY, shop, email);
    for (const table of ["alert_triggers_followups", "alert_triggers_waitlist"])
      d.run(
        "delete from " + table + " where shop=? and recipient=?",
        shop,
        recipient,
      );
  }
  // The built-in erasure has already removed every matching request,
  // including ones found through an earlier data request. Follow it.
  d.run(
    `delete from alert_triggers_followups where shop=? and code not in
      (select code from alerts where shop=?)`,
    shop,
    shop,
  );
}

function eraseShop(ctx) {
  // Every table cascades from stores. This covers a row written between the
  // built-in purge and this hook.
  for (const table of [
    "alert_triggers_followups",
    "alert_triggers_waitlist",
    "alert_triggers_released",
    "alert_holds",
  ])
    ctx.d.run("delete from " + table + " where shop=?", ctx.shop);
}

function expire(ctx) {
  const { d, shop, now } = ctx;
  let more = false;
  const purge = (table, condition, ...values) => {
    if (
      d.run(
        `delete from ${table} where shop=? and rowid in (
          select rowid from ${table} where shop=? and ${condition} limit 500)`,
        shop,
        shop,
        ...values,
      ).changes === 500
    )
      more = true;
  };
  // A reminder never outlives its request. The built-in purge removes a
  // request 30 days after its email and 90 days after an unanswered signup.
  purge(
    "alert_triggers_followups",
    `(created<=? or code not in (select code from alerts where shop=?))`,
    now - 125 * day,
    shop,
  );
  purge("alert_triggers_waitlist", "sent<=?", now - 30 * day);
  // A request nobody confirmed: three days, like an unconfirmed signup.
  purge(
    "alert_triggers_waitlist",
    "pending=1 and created<=?",
    now - unconfirmedRetention,
  );
  purge(
    "alert_triggers_waitlist",
    "sent is null and attempts>=7 and coalesce(started,created)<=?",
    now - 30 * day,
  );
  for (const [kind, age] of Object.entries(lifetime))
    purge(
      "alert_triggers_waitlist",
      "sent is null and kind=? and created<=?",
      kind,
      now - age,
    );
  purge("alert_triggers_released", "released<=?", now - 90 * day);
  purge("alert_triggers_source", "checked<=?", now - 30 * day);
  purge("alert_holds", "until_ms<=?", now - day);
  purge(
    "alert_triggers_products",
    `coalesce(published,created)<=? and not exists(select 1 from alert_triggers_waitlist w
       where w.shop=alert_triggers_products.shop and w.product=alert_triggers_products.product)`,
    now - lifetime.launch,
  );
  return more;
}

export default {
  name: "alert-triggers",
  flag: "FEATURE_ALERT_TRIGGERS",
  migrate,
  actions,
  proxy,
  routes,
  webhooks: {
    "orders/create": purchased,
    "orders/paid": purchased,
  },
  erase: { shop: eraseShop, customer: eraseCustomer },
  expire,
  tick,
  panel: "panel.html",
  load,
};
