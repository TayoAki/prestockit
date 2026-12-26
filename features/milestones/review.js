// When to ask for an App Store review.
//
// The request itself is Shopify's own in-admin prompt, App Bridge
// shopify.reviews.request(), called from panel.html. It takes no arguments
// and resolves to { success, code, message }. Shopify shows its modal at
// most once in 60 days and three times in 365 days, never within 24 hours
// of install, never on mobile and never to a merchant who already reviewed.
// https://shopify.dev/docs/api/app-bridge-library/apis/reviews
//
// Our own rules are stricter, and they are all decided here on the server:
//   - only after a first success that is newer than the last time we asked;
//   - never while the shop has an open problem;
//   - never twice in a short period, and at most twice a year;
//   - never again once Shopify says the merchant has reviewed;
//   - nothing is ever offered in exchange. There is no text of ours at all.
const day = 86400000;

// Every code Shopify documents for the response.
export const resultCodes = [
  "success",
  "already-open",
  "already-reviewed",
  "annual-limit-reached",
  "cancelled",
  "cooldown-period",
  "merchant-ineligible",
  "mobile-app",
  "open-in-progress",
  "recently-installed",
];
// The modal did not appear for a passing reason. A later try is allowed,
// but still not straight away.
const transient = [
  "already-open",
  "cancelled",
  "mobile-app",
  "open-in-progress",
  "recently-installed",
];

export function cooldownDays(env) {
  const days = Number(env.MILESTONES_REVIEW_COOLDOWN_DAYS);
  // Never shorter than Shopify's own 60 days.
  return Number.isSafeInteger(days) && days >= 60 && days <= 365 ? days : 90;
}

// asks: [{ asked, code }] where code is null until the browser reports it.
// An ask with no reported outcome counts as shown: unknown is never retried.
export function decide({
  now,
  owner,
  installed,
  events,
  asks,
  blocked,
  cooldown,
}) {
  const no = (reason) => ({ ask: false, reason });
  if (!owner) return no("not_owner");
  const reached = events.filter((event) => event.reached);
  if (!reached.length) return no("no_success");
  if (installed !== null && now - installed < 2 * day)
    return no("recent_install");
  if (asks.some((ask) => ask.code === "already-reviewed"))
    return no("reviewed");
  const shown = asks.filter((ask) => !transient.includes(ask.code));
  const last = asks.reduce(
    (latest, ask) => (!latest || ask.asked > latest.asked ? ask : latest),
    null,
  );
  if (last) {
    const wait = transient.includes(last.code) ? 7 : cooldown;
    if (now - last.asked < wait * day) return no("cooldown");
  }
  const lastShown = Math.max(0, ...shown.map((ask) => ask.asked));
  if (now - lastShown < cooldown * day) return no("cooldown");
  if (shown.filter((ask) => now - ask.asked < 365 * day).length >= 2)
    return no("yearly_limit");
  const newest = Math.max(...reached.map((event) => event.at));
  if (newest <= lastShown) return no("no_new_success");
  if (now - newest > 30 * day) return no("stale_success");
  if (blocked) return no("open_problem");
  return { ask: true };
}
