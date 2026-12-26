// The one place that decides which From and Reply-To a shop's mail carries.
// The built-in send paths (alerts.js, delays.js, mail.js) and sendMail in
// feature-kit.js call this instead of reading env.MAIL_FROM directly.
//
// With FEATURE_SENDER off, or for a shop without a saved identity, the answer
// is exactly { from: env.MAIL_FROM }, so nothing about existing mail changes.
//
// `at` is the time the message was first attempted. A retry must carry the
// identical payload, so the identity is read as it stood at that moment from
// the append-only sender_history table, not as it stands now.
export function resolveSender(d, env, shop, at = Date.now()) {
  const fallback = { from: env.MAIL_FROM };
  if (env.FEATURE_SENDER !== "1" || !env.MAIL_FROM) return fallback;
  let row;
  try {
    row = d.one(
      `SELECT from_address,reply_to FROM sender_history
       WHERE shop=? AND effective<=? ORDER BY effective DESC LIMIT 1`,
      shop,
      at,
    );
  } catch {
    // The feature directory is not installed in this build.
    return fallback;
  }
  if (!row) return fallback;
  return {
    from: row.from_address ?? env.MAIL_FROM,
    ...(row.reply_to ? { reply_to: row.reply_to } : {}),
  };
}

// The bare address of a stored From ("Name <a@b>" or "a@b").
function bare(value) {
  if (typeof value !== "string") return;
  return (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim();
}

// Whether `address` (a bare mailbox) is, or within the retained history
// was, a verified merchant From. With `shop` the answer is for that shop
// only. The delivery callbacks in mail.js use this to recognise mail that
// left under a merchant's own domain instead of the global sender. False
// with FEATURE_SENDER off, so nothing about existing callbacks changes.
export function merchantSender(d, env, address, shop) {
  if (env.FEATURE_SENDER !== "1" || typeof address !== "string" || !address)
    return false;
  try {
    return d
      .all(
        `SELECT DISTINCT from_address FROM sender_history
         WHERE from_address IS NOT NULL` + (shop ? " AND shop=?" : ""),
        ...(shop ? [shop] : []),
      )
      .some((row) => bare(row.from_address) === address);
  } catch {
    // The feature directory is not installed in this build.
    return false;
  }
}
