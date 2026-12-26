// Marketing consent adapter.
//
// Marketing consent is owned by the signup workstream (parity rows 57 and
// 59), not by these features. Everything in features/klaviyo, omnisend and
// mailchimp asks this one function, and it answers false unless a consent
// record exists. Until the signup team ships that record, nothing is ever
// synced to a marketing list.
//
// EXPECTED CONTRACT (change only this file if the real one differs):
//
//   CREATE TABLE marketing_consent(
//     shop      TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
//     recipient TEXT NOT NULL,  -- recipientDigest(DATA_KEY, shop, email) from
//                               -- alerts.js, the same value as alerts.recipient
//     channel   TEXT NOT NULL,  -- 'email' or 'sms'
//     state     TEXT NOT NULL,  -- 'subscribed' or 'withdrawn'
//     at        INTEGER NOT NULL, -- when the buyer gave or withdrew it (ms)
//     source    TEXT,           -- short fixed label, e.g. 'restock_form'
//     PRIMARY KEY(shop, recipient, channel));
//
// A row with state='subscribed' is the buyer's explicit, unticked-by-default
// opt-in on our own form. Anything else, including a missing table, a missing
// row or an unreadable row, is "no consent".
const known = new WeakSet();

function available(d) {
  if (known.has(d)) return true;
  const found = Boolean(
    d.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='marketing_consent'",
    ),
  );
  if (found) known.add(d);
  return found;
}

// Returns false, or { at, source } for a buyer who has opted in.
export function marketingConsent(d, shop, recipient, channel = "email") {
  try {
    if (!available(d)) return false;
    const row = d.one(
      "SELECT state,at,source FROM marketing_consent WHERE shop=? AND recipient=? AND channel=?",
      shop,
      recipient,
      channel,
    );
    if (row?.state !== "subscribed" || !Number.isSafeInteger(row.at))
      return false;
    return {
      at: row.at,
      source:
        typeof row.source === "string" && /^[a-z0-9_-]{1,40}$/.test(row.source)
          ? row.source
          : "signup",
    };
  } catch {
    // Fail closed: a schema we do not understand is not consent.
    return false;
  }
}
