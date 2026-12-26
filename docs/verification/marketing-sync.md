# Verification: Klaviyo, Omnisend, Mailchimp

What could not be proven without provider accounts. Most important first.

Checked against the public documentation on 2026-12-26:

- **Klaviyo**, revision `2026-10-15` (the revision the reference pages
  cover): Create Event, Bulk Subscribe Profiles, Get Lists, Get List, Get
  Accounts, rate limits. Header names, bodies, scopes, `unique_id`
  de-duplication, the 10-per-page list size and `links.next` match the
  code. The subscribe call removes an existing unsubscribe or suppression
  (documented), which is why it is sent once per consent record.
- **Omnisend**, version `2026-03-15`: base URL `https://api.omnisend.com/api`,
  `Authorization: Omnisend-API-Key <key>`, required `Omnisend-Version`
  header, `POST /contacts` as an upsert by email (201 created, 200 updated),
  `identifiers[].channels.email.status` with `statusChangedAt`,
  `identifiers[].consent { createdAt, source }`, `tags`, and
  `GET /contacts?limit=1` (limit 1 to 250). Corrected: a 429 states the wait
  as `retryAfter` (seconds) in the body, not in a header; the app now reads
  it.
- **Mailchimp** Marketing API 3.0: `PUT /lists/{id}/members/{md5 of the
lower-case address}` with `email_address`, `status_if_new`,
  `timestamp_opt` and `tags` (all documented for PUT), `GET /` with
  `account_name`.

## Setup

A staging deployment with `FEATURE_SIGNUP=1` (consent is recorded there) and
the provider's flag on. One test account per provider, each with one list
(Klaviyo), one audience (Mailchimp) and a tag name (Omnisend). Two test
addresses you control: A will give marketing consent, B will not.

## Steps, for each provider

1. **Connect.** As the store owner paste an API key, expect "connected" and
   the account name (Klaviyo, Mailchimp). A wrong key must show "invalid
   key". Klaviyo key scopes: accounts:read, lists:read, lists:write,
   profiles:write, subscriptions:write, events:write (and profiles:read for
   SMS marketing consent, steps 9 to 16). Omnisend key scope: contacts.
   - Mailchimp only: the app calls `https://<dc>.api.mailchimp.com/3.0`
     with HTTP Basic authentication, where `<dc>` is the suffix of the key.
     The current reference pages show `https://api.mailchimp.com/3.0` with a
     bearer header instead. If connecting fails with a valid key, report it:
     the base URL and header are one line each in
     `features/mailchimp/index.js`.
2. **Only consent is synced.** Sign up for a restock alert on the
   storefront with A (tick the marketing box) and with B (leave it
   unticked). After two worker passes A is a subscribed member of the
   chosen list or carries the chosen tag, and B does not exist at the
   provider. In Klaviyo, B must not appear as a profile either while "Who
   gets events" is "consenting buyers only".
3. **No re-subscribe.** Unsubscribe A at the provider. Wait an hour (the
   signup rescan) and confirm A stays unsubscribed. Then disconnect and
   connect again with the same key and the same list: A still stays
   unsubscribed.
   - Mailchimp: this relies on `status_if_new` leaving an existing member
     untouched. The documentation implies it and does not state it.
   - Omnisend: the documentation does not say whether `POST /contacts`
     with `status: subscribed` re-subscribes a contact who unsubscribed.
     The app sends it once per consent record, so step 3 shows the answer.
     Also note Omnisend's `sendWelcomeMessage` defaults to true: a welcome
     workflow, if enabled, fires for a new contact.
4. **Withdrawal stops the sync.** With a third address C: sign up with
   consent while the provider key is revoked (so the row waits), use
   "remove my details" from the alert email, restore the key, press "Try
   failed items again". C must not appear at the provider.
5. **Throttling.** Not forceable by hand. Watch the dashboard card during a
   bulk test (100 signups): "Needs attention" may appear with `http_429`
   and must clear by itself.

## Klaviyo only

6. **Events.** With "Send events" on, a consenting signup produces a
   "Restock Signup" metric with `ProductName`, `VariantID`, `URL`,
   `RemoveURL`; restocking produces "Back In Stock" once. Place, delay
   (move the fulfillment date later) and cancel a paid preorder: "Preorder
   Placed", "Preorder Delayed", "Preorder Cancelled", each once. Send the
   same order's webhook again from the Partner Dashboard: no second event
   (`unique_id`).
7. **Event with both email and phone.** Not sent by the app today. The SMS
   restock event carries a phone alone: steps 9 to 16.
8. **Delivery mode** (`KLAVIYO_DELIVERY=1`): choose "Klaviyo sends", build
   a flow on "Back In Stock" filtered on `SendMessage is true` that emails
   `{{ event.Html }}`. Restock: exactly one email, from Klaviyo, none from
   the app. Revoke the key and restock another variant: the app's own
   mailer sends and the card shows the error.

## Klaviyo SMS marketing consent (row 77, `features/klaviyo/sms.js`)

Never run against a Klaviyo account. Checked against Klaviyo's public
reference on 2026-12-26, revision `2026-10-15`: Bulk Subscribe Profiles
(`POST /api/profile-subscription-bulk-create-jobs`, 202, optional list
relationship, `custom_source`, `historical_import` required for
`consented_at`), Bulk Unsubscribe Profiles
(`POST /api/profile-subscription-bulk-delete-jobs`, 202, no list means the
whole account), Get Profiles (`filter`, `additional-fields[profile]=subscriptions`,
scope `profiles:read`, `subscriptions.sms.marketing.consent`) and the guide
"Collect email and SMS consent via API". The reference pages show the
`subscriptions` object only in examples; the nested fields are in Klaviyo's
OpenAPI file, which was not read. So these are **unverified** until the
steps below pass:

- the exact filter text `equals(phone_number,"+15005550006")` (the page
  shows `equals` with a string, not a phone example);
- `subscriptions.sms.marketing.consent: "UNSUBSCRIBED"` in the unsubscribe
  body (the page shows `subscriptions` as an empty object);
- a profile created from a phone number alone, with no email address;
- the consent values read back (`SUBSCRIBED`, `UNSUBSCRIBED`,
  `NEVER_SUBSCRIBED`).

What the app does: with the owner's "SMS marketing consent" setting on, the
Restock text alerts block shows a second, separate, unticked box. A ticked
box is recorded (time, wording version `klaviyo-sms-marketing-v1`, wording
language, source `restock_text_block`, number sealed). The worker reads the
profile, subscribes the number once, and reads it back until Klaviyo shows
it subscribed (two days at most). A restock is then handed over as a `Back
In Stock` event on the phone profile with `Channel: "sms"`.

### Setup

- Staging with `FEATURE_KLAVIYO=1`, `FEATURE_SMS=1` (the form belongs to
  the SMS feature, so Twilio must be set up as in `sms.md`) and
  `SMS_QA_PHONE` set to a phone you hold: outside production no other
  number is recorded.
- A Klaviyo account with SMS enabled and a sending number that covers the
  QA phone's country. A private key with the scopes of step 1 **plus
  `profiles:read`**.
- The "Restock text alerts" block on the product template, on a variant
  that is sold out.
- In the dashboard, as the store owner: text messages on, Klaviyo
  connected, "Ask for SMS marketing consent" ticked, saved (Pro plan when
  `FEATURE_PLANS=1`).

### Steps

9. **Key scope and read-back.** Connect once with a key that lacks
   `profiles:read`, tick the box on the storefront and submit: within two
   worker passes the card must say the key cannot read profiles, the email
   sync must keep working, and no profile may appear in Klaviyo. Connect
   with the full key: the error clears on the next pass. A card error
   `http_400` here instead means the filter text is wrong: report it (one
   line in `smsConsentState`, `features/klaviyo/api.js`).
10. **The box.** On the sold-out variant the form shows two boxes, both
    unticked on every load. The second one names the store, says recurring
    marketing texts, "not a condition of purchase", frequency, rates, STOP
    and HELP, and links the store's terms and privacy policy. Check it in
    English, French and Spanish. Untick the setting in the dashboard: after
    a minute the second box is gone and the form still works. Submit with
    only the first box ticked: the restock text signup works and nothing
    reaches Klaviyo.
11. **Subscribe once.** Tick both boxes and submit. Within about two
    minutes Klaviyo shows one profile with that number, SMS marketing
    "Subscribed", source "PreStockIt restock text signup", and the card
    shows "Subscribed: 1". Submit the form again: no second subscription
    job (Klaviyo's profile timeline shows one consent event).
12. **Double opt-in.** Turn on SMS double opt-in for the chosen list (or
    the account default when no list is chosen). With a number that has no
    profile yet, tick both boxes: Klaviyo texts a confirmation request, the
    card shows "Waiting for Klaviyo: 1", and a restock produces no event.
    Reply to confirm: within the read-back interval (a minute at first,
    doubling to six hours) the card shows "Subscribed" and the event goes.
    Do not reply for a second number: after two days the record shows as
    "Ended" and nothing was sent.
13. **Restock event.** Restock the variant in Shopify. Expect one "Back In
    Stock" event on the phone profile with `ProductName`, `VariantID`,
    `URL`, `Channel: sms`, `SendMessage: false`. Build a flow on "Back In
    Stock" filtered on `Channel equals sms` that sends an SMS: exactly one
    text from Klaviyo. The app's own restock text (Twilio) also arrives:
    with "PreStockIt" as the sender of messages, the Klaviyo event is a
    flow trigger in addition, as for email.
14. **Klaviyo sends** (`KLAVIYO_DELIVERY=1`, "Klaviyo" chosen as the
    sender). Sign up with both boxes on another sold-out variant and
    restock it: exactly one text, from Klaviyo, with `SendMessage: true` on
    the event, and none from Twilio (the dashboard's text usage does not
    grow). Then revoke the Klaviyo key and repeat with a third variant: the
    app's own text arrives instead.
15. **STOP at Klaviyo.** Reply STOP to the Klaviyo sending number. Sign up
    again with both boxes for another variant and restock it: no event, no
    subscribe job, the card shows "Ended: 1", and the profile stays
    unsubscribed. Without a new signup the same is found by the daily
    check: the record ends within 24 hours of the STOP.
16. **STOP at the app's sender.** With a subscribed number, text STOP to
    the app's own (Twilio) sender. Within two worker passes the Klaviyo
    profile shows SMS marketing "Unsubscribed" and email consent, if the
    profile has any, is unchanged. Ticking the box again on the storefront
    must not subscribe it again.

Not forceable by hand: a lost answer to the subscribe request. The app then
only reads the profile and never subscribes a second time (tested with a
stand-in).

Not supported, report if the account uses them: Klaviyo age-gating
(`age_gated_date_of_birth` is not collected, so Klaviyo answers 400 and the
record ends with `http_400` on the card), and numbers in a country the
sending number does not cover (Klaviyo ignores the number and answers
`X-Klaviyo-Partial-Failure`; the record stays "Waiting for Klaviyo" and
ends after two days).

## Owner decisions, not tester steps

- **SMS consent wording.** The wording in `smsConsentText`
  (`features/klaviyo/sms.js`) follows the usual carrier disclosure list
  (program, recurring automated marketing, not a condition of purchase,
  frequency, rates, STOP, HELP, terms and privacy links). It was not
  reviewed by a lawyer. Have it reviewed for the countries you sell to
  before the setting is offered to merchants. A change of wording needs a
  new version string in the same file and in the block.
- **A typed number is not proof of ownership.** Anybody can type a number
  and tick the box. Recommend SMS double opt-in in Klaviyo (step 12). An
  opt-out is never undone from the form.
- **STOP to the store's Klaviyo number** ends the marketing record. It does
  not opt the number out of the app's own single restock text, which is a
  separate consent and a separate sender. STOP to the app's sender does
  both.
- **Retention.** A confirmed consent record with its sealed number is kept
  for 400 days, a restock request for 90 days, and the keyed digest of a
  number that opted out for two years. `customers/redact` deletes all of
  them for the customer's number. The profile at Klaviyo is the merchant's.
- **Plan.** Switching the setting on needs the `klaviyo_delivery`
  capability (Pro), like "Klaviyo sends".

- A buyer who unsubscribed at Klaviyo and later ticks the marketing box
  again on the storefront is subscribed again (Klaviyo's subscribe call
  lifts the suppression). That follows the newer consent. Confirm this is
  wanted.
- Consent withdrawn in the app is not pushed to the provider as an
  unsubscribe, and `customers/redact` does not delete the profile at the
  provider. The merchant is the controller of that account.
- OAuth is not implemented: all three use API keys.
