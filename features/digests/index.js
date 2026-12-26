// Weekly and monthly summary emails to the store owner: restock alerts,
// preorders and (when the attribution feature is on) recovered orders.
//
// Nothing about a buyer is stored or sent: the email holds totals and item
// titles only. The one personal value kept is the owner's own address,
// taken from the verified session (never from a request body) and sealed.
//
// Delivery follows the mail contract: the composed message is recorded
// before the first attempt, a retry sends the identical payload under the
// same key, and an unconfirmed message is never sent under a new key.
import { z } from "zod";
import { recent, extra } from "../../reports.js";
import { copy } from "./copy.js";

const day = 86400000;
const lifetime = 90 * day;
const kinds = ["weekly", "monthly"];
// A summary is only worth sending close to the end of its period.
const sendWithin = 3 * day;
const giveUp = 23 * 3600000;

const saveInput = z.strictObject({
  action: z.literal("digestsSave"),
  weekly: z.boolean(),
  monthly: z.boolean(),
  locale: z.enum(["en", "fr", "es"]),
});
const previewInput = z.strictObject({
  action: z.literal("digestsPreview"),
  kind: z.enum(kinds),
});

// The last completed period before now, in UTC. Weeks start on Monday.
export function lastPeriod(kind, now) {
  if (kind === "weekly") {
    const today = Math.floor(now / day);
    const monday = today - ((today + 3) % 7);
    const start = (monday - 7) * day;
    return {
      key: new Date(start).toISOString().slice(0, 10),
      start,
      end: monday * day,
      previous: start - 7 * day,
    };
  }
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const start = Date.UTC(year, month - 1, 1);
  return {
    key: new Date(start).toISOString().slice(0, 7),
    start,
    end: Date.UTC(year, month, 1),
    previous: Date.UTC(year, month - 2, 1),
  };
}

// Daily totals of the retained alert rows. Sent and failed requests are
// deleted after 30 days, so each completed day is counted once, soon after
// it ends, and a monthly summary never depends on rows that have expired.
export function rollup(d, shop, now) {
  const today = Math.floor(now / day);
  const last =
    d.one("SELECT max(day) day FROM digests_days WHERE shop=?", shop)?.day ??
    -1;
  for (let on = Math.max(last + 1, today - 28); on < today; on++) {
    const from = on * day;
    const to = from + day;
    const count = (column) =>
      d.one(
        `SELECT count(*) n FROM alerts WHERE shop=? AND ${column}>=? AND ${column}<?`,
        shop,
        from,
        to,
      ).n;
    d.run(
      `INSERT OR IGNORE INTO digests_days(shop,day,signups,sent,failed,withdrawn)
       SELECT shop,?,?,?,?,? FROM stores WHERE shop=?`,
      on,
      count("created"),
      count("sent"),
      count("failed_at"),
      d.one(
        "SELECT coalesce(sum(total),0) n FROM waitlist_withdrawals WHERE shop=? AND day=?",
        shop,
        on,
      ).n,
      shop,
    );
  }
}

// Preorder orders and units placed in [start,end), counted the same way as
// report() in reports.js: only lines sold with a plan this shop registered,
// test orders left out. complete is false when the request budget ran out.
export async function preorders(d, shop, g, start, end) {
  const owned = new Set(
    d
      .all("SELECT plan FROM plans WHERE shop=?", shop)
      .map((row) => "gid://shopify/SellingPlan/" + row.plan),
  );
  const totals = { orders: 0, units: 0, complete: true };
  if (!owned.size) return totals;
  const filter =
    "created_at:>='" +
    new Date(start).toISOString() +
    "' AND created_at:<'" +
    new Date(end).toISOString() +
    "'";
  let budget = 20;
  const seen = new Set();
  let after = null;
  for (;;) {
    if (--budget < 0) return { ...totals, complete: false };
    const page = (await g(recent, { after, filter }))?.orders;
    if (!Array.isArray(page?.nodes)) throw Error("Incomplete order page");
    for (const order of page.nodes) {
      if (!order?.id || seen.has(order.id) || order.test) continue;
      seen.add(order.id);
      let units = 0;
      let lines = order.lineItems;
      for (;;) {
        for (const line of lines?.nodes ?? [])
          if (owned.has(line.sellingPlan?.sellingPlanId))
            units += line.quantity;
        if (!lines?.pageInfo?.hasNextPage) break;
        if (--budget < 0) return { ...totals, complete: false };
        lines = (
          await g(extra, { id: order.id, after: lines.pageInfo.endCursor })
        )?.order?.lineItems;
      }
      if (units) {
        totals.orders++;
        totals.units += units;
      }
    }
    if (!page.pageInfo?.hasNextPage) return totals;
    if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after)
      throw Error("Invalid order pagination");
    after = page.pageInfo.endCursor;
  }
}

// Totals only. No address, code or order reference is read.
export function facts(d, env, shop, period, now) {
  const sum = (from, to) =>
    d.one(
      `SELECT coalesce(sum(signups),0) signups,coalesce(sum(sent),0) sent,
        coalesce(sum(failed),0) failed,coalesce(sum(withdrawn),0) withdrawn
       FROM digests_days WHERE shop=? AND day>=? AND day<?`,
      shop,
      Math.floor(from / day),
      Math.floor(to / day),
    );
  const top = d.all(
    `SELECT i.title,count(*) waiting,sum(coalesce(q.units,1)) units
     FROM alerts a JOIN items i USING(shop,id)
     LEFT JOIN alert_quantities q ON q.code=a.code
     WHERE a.shop=? AND a.sent IS NULL AND a.attempt<7 AND a.created>?
     GROUP BY a.id ORDER BY units DESC,waiting DESC,a.id LIMIT 5`,
    shop,
    now - lifetime,
  );
  const result = {
    current: sum(period.start, period.end),
    before: sum(period.previous, period.start),
    waiting: d.one(
      "SELECT count(*) n FROM alerts WHERE shop=? AND sent IS NULL AND attempt<7 AND created>?",
      shop,
      now - lifetime,
    ).n,
    top,
  };
  // Recovered orders come from the attribution feature, when it is on.
  if (
    env.FEATURE_ATTRIBUTION === "1" &&
    d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attribution_matches'",
    )
  )
    result.recovered = d.all(
      `SELECT currency,count(DISTINCT order_tag) orders,sum(units) units,sum(amount) amount
       FROM attribution_matches WHERE shop=? AND ordered>=? AND ordered<?
       GROUP BY currency ORDER BY amount DESC`,
      shop,
      period.start,
      period.end,
    );
  return result;
}

const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

// preorderTotals: { orders, units, complete } or null when unavailable.
export function compose(shop, kind, locale, period, data, preorderTotals) {
  const t = copy[locale] ?? copy.en;
  const date = (ms) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeZone: "UTC",
    }).format(new Date(ms));
  const range = t.range(date(period.start), date(period.end - day));
  const money = (amount, currency) => {
    try {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
      }).format(amount / 1000);
    } catch {
      return (amount / 1000).toFixed(2) + " " + currency;
    }
  };
  const { current, before } = data;
  // Sections of [heading, rows]. A row is [label, value] or [sentence].
  const sections = [
    [
      t.alerts,
      [
        [t.signups, current.signups + " (" + t.previous(before.signups) + ")"],
        [t.sent, current.sent + " (" + t.previous(before.sent) + ")"],
        [t.failed, String(current.failed)],
        [t.withdrawn, String(current.withdrawn)],
        [t.waiting, String(data.waiting)],
      ],
    ],
    [
      t.top,
      data.top.length
        ? data.top.map((row) => [t.topLine(row.title, row.waiting, row.units)])
        : [[t.noWaiting]],
    ],
    [
      t.preorders,
      preorderTotals
        ? [
            [
              t.orders,
              preorderTotals.complete
                ? String(preorderTotals.orders)
                : t.atLeast(preorderTotals.orders),
            ],
            [
              t.units,
              preorderTotals.complete
                ? String(preorderTotals.units)
                : t.atLeast(preorderTotals.units),
            ],
          ]
        : [[t.preordersUnavailable]],
    ],
  ];
  if (data.recovered)
    sections.push([
      t.recovered,
      data.recovered.length
        ? data.recovered.map((row) => [
            t.recoveredLine(
              row.orders,
              row.units,
              money(row.amount, row.currency),
            ),
          ])
        : [[t.recoveredNone]],
    ]);
  const title = t[kind];
  const text =
    [
      title + " · " + shop,
      range,
      ...sections.map(
        ([heading, rows]) =>
          "\n" +
          heading +
          "\n" +
          rows.map((row) => "- " + row.join(": ")).join("\n"),
      ),
      "\n" + t.utc,
      t.footer(shop),
    ].join("\n") + "\n";
  const html =
    `<!doctype html><html lang="${locale}"><body style="font-family:sans-serif;color:#1c1c1c">` +
    `<h1 style="font-size:20px">${escape(title)} · ${escape(shop)}</h1><p>${escape(range)}</p>` +
    sections
      .map(
        ([heading, rows]) =>
          `<h2 style="font-size:16px">${escape(heading)}</h2><table role="presentation" cellpadding="4">` +
          rows
            .map((row) =>
              row.length === 2
                ? `<tr><td>${escape(row[0])}</td><td align="right"><strong>${escape(row[1])}</strong></td></tr>`
                : `<tr><td colspan="2">${escape(row[0])}</td></tr>`,
            )
            .join("") +
          "</table>",
      )
      .join("") +
    `<p style="color:#555;font-size:12px">${escape(t.utc)}<br>${escape(t.footer(shop))}</p></body></html>`;
  return { subject: t.subject(title, shop, range), text, html };
}

function settings(d, shop) {
  return d.one("SELECT * FROM digests_settings WHERE shop=?", shop);
}
function setRun(d, shop, run, state, now, payload = null) {
  d.run(
    "UPDATE digests_runs SET state=?,payload=?,updated=? WHERE shop=? AND kind=? AND period=?",
    state,
    payload,
    now,
    shop,
    run.kind,
    run.period,
  );
}

async function tick(ctx) {
  const { d, v, shop, env } = ctx;
  const now = Date.now();
  rollup(d, shop, now);
  const config = settings(d, shop);
  if (!config) return;
  // 1. Record that a summary is due. Never for a period that ended before
  // the owner switched summaries on, and never long after it ended.
  for (const kind of kinds) {
    if (!config[kind]) continue;
    const period = lastPeriod(kind, now);
    const enabledAt =
      kind === "monthly"
        ? (config.monthly_enabled_at ?? config.enabled_at)
        : config.enabled_at;
    if (now >= period.end + sendWithin || enabledAt > period.end) continue;
    d.run(
      `INSERT OR IGNORE INTO digests_runs(shop,kind,period,state,attempts,created,updated)
       SELECT shop,?,?,'collecting',0,?,0 FROM stores WHERE shop=?`,
      kind,
      period.key,
      now,
      shop,
    );
  }
  // 2. Collect, compose and send. At most two messages per pass.
  for (const run of d.all(
    `SELECT * FROM digests_runs WHERE shop=? AND state IN ('collecting','ready','retry')
     ORDER BY created LIMIT 2`,
    shop,
  )) {
    if (!config[run.kind]) {
      setRun(d, shop, run, "cancelled", now);
      continue;
    }
    if (now - run.created >= giveUp) {
      // Past the provider's idempotency window a repeat could deliver
      // twice. An unconfirmed message stays unconfirmed.
      setRun(
        d,
        shop,
        run,
        run.state === "retry" ? "uncertain" : "expired",
        now,
      );
      continue;
    }
    let payload = run.payload ? v.open(shop, run.payload) : null;
    if (run.state === "collecting") {
      if (run.updated > now - 600000) continue;
      const period = lastPeriod(run.kind, now);
      if (period.key !== run.period) {
        setRun(d, shop, run, "expired", now);
        continue;
      }
      let totals = null;
      try {
        totals = await preorders(d, shop, ctx.g, period.start, period.end);
      } catch {
        // Shopify was unavailable or the order scope is missing. Try twice
        // more, ten minutes apart, then send without the preorder totals.
        if (run.attempts < 2) {
          d.run(
            "UPDATE digests_runs SET attempts=attempts+1,updated=? WHERE shop=? AND kind=? AND period=?",
            now,
            shop,
            run.kind,
            run.period,
          );
          continue;
        }
      }
      payload = {
        to: v.open(shop, config.recipient),
        ...compose(
          shop,
          run.kind,
          config.locale,
          period,
          facts(d, env, shop, period, now),
          totals,
        ),
      };
      if (
        !d.one(
          "select 1 from digests_runs where shop=? and kind=? and period=? and state='collecting'",
          shop,
          run.kind,
          run.period,
        )
      )
        continue;
      // Intent: the exact message, sealed, before the first attempt.
      setRun(d, shop, run, "ready", now, v.seal(shop, payload));
    } else if (run.state === "retry" && run.updated > now - 300000) continue;
    // An owner can change or revoke this schedule while Shopify responds
    // or between provider retries. Never deliver a previously sealed summary
    // to a former recipient or revive a cancelled intent.
    const current = settings(d, shop);
    if (
      !current?.[run.kind] ||
      v.open(shop, current.recipient) !== payload.to ||
      !d.one(
        `select 1 from digests_runs where shop=? and kind=? and period=? and state in ('ready','retry')`,
        shop,
        run.kind,
        run.period,
      )
    ) {
      setRun(d, shop, run, "cancelled", Date.now());
      continue;
    }
    const result = await ctx.mail.send(shop, {
      key: run.kind + "-" + run.period,
      ...payload,
    });
    if (result === "accepted") setRun(d, shop, run, "sent", Date.now());
    else if (["retry", "uncertain", "unavailable"].includes(result))
      setRun(d, shop, run, "retry", Date.now(), v.seal(shop, payload));
    else setRun(d, shop, run, result, Date.now());
  }
}

function view(ctx) {
  const owner = Boolean(ctx.staff.owner);
  // The address and the schedule are the owner's own business.
  if (!owner) return { owner };
  const config = settings(ctx.d, ctx.shop);
  return {
    owner,
    weekly: Boolean(config?.weekly),
    monthly: Boolean(config?.monthly),
    locale: config?.locale ?? "en",
    recipient: config ? ctx.v.open(ctx.shop, config.recipient) : null,
    sessionEmail: ctx.staff.owner.email,
    runs: ctx.d.all(
      `SELECT kind,period,state FROM digests_runs WHERE shop=?
       ORDER BY created DESC LIMIT 6`,
      ctx.shop,
    ),
  };
}

export default {
  name: "digests",
  flag: "FEATURE_DIGESTS",
  migrate(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS digests_settings(
        shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
        weekly INTEGER NOT NULL CHECK(weekly IN(0,1)),
        monthly INTEGER NOT NULL CHECK(monthly IN(0,1)),
        locale TEXT NOT NULL CHECK(locale IN('en','fr','es')),
        recipient TEXT NOT NULL,enabled_at INTEGER NOT NULL,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS digests_days(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        day INTEGER NOT NULL,signups INTEGER NOT NULL,sent INTEGER NOT NULL,
        failed INTEGER NOT NULL,withdrawn INTEGER NOT NULL,
        PRIMARY KEY(shop,day));
      CREATE TABLE IF NOT EXISTS digests_runs(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN('weekly','monthly')),period TEXT NOT NULL,
        state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,payload TEXT,
        created INTEGER NOT NULL,updated INTEGER NOT NULL,
        PRIMARY KEY(shop,kind,period));
    `);
    // Legacy schedules shared a start date. Keep enabled_at for weekly and
    // use it as the monthly fallback until an owner next saves the schedule.
    if (
      !db
        .prepare("PRAGMA table_info(digests_settings)")
        .all()
        .some((c) => c.name === "monthly_enabled_at")
    )
      db.exec(
        "ALTER TABLE digests_settings ADD COLUMN monthly_enabled_at INTEGER",
      );
  },
  actions: {
    digestsSave: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const input = saveInput.parse(ctx.body);
        const now = Date.now();
        const prior = settings(ctx.d, ctx.shop);
        // Only the authenticated owner can subscribe their own address.
        // A new recipient starts both schedules afresh.
        const email = ctx.staff.owner.email;
        const same = prior && ctx.v.open(ctx.shop, prior.recipient) === email;
        ctx.d.atomic(() => {
          ctx.d.run(
            `INSERT INTO digests_settings(shop,weekly,monthly,locale,recipient,enabled_at,monthly_enabled_at,updated)
             VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(shop) DO UPDATE SET weekly=excluded.weekly,
             monthly=excluded.monthly,locale=excluded.locale,recipient=excluded.recipient,
             enabled_at=excluded.enabled_at,monthly_enabled_at=excluded.monthly_enabled_at,updated=excluded.updated`,
            ctx.shop,
            Number(input.weekly),
            Number(input.monthly),
            input.locale,
            ctx.v.seal(ctx.shop, email),
            same && prior.weekly ? prior.enabled_at : now,
            same && prior.monthly
              ? (prior.monthly_enabled_at ?? prior.enabled_at)
              : now,
            now,
          );
          for (const kind of kinds)
            if (!same || !input[kind])
              ctx.d.run(
                `update digests_runs set state='cancelled',payload=null,updated=?
              where shop=? and kind=? and state in ('collecting','ready','retry')`,
                now,
                ctx.shop,
                kind,
              );
        });
        return { saved: true, ...view(ctx) };
      },
    },
    // What the next summary would say, without sending anything.
    digestsPreview: {
      owner: true,
      canEdit: false,
      async handler(ctx) {
        const input = previewInput.parse(ctx.body);
        const now = Date.now();
        rollup(ctx.d, ctx.shop, now);
        const period = lastPeriod(input.kind, now);
        let totals = null;
        if (ctx.staff.canReport)
          try {
            totals = await preorders(
              ctx.d,
              ctx.shop,
              ctx.g,
              period.start,
              period.end,
            );
          } catch {
            totals = null;
          }
        const { subject, text } = compose(
          ctx.shop,
          input.kind,
          settings(ctx.d, ctx.shop)?.locale ?? "en",
          period,
          facts(ctx.d, ctx.env, ctx.shop, period, now),
          totals,
        );
        return { subject, text };
      },
    },
  },
  tick,
  // No buyer data is stored, so there is no customer or order hook. The
  // owner's sealed address and every table here cascade with the store row.
  expire(ctx) {
    const { d, shop, now } = ctx;
    // A composed message is only needed while it can still be retried.
    d.run(
      "UPDATE digests_runs SET payload=NULL WHERE shop=? AND payload IS NOT NULL AND created<=?",
      shop,
      now - 2 * day,
    );
    const runs = d.run(
      `DELETE FROM digests_runs WHERE shop=? AND rowid IN (
        SELECT rowid FROM digests_runs WHERE shop=? AND created<=? LIMIT 500)`,
      shop,
      shop,
      now - 100 * day,
    ).changes;
    const days = d.run(
      `DELETE FROM digests_days WHERE shop=? AND rowid IN (
        SELECT rowid FROM digests_days WHERE shop=? AND day<=? LIMIT 500)`,
      shop,
      shop,
      Math.floor(now / day) - 100,
    ).changes;
    return runs === 500 || days === 500;
  },
  load: view,
  panel: "panel.html",
};
