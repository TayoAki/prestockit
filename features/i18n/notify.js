// Built-in wording of buyer notifications in the 21 languages beyond
// English, French and Spanish (FEATURE_I18N).
//
// Each feature that mails a buyer keeps its own reviewed English, French and
// Spanish table, and that table is what it uses with the flag off. With the
// flag on, a buyer whose language is one of the other 21 gets the same
// message from the tables in ./notify/, through the functions below, which
// return an object of the shape the feature's own table has. They return
// undefined for English, French, Spanish and any language without a table,
// so the caller writes `wide(locale) ?? own[locale]`.
//
// ./notify/en.json is the reference: every other file has exactly its keys
// and placeholders (notify.test.mjs). The 21 files are machine translated
// and unreviewed, like ./strings/ (docs/verification/i18n.md, part C).
//
// Imports nothing from the application.
import { readFileSync } from "node:fs";
import { legacyLocales, locales, resolveLocale } from "./t.js";

export const wideLocales = Object.freeze(
  locales.filter((l) => !legacyLocales.includes(l)),
);
const read = (l) =>
  Object.freeze(
    Object.assign(
      Object.create(null),
      JSON.parse(
        readFileSync(new URL("./notify/" + l + ".json", import.meta.url)),
      ),
    ),
  );
export const reference = read("en");
export const noticeKeys = Object.freeze(Object.keys(reference));
const tables = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(wideLocales.map((l) => [l, read(l)])),
  ),
);

// The table for a language tag, or undefined when the feature's own
// English, French or Spanish applies.
function table(locale) {
  const found = resolveLocale(locale, wideLocales);
  return found ? tables[found] : undefined;
}
export const hasNotices = (locale) => table(locale) !== undefined;

// One pass, so a value that itself contains "{name}" is never expanded.
function fill(text, values) {
  return text.replace(/\{([a-z_]+)\}/g, (whole, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}
const text = (t, key) => {
  const value = t[key] ?? reference[key];
  if (typeof value !== "string") throw Error("Unknown notification key");
  return value;
};
const sentence = (t, key, name) => (value) =>
  fill(text(t, key), { [name]: value });

// The wording as a sentence with its placeholders, for tests and previews.
export function noticeText(locale, key, values = {}) {
  return fill(text(table(locale) ?? reference, key), values);
}

// features/alert-triggers/text.js: follow-up reminders, any-variant and
// launch waitlist messages, and the waitlist confirmation mail.
export function triggersCopy(locale) {
  const t = table(locale);
  if (!t) return;
  const kind = (name) => ({
    subject: sentence(t, "triggers." + name + ".subject", "title"),
    lead: sentence(t, "triggers." + name + ".lead", "title"),
    action: text(t, "triggers.action"),
  });
  return {
    followup: kind("followup"),
    any: kind("any"),
    launch: kind("launch"),
    confirm: {
      subject: text(t, "triggers.confirm.subject"),
      lead: sentence(t, "triggers.confirm.lead", "title"),
      anyLead: sentence(t, "triggers.confirm.anyLead", "title"),
      steps: text(t, "triggers.confirm.steps"),
      expires: text(t, "triggers.confirm.expires"),
      action: text(t, "triggers.confirm.action"),
    },
    remove: text(t, "triggers.remove"),
  };
}

// features/order-mail/copy.js: the preorder confirmation.
export function orderCopy(locale) {
  const t = table(locale);
  if (!t) return;
  return {
    subject: text(t, "order.subject"),
    thanks: text(t, "order.thanks"),
    order: text(t, "order.order"),
    items: text(t, "order.items"),
    // A whole sentence part with the date in its place: the date does not
    // always come last.
    shipsOn: sentence(t, "order.ships_on", "date"),
    pending: text(t, "order.pending"),
    others: text(t, "order.others"),
    charged: text(t, "order.charged"),
    outstanding: text(t, "order.outstanding"),
    estimate: text(t, "order.estimate"),
    manage: text(t, "order.manage"),
    cancel: text(t, "order.cancel"),
  };
}

// features/deposits/strings.js: the balance reminders.
export function depositCopy(locale) {
  const t = table(locale);
  if (!t) return;
  return {
    subject: {
      failed: text(t, "deposit.subject.failed"),
      final: text(t, "deposit.subject.final"),
      method: text(t, "deposit.subject.method"),
    },
    hello: text(t, "deposit.hello"),
    order: sentence(t, "deposit.order", "name"),
    owed: sentence(t, "deposit.owed", "amount"),
    failed: text(t, "deposit.failed"),
    retry: sentence(t, "deposit.retry", "date"),
    final: text(t, "deposit.final"),
    method: text(t, "deposit.method"),
    cancel: text(t, "deposit.cancel"),
    help: text(t, "deposit.help"),
  };
}

// features/signup: the double opt-in mail and the rejoin line of a restock
// mail. The pages of that feature have their own tables.
export function signupCopy(locale) {
  const t = table(locale);
  if (!t) return;
  return {
    subject: text(t, "signup.subject"),
    hello: text(t, "signup.hello"),
    ask: text(t, "signup.ask"),
    expires: text(t, "signup.expires"),
    rejoinLine: text(t, "signup.rejoinLine"),
    rejoinLink: text(t, "signup.rejoinLink"),
  };
}
