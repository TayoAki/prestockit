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
   profiles:write, subscriptions:write, events:write. Omnisend key scope:
   contacts.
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
7. **Event with both email and phone.** Not sent by the app today (no
   caller passes a phone). Skip.
8. **Delivery mode** (`KLAVIYO_DELIVERY=1`): choose "Klaviyo sends", build
   a flow on "Back In Stock" filtered on `SendMessage is true` that emails
   `{{ event.Html }}`. Restock: exactly one email, from Klaviyo, none from
   the app. Revoke the key and restock another variant: the app's own
   mailer sends and the card shows the error.

## Owner decisions, not tester steps

- A buyer who unsubscribed at Klaviyo and later ticks the marketing box
  again on the storefront is subscribed again (Klaviyo's subscribe call
  lifts the suppression). That follows the newer consent. Confirm this is
  wanted.
- Consent withdrawn in the app is not pushed to the provider as an
  unsubscribe, and `customers/redact` does not delete the profile at the
  provider. The merchant is the controller of that account.
- OAuth is not implemented: all three use API keys.
