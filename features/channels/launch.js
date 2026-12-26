// Timed launches (launches.js) that the launch-time channel re-check held.
// The launch worker only marks the row (state 'held', notice 'pending') and
// publishes nothing. This file tells the merchant: one email to the shop's
// contact address, and a list for the dashboard panel.
import { z } from "zod";
import { fill, language, strings } from "./strings.js";

export const shopQuery = `query ChannelsLaunchShop{shop{name contactEmail}}`;
// Needs read_locales. Optional: English when the app may not read it.
export const localeQuery = `query ChannelsLaunchLocale{shopLocales{locale primary}}`;

const month = 30 * 86400000;

export function heldLaunches(d, shop, now = Date.now()) {
  try {
    return d.all(
      `SELECT l.id,l.run,l.starts,l.zone,l.reason,i.title FROM launches l
       LEFT JOIN items i ON i.shop=l.shop AND i.id=l.id
       WHERE l.shop=? AND l.state='held' AND l.starts>? ORDER BY l.starts DESC LIMIT 10`,
      shop,
      now - month,
    );
  } catch {
    // A database from before timed launches. Nothing can be held there.
    return [];
  }
}

async function merchantLanguage(ctx) {
  try {
    const { shopLocales } = await ctx.g(localeQuery);
    return language((shopLocales ?? []).find((l) => l.primary)?.locale);
  } catch {
    return "en";
  }
}

export function holdMessage(lang, row) {
  const t = strings[language(lang)].launchHold;
  const values = {
    title: row.title || "#" + row.id,
    time:
      new Intl.DateTimeFormat(language(lang), {
        dateStyle: "long",
        timeStyle: "short",
        timeZone: row.zone,
      }).format(row.starts) +
      " (" +
      row.zone +
      ")",
  };
  return {
    subject: fill(t.subject, values).slice(0, 200),
    text: fill(
      [
        t.intro,
        row.reason === "channels_attention" ? t.attention : t.unavailable,
        t.next,
      ].join("\n\n"),
      values,
    ),
  };
}

// Never throws: a notice that cannot be sent now stays pending and the next
// worker pass tries again. The launch itself is already settled.
export async function notifyHeld(ctx) {
  const { d, shop } = ctx;
  let rows;
  try {
    rows = d.all(
      `SELECT l.id,l.run,l.starts,l.zone,l.reason,i.title FROM launches l
       LEFT JOIN items i ON i.shop=l.shop AND i.id=l.id
       WHERE l.shop=? AND l.state='held' AND l.notice='pending' ORDER BY l.starts LIMIT 5`,
      shop,
    );
  } catch {
    return true;
  }
  if (!rows.length) return true;
  const settle = (row, notice) =>
    d.run(
      "UPDATE launches SET notice=? WHERE shop=? AND run=? AND state='held' AND notice='pending'",
      notice,
      shop,
      row.run,
    );
  try {
    const info = await ctx.g(shopQuery);
    const to = z.email().max(254).safeParse(info?.shop?.contactEmail);
    const lang = to.success ? await merchantLanguage(ctx) : "en";
    for (const row of rows) {
      // Without a usable address the dashboard is the only notice.
      let result = "skipped";
      if (to.success)
        result = await ctx.mail.send(shop, {
          // The run is random and internal. The same run never mails twice.
          key: "launch-held-" + row.run,
          to: to.data,
          ...holdMessage(lang, row),
        });
      if (result === "retry" || result === "uncertain") continue;
      settle(row, result === "accepted" ? "sent" : "skipped");
    }
    return true;
  } catch (error) {
    console.error("Launch hold notice postponed", error?.name);
    return false;
  }
}
