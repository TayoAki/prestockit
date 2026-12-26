// Shopify customer synchronization (parity row 97). A consenting, confirmed
// signup is created or matched as a Shopify customer (by email, then by
// phone), its marketing consent is written, and the app's tag is added. An
// unsubscribe made later in either system wins and is mirrored to the other.
//
// Rules kept throughout:
// - Nothing runs without the write_customers scope. The panel says so.
// - Intent is on record before every write (state 'sending' with its kind).
// - A write counts only once Shopify has been read and shows it. 'done' is
//   only ever set from a read.
// - A write with an unknown outcome is never sent again: it is settled by
//   reading, and ends as 'unconfirmed' when Shopify does not show it.
// - A newer unsubscribe is never overwritten by an older opt-in, and a newer
//   opt-in made elsewhere is never undone by an older withdrawal.
//
// Shopify Admin API 2026-10, checked against the published reference
// (shopify.dev), not against a store (docs/verification/signup.md):
// - customerByIdentifier(identifier: CustomerIdentifierInput!) takes
//   emailAddress, phoneNumber or id (read_customers).
// - Customer.defaultEmailAddress { marketingState marketingUpdatedAt } and
//   Customer.defaultPhoneNumber { marketingState marketingUpdatedAt } need
//   protected customer data. The two phone fields are marked deprecated in
//   2026-10 in favour of smsMarketingConsent { state updatedAt }; they are
//   still served, and features/sms reads the same ones.
// - customerCreate(input: CustomerInput!) accepts email, phone, firstName,
//   tags, emailMarketingConsent and smsMarketingConsent.
// - customerEmailMarketingConsentUpdate and customerSmsMarketingConsentUpdate
//   take { customerId, emailMarketingConsent | smsMarketingConsent } with
//   marketingState (SUBSCRIBED, UNSUBSCRIBED or PENDING as input),
//   marketingOptInLevel and consentUpdatedAt. All need write_customers.
// - tagsAdd(id, tags) supports Customer and returns { node userErrors }.
// - Webhooks customers_email_marketing_consent/update
//   { customer_id, email_address, email_marketing_consent: { state,
//   opt_in_level, consent_updated_at } } and customers_marketing_consent/update
//   { id, phone, sms_marketing_consent: { state, ... } }, states in lower case.
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";
import { flag, signupSettings } from "./core.js";

// The tag every customer saved by the app carries.
export const customerTag = "PreStockIt";
// How long an answer about the app's scopes is trusted.
const scopeLife = 600000;

export const scopeQuery = `query SignupScopes{currentAppInstallation{accessScopes{handle}}}`;
export const findCustomer = `query SignupCustomer($identifier:CustomerIdentifierInput!){customerByIdentifier(identifier:$identifier){id tags defaultEmailAddress{marketingState marketingUpdatedAt} defaultPhoneNumber{marketingState marketingUpdatedAt}}}`;
export const createCustomer = `mutation SignupCustomerCreate($input:CustomerInput!){customerCreate(input:$input){customer{id} userErrors{field message}}}`;
export const updateConsent = `mutation SignupConsentUpdate($input:CustomerEmailMarketingConsentUpdateInput!){customerEmailMarketingConsentUpdate(input:$input){customer{id} userErrors{field message}}}`;
export const updateSmsConsent = `mutation SignupSmsConsentUpdate($input:CustomerSmsMarketingConsentUpdateInput!){customerSmsMarketingConsentUpdate(input:$input){customer{id} userErrors{field message}}}`;
export const addTag = `mutation SignupCustomerTag($id:ID!,$tags:[String!]!){tagsAdd(id:$id,tags:$tags){node{id} userErrors{field message}}}`;

const mutations = {
  create: [createCustomer, "customerCreate"],
  update: [updateConsent, "customerEmailMarketingConsentUpdate"],
  sms: [updateSmsConsent, "customerSmsMarketingConsentUpdate"],
  tag: [addTag, "tagsAdd"],
  unsubscribe: [updateConsent, "customerEmailMarketingConsentUpdate"],
  unsubscribe_sms: [updateSmsConsent, "customerSmsMarketingConsentUpdate"],
};

// What a queued row holds, sealed. Written only by this app.
const consentShape = { at: z.int().positive(), optin: z.string() };
const intent = z.object({
  email: z.string().min(3).max(254).optional(),
  name: z.string().min(1).max(60).optional(),
  at: z.int().positive().optional(),
  optin: z.string().optional(),
  sms: z
    .object({ phone: z.string().regex(/^\+[1-9]\d{6,14}$/), ...consentShape })
    .optional(),
});

const consentLeft = (d, shop, recipient) =>
  Boolean(
    d.one(
      "SELECT 1 FROM signup_profiles WHERE shop=? AND recipient=? AND consent IS NOT NULL LIMIT 1",
      shop,
      recipient,
    ),
  );

// Shopify's unsubscribe wins over consent given here before it. Consent
// given after it stays. The alert itself is untouched: the restock email is
// not marketing.
export function forgetConsent(d, shop, recipient, at) {
  const changed = d.run(
    "UPDATE signup_profiles SET consent=NULL,consent_at=NULL WHERE shop=? AND recipient=? AND consent IS NOT NULL AND coalesce(consent_at,created)<?",
    shop,
    recipient,
    at,
  ).changes;
  d.run(
    "DELETE FROM signup_profiles WHERE shop=? AND recipient=? AND consent IS NULL AND name IS NULL",
    shop,
    recipient,
  );
  return changed;
}

// The scope answer, cached per shop. Null: not known yet.
export function customerAccess(d, shop) {
  const row = d.one("SELECT granted FROM signup_access WHERE shop=?", shop);
  return row ? Boolean(row.granted) : null;
}
async function granted(ctx) {
  const { d, shop, g } = ctx;
  const now = Date.now();
  const known = d.one(
    "SELECT granted,checked FROM signup_access WHERE shop=?",
    shop,
  );
  if (known && known.checked > now - scopeLife && known.checked <= now)
    return Boolean(known.granted);
  let scopes;
  try {
    scopes = (await g(scopeQuery))?.currentAppInstallation?.accessScopes;
  } catch {
    // Not known this pass: do nothing rather than guess.
    return false;
  }
  if (!Array.isArray(scopes)) return false;
  const ok = scopes.some((scope) => scope?.handle === "write_customers");
  d.run(
    `INSERT INTO signup_access(shop,granted,checked) VALUES(?,?,?)
     ON CONFLICT(shop) DO UPDATE SET granted=excluded.granted,checked=excluded.checked`,
    shop,
    ok ? 1 : 0,
    now,
  );
  return ok;
}

// May this state be turned into SUBSCRIBED by the consent in `want`?
// 'held' already subscribed, 'write' yes, 'later' the buyer unsubscribed in
// Shopify after giving this consent, 'refused' a state Shopify owns.
function verdict(address, want) {
  const state = address?.marketingState;
  if (state === "SUBSCRIBED") return "held";
  // CustomerEmailAddressMarketingState is INVALID, NOT_SUBSCRIBED, PENDING,
  // SUBSCRIBED or UNSUBSCRIBED; the SMS one adds REDACTED. The time is null
  // when consent was never updated. An unsubscribe without a readable time
  // is treated as the later choice. PENDING is Shopify's own confirmation
  // in progress: only a signup that was confirmed here may complete it.
  if (!["NOT_SUBSCRIBED", "PENDING", "UNSUBSCRIBED"].includes(state))
    return "refused";
  const changed = Date.parse(address.marketingUpdatedAt);
  if (state === "UNSUBSCRIBED" && !(changed < want.at))
    return Number.isFinite(changed) ? "later" : "refused";
  if (state === "PENDING" && want.optin !== "confirmed") return "refused";
  return "write";
}
const subscribed = (want) => ({
  marketingState: "SUBSCRIBED",
  marketingOptInLevel:
    want.optin === "confirmed" ? "CONFIRMED_OPT_IN" : "SINGLE_OPT_IN",
  // Shopify refuses a time in the future, so a skewed clock is clamped.
  consentUpdatedAt: new Date(Math.min(want.at, Date.now())).toISOString(),
});
const marksOf = (value) => {
  try {
    const marks = JSON.parse(value || "{}");
    return marks && typeof marks === "object" ? marks : {};
  } catch {
    return {};
  }
};

// One step for one row: read Shopify, then at most one write. True when the
// caller should come back at once (to confirm the write by reading).
async function advance(ctx, recipient, memo) {
  const { d, v, shop, g } = ctx;
  const row = d.one(
    "SELECT state,kind,payload,customer,attempts,checks,marks,ended FROM signup_customers WHERE shop=? AND recipient=? AND state IN('queued','sending','ending')",
    shop,
    recipient,
  );
  if (!row) return false;
  let state = row.state;
  // Every change applies only to the intent that was read: the buyer may
  // withdraw (row gone or ending) or sign up again (new payload) while a
  // request is awaited.
  const set = (sql, ...values) => {
    const done = d.run(
      `UPDATE signup_customers SET ${sql},updated=? WHERE shop=? AND recipient=? AND state=? AND payload=?`,
      ...values,
      Date.now(),
      shop,
      recipient,
      state,
      row.payload,
    ).changes;
    return done === 1;
  };
  const settle = (to, customer = null) => {
    set(
      "state=?,customer=coalesce(?,customer),payload='',attempts=0,checks=0",
      to,
      customer,
    );
    return false;
  };
  const leaving =
    state === "ending" ||
    (state === "sending" && String(row.kind).startsWith("unsubscribe"));
  let payload = {};
  if (!leaving) {
    try {
      payload = intent.parse(v.open(shop, row.payload));
    } catch {
      return settle("failed");
    }
  }
  const find = async (identifier) =>
    (await g(findCustomer, { identifier }))?.customerByIdentifier ?? null;
  let found = null;
  let by = "email";
  try {
    if (leaving) found = row.customer ? await find({ id: row.customer }) : null;
    else {
      if (payload.email) found = await find({ emailAddress: payload.email });
      if (!found && payload.sms) {
        found = await find({ phoneNumber: payload.sms.phone });
        by = "phone";
      }
    }
  } catch {
    // A read that keeps failing must end. A write already sent stays
    // unconfirmed; one never sent has failed.
    if (row.attempts >= 9)
      return settle(state === "sending" ? "unconfirmed" : "failed");
    set("attempts=attempts+1");
    return false;
  }
  const email = found?.defaultEmailAddress ?? null;
  const phone = found?.defaultPhoneNumber ?? null;
  const tagged = Array.isArray(found?.tags) && found.tags.includes(customerTag);

  if (state === "sending") {
    // The earlier write: Shopify is the only witness.
    const visible = {
      create: Boolean(found),
      update: email?.marketingState === "SUBSCRIBED",
      sms: phone?.marketingState === "SUBSCRIBED",
      tag: tagged,
      unsubscribe: !found || email?.marketingState !== "SUBSCRIBED",
      unsubscribe_sms: !found || phone?.marketingState !== "SUBSCRIBED",
    }[row.kind];
    if (!visible) {
      // It may answer a moment late, so it is asked three times. The write
      // is not sent again whatever the answer.
      if (row.checks >= 2) return settle("unconfirmed", found?.id);
      set("checks=checks+1");
      return false;
    }
    const next = leaving ? "ending" : "queued";
    if (!set("state=?,attempts=0,checks=0", next)) return false;
    state = next;
  }

  const marks = marksOf(row.marks);
  let kind, variables;
  if (leaving) {
    // Mirror a withdrawal made here, for the channels this app subscribed.
    // A subscription changed in Shopify after the withdrawal is a newer
    // opt-in made elsewhere and stays.
    if (!found) return settle("ended");
    const mine = (address, stamp) =>
      address?.marketingState === "SUBSCRIBED" &&
      ((address.marketingUpdatedAt ?? null) === stamp ||
        !(Date.parse(address.marketingUpdatedAt) > row.ended));
    const unsubscribed = {
      marketingState: "UNSUBSCRIBED",
      consentUpdatedAt: new Date(
        Math.min(row.ended ?? Date.now(), Date.now()),
      ).toISOString(),
    };
    if ("email" in marks && mine(email, marks.email)) {
      kind = "unsubscribe";
      variables = {
        input: { customerId: found.id, emailMarketingConsent: unsubscribed },
      };
    } else if ("sms" in marks && mine(phone, marks.sms)) {
      kind = "unsubscribe_sms";
      variables = {
        input: { customerId: found.id, smsMarketingConsent: unsubscribed },
      };
    } else return settle("ended", found.id);
  } else {
    // A customer matched by phone has another address: its email consent is
    // not this buyer's to change.
    const wants = {
      email:
        payload.email && by === "email"
          ? { at: payload.at, optin: payload.optin }
          : null,
      sms: payload.sms ?? null,
    };
    if (!found) {
      // A refusal just now and still nobody by that address or number: the
      // input itself was refused. Final.
      if (memo.refused) return settle("failed");
      kind = "create";
      if (payload.email) marks.email = null;
      if (payload.sms) marks.sms = null;
      variables = {
        input: {
          ...(payload.email
            ? {
                email: payload.email,
                emailMarketingConsent: subscribed({
                  at: payload.at,
                  optin: payload.optin,
                }),
              }
            : {}),
          ...(payload.name ? { firstName: payload.name } : {}),
          ...(payload.sms
            ? {
                phone: payload.sms.phone,
                smsMarketingConsent: subscribed(payload.sms),
              }
            : {}),
          tags: [customerTag],
        },
      };
    } else {
      const verdicts = {};
      if (wants.email) verdicts.email = verdict(email, wants.email);
      if (wants.sms) verdicts.sms = verdict(phone, wants.sms);
      // The buyer unsubscribed in Shopify after consenting here: that wins,
      // and the consent on record here goes with it.
      if (verdicts.email === "later")
        forgetConsent(d, shop, recipient, Date.parse(email.marketingUpdatedAt));
      if (verdicts.email === "write") {
        kind = "update";
        marks.email = null;
        variables = {
          input: {
            customerId: found.id,
            emailMarketingConsent: subscribed(wants.email),
          },
        };
      } else if (verdicts.sms === "write") {
        kind = "sms";
        marks.sms = null;
        variables = {
          input: {
            customerId: found.id,
            smsMarketingConsent: subscribed(wants.sms),
          },
        };
      } else {
        const held = Object.keys(verdicts).filter(
          (channel) => verdicts[channel] === "held",
        );
        if (!held.length) return settle("skipped", found.id);
        if (!tagged) {
          kind = "tag";
          variables = { id: found.id, tags: [customerTag] };
        } else {
          // Everything is in Shopify, as read just now. Keep the time of
          // each subscription this app made, to recognise it later.
          const kept = {};
          for (const channel of held)
            if (channel in marks)
              kept[channel] =
                (channel === "email" ? email : phone).marketingUpdatedAt ??
                null;
          // The buyer withdrew while a write was in flight: undo it.
          const withdrawn = "email" in kept && !consentLeft(d, shop, recipient);
          const saved = set(
            "state=?,customer=?,marks=?,ended=?,payload='',attempts=0,checks=0",
            withdrawn ? "ending" : "done",
            found.id,
            JSON.stringify(kept),
            withdrawn ? Date.now() : null,
          );
          return saved && withdrawn;
        }
      }
    }
  }

  // Intent first. The write is sent only if this update matched the row.
  if (
    !set(
      "state='sending',kind=?,customer=?,marks=?,checks=0",
      kind,
      found?.id ?? null,
      JSON.stringify(marks),
    )
  )
    return false;
  state = "sending";
  const [mutation, field] = mutations[kind];
  let result;
  try {
    result = (await g(mutation, variables))?.[field];
  } catch {
    // Unknown outcome. The row stays 'sending' and the next pass reads.
    return false;
  }
  if (
    result?.userErrors?.length ||
    !(result?.customer?.id ?? result?.node?.id)
  ) {
    // A definite refusal: Shopify answered and nothing was written.
    if (kind !== "create") return settle("failed", found?.id);
    // customerCreate refuses an address or number that is already taken,
    // for example by a customer created since the read. Read again: an
    // existing customer is then updated instead.
    memo.refused = true;
    const back = set("state='queued',kind=NULL,marks=?", row.marks);
    state = "queued";
    return back;
  }
  return true;
}

// The worker. `enabled` is the merchant's option: with it off nothing new is
// written, but a write already sent is settled and a withdrawal is mirrored.
export async function syncCustomers(ctx, enabled) {
  const { d, shop } = ctx;
  const rows = d.all(
    `SELECT recipient FROM signup_customers WHERE shop=?
     AND (state IN('sending','ending') OR (state='queued' AND ?)) ORDER BY updated LIMIT 5`,
    shop,
    enabled ? 1 : 0,
  );
  if (!rows.length && !enabled) return;
  // Without write_customers the feature does nothing at all.
  if (!(await granted(ctx))) return;
  if (rows.length) ctx.v.audit(shop, "signup_customer_sync");
  for (const { recipient } of rows) {
    const memo = {};
    for (let step = 0; step < 6; step++)
      if (!(await advance(ctx, recipient, memo))) break;
  }
}

// What the panel shows.
export function syncView(d, shop) {
  const n = Object.fromEntries(
    d
      .all(
        "SELECT state,count(*) n FROM signup_customers WHERE shop=? GROUP BY state",
        shop,
      )
      .map((row) => [row.state, row.n]),
  );
  const of = (...states) =>
    states.reduce((sum, state) => sum + (n[state] ?? 0), 0);
  return {
    access: customerAccess(d, shop),
    synced: of("done"),
    pending: of("queued", "sending", "ending"),
    failed: of("failed", "unconfirmed"),
    skipped: of("skipped"),
    unsubscribed: of("ended"),
  };
}

// Webhooks. They only record: no Shopify request is made here.
const gid = (id) =>
  /^\d{1,24}$/.test(String(id ?? "")) ? "gid://shopify/Customer/" + id : null;
const emailEvent = z.object({
  customer_id: z.union([z.string(), z.number()]).optional(),
  email_address: z.string().max(254).nullish(),
  email_marketing_consent: z
    .object({
      state: z.string().nullish(),
      consent_updated_at: z.string().nullish(),
    })
    .nullish(),
});
// customers_email_marketing_consent/update. Only an unsubscribe matters:
// consent given here before it is forgotten, and the synced customer is
// marked as unsubscribed. An opt-in made in Shopify is not consent given to
// this app and records nothing.
export function emailConsentChanged(ctx, payload, meta) {
  const { d, shop, env } = ctx;
  const event = emailEvent.safeParse(payload);
  if (!event.success) return;
  const consent = event.data.email_marketing_consent;
  if (String(consent?.state).toLowerCase() !== "unsubscribed") return;
  const at =
    [consent.consent_updated_at, meta?.triggeredAt]
      .map((value) => Date.parse(value))
      .find(Number.isFinite) ?? Date.now();
  const people = new Set();
  const address = event.data.email_address;
  if (address?.trim()) people.add(recipientDigest(env.DATA_KEY, shop, address));
  const customer = gid(event.data.customer_id);
  if (customer)
    for (const row of d.all(
      "SELECT recipient FROM signup_customers WHERE shop=? AND customer=?",
      shop,
      customer,
    ))
      people.add(row.recipient);
  if (!people.size) return;
  ctx.v.audit(shop, "signup_consent_unsubscribed", "shopify");
  d.atomic(() => {
    for (const recipient of people) {
      forgetConsent(d, shop, recipient, at);
      // Consent given after the unsubscribe is newer and stays, with its row.
      if (consentLeft(d, shop, recipient)) continue;
      d.run(
        "UPDATE signup_customers SET state='ended',payload='',updated=? WHERE shop=? AND recipient=? AND state IN('done','queued')",
        Date.now(),
        shop,
        recipient,
      );
    }
  });
}
const smsEvent = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  sms_marketing_consent: z.object({ state: z.string().nullish() }).nullish(),
});
// customers_marketing_consent/update (SMS). The app keeps no SMS marketing
// record of its own, so only the synced customer's row changes.
export function smsConsentChanged(ctx, payload) {
  const { d, shop } = ctx;
  const event = smsEvent.safeParse(payload);
  if (!event.success) return;
  if (
    String(event.data.sms_marketing_consent?.state).toLowerCase() !==
    "unsubscribed"
  )
    return;
  const customer = gid(event.data.id);
  if (!customer) return;
  for (const row of d.all(
    "SELECT recipient,marks FROM signup_customers WHERE shop=? AND customer=? AND state='done'",
    shop,
    customer,
  )) {
    const { sms, ...rest } = marksOf(row.marks);
    if (sms === undefined) continue;
    d.run(
      "UPDATE signup_customers SET marks=?,state=?,updated=? WHERE shop=? AND recipient=? AND state='done'",
      JSON.stringify(rest),
      Object.keys(rest).length ? "done" : "ended",
      Date.now(),
      shop,
      row.recipient,
    );
  }
}

// For a feature that collects SMS MARKETING consent for a number. None does
// today: the SMS form's tick box covers one restock text, which is not
// marketing consent, so features/sms must not call this for it. The caller
// passes an E.164 number, when consent was given and "single" or
// "confirmed". Returns false when nothing was queued.
const smsKey = (env, shop, phone) =>
  "sms:" + recipientDigest(env.DATA_KEY, shop, phone);
export function queueSmsCustomer(d, v, env, shop, consent, now = Date.now()) {
  const sms = intent.shape.sms.unwrap().safeParse(consent);
  if (
    env[flag] !== "1" ||
    !sms.success ||
    !signupSettings(d, shop).save_customers
  )
    return false;
  d.run(
    `INSERT INTO signup_customers(shop,recipient,state,payload,created,updated) VALUES(?,?,'queued',?,?,?)
     ON CONFLICT(shop,recipient) DO UPDATE SET state='queued',kind=NULL,customer=NULL,attempts=0,checks=0,
       ended=NULL,payload=excluded.payload,created=excluded.created,updated=excluded.updated
     WHERE signup_customers.state NOT IN('queued','sending')`,
    shop,
    smsKey(env, shop, sms.data.phone),
    v.seal(shop, { sms: sms.data }),
    now,
    now,
  );
  return true;
}
// The same feature withdraws it: the unsubscribe is mirrored from tick.
export function endSmsCustomer(d, env, shop, phone, now = Date.now()) {
  const key = smsKey(env, shop, phone);
  d.run(
    "DELETE FROM signup_customers WHERE shop=? AND recipient=? AND state='queued'",
    shop,
    key,
  );
  return (
    d.run(
      "UPDATE signup_customers SET state='ending',ended=?,attempts=0,checks=0,updated=? WHERE shop=? AND recipient=? AND state='done' AND customer IS NOT NULL",
      now,
      now,
      shop,
      key,
    ).changes === 1
  );
}
// Erasure by phone number, for a row that has no Shopify ID yet.
export const smsRecipient = smsKey;
