// Marketing consent adapter.
//
// Marketing consent is owned by the signup feature (parity rows 57 and 59),
// not by these features. Everything in features/klaviyo, omnisend and
// mailchimp asks this one function, and it answers false unless a consent
// record exists.
//
// THE RECORD (features/signup/core.js, recordSignup):
//
//   signup_profiles(shop, code, id, recipient, name, consent, consent_at,
//                   created, ended)
//
//   recipient   recipientDigest(DATA_KEY, shop, email) from alerts.js, the
//               same value as alerts.recipient
//   consent     sealed { email, text, at, source, locale, optin }. Present
//               only when the buyer ticked the unticked-by-default marketing
//               box on our own form (and, where the shop requires it, opened
//               the confirmation link first)
//   consent_at  when the buyer gave it (ms), in the clear so that it can be
//               read without the vault
//
// A buyer who withdraws ("remove my details", an owner stop, an erasure)
// loses the row at once through the signup feature's trigger on alerts. So
// "a row with consent exists" is the whole test. Anything else, including
// a missing table or an unreadable row, is "no consent".
//
// This adapter answers for email only. The SMS feature's tick box covers
// one restock text for one item, which is not marketing consent, so channel
// "sms" is always false here. SMS marketing consent is a separate record
// with its own rules, owned by features/klaviyo/sms.js.
const known = new WeakSet();

function available(d) {
  if (known.has(d)) return true;
  const found = Boolean(
    d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='signup_profiles'",
    ),
  );
  if (found) known.add(d);
  return found;
}

// True when consent can be recorded at all: the signup feature is installed
// and switched on. The panels say so when it is not.
export function consentReady(d, env) {
  try {
    return env?.FEATURE_SIGNUP === "1" && available(d);
  } catch {
    return false;
  }
}

// Returns false, or { at, source } for a buyer who has opted in.
export function marketingConsent(d, shop, recipient, channel = "email") {
  try {
    if (channel !== "email" || !available(d)) return false;
    const row = d.one(
      `SELECT coalesce(consent_at,created) at FROM signup_profiles
       WHERE shop=? AND recipient=? AND consent IS NOT NULL
       ORDER BY created DESC LIMIT 1`,
      shop,
      recipient,
    );
    if (!row || !Number.isSafeInteger(row.at)) return false;
    // A fixed label. The buyer's own record keeps the exact wording.
    return { at: row.at, source: "restock_form" };
  } catch {
    // Fail closed: a schema we do not understand is not consent.
    return false;
  }
}
