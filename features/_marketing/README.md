# Marketing integrations: Klaviyo, Omnisend, Mailchimp

Three features share this engine: `features/klaviyo`, `features/omnisend`,
`features/mailchimp` (flags `FEATURE_KLAVIYO`, `FEATURE_OMNISEND`,
`FEATURE_MAILCHIMP`, all off by default). This directory starts with `_`, so
the registry does not load it as a feature.

| File                  | What it is                                                            |
| --------------------- | --------------------------------------------------------------------- |
| `core.js`             | `marketingFeature()`: account, outbox, drain, scanner, privacy hooks  |
| `http.js`             | The only door to a provider. `setTransport()` replaces it in tests    |
| `consent.js`          | The marketing consent adapter (one function)                          |
| `panel.template.html` | The admin card, en/fr/es. `build-panels.mjs` writes each `panel.html` |
| `fixture.mjs`         | Test fixture: real app, fake Shopify, recording provider transport    |

## What every integration does

1. The **store owner** connects with an API key (`<name>Connect`). The key is
   checked against the provider, then stored sealed with the vault. It is
   never returned to a client or logged.
2. The owner chooses a list (`<name>Lists`, `<name>Save`). The list name is
   read from the provider, never taken from the request. Omnisend has no
   lists, so the choice there is a tag.
3. On every worker pass, open restock signups are walked (the whole 90-day
   life of a request, so a waitlist that predates the connection is
   covered). A signup from the last 30 days is queued for the list **only if
   the buyer has a marketing consent record** (below).
4. The outbox is drained: oldest first, at most 40 requests per shop per pass.
   Consent is checked again immediately before each request, on every
   attempt: a buyer who has withdrawn since the row was queued is deleted
   from the outbox, not sent.

All actions require the verified store owner. Staff see only that a
connection exists.

## Marketing consent (owned by the signup feature)

`consent.js` exports `marketingConsent(d, shop, recipient, channel =
"email")`. It answers from the signup feature's own record,
`signup_profiles`: a row for the buyer's `recipient` digest whose `consent`
is set, with `consent_at` as the time it was given. That row exists only
when the buyer ticked the unticked-by-default marketing box on our form
(and, where the shop requires it, opened the confirmation link first). A
withdrawal deletes the row through the signup feature's trigger on
`alerts`, so nothing else has to be checked. Anything else, including a
missing table, is "no consent". This adapter knows email only, so channel
`"sms"` is always false. SMS marketing consent exists for Klaviyo alone and
is a separate record: see "Klaviyo SMS marketing consent" below.

`consentReady(d, env)` is true when the signup feature is installed and
`FEATURE_SIGNUP=1`. The panels say so when it is not.
`features/_wiring/consent.test.mjs` drives the real signup route into the
list sync.

## Outbox guarantees

- **Intent first.** A row is written (address sealed) before any request,
  and marked `sending` before the request leaves.
- **Idempotent.** One row per consent record or event (`UNIQUE(shop,dedupe)`).
  Once `done` it is never sent again, and the hourly rescan is a no-op.
- **Consent at send time.** A `subscribe` row (and, for Klaviyo under the
  `consented` scope, an event row) is sent only while
  `marketingConsent()` still answers for the buyer. Otherwise it is deleted:
  by `drain` when the row comes due, by `<name>Retry` before anything is
  revived, and by `expire` within the hour for rows that are not due.
- **Tied to the request.** Subscribe and restock event rows carry the alert
  code. When the `alerts` row is gone (the buyer used "remove my details",
  or the product was deleted), every unsent row for it is deleted on the
  next pass, and by `expire` with the flag off.
- **Retry.** 429, 5xx and network failures back off exponentially (1 minute
  to 6 hours, or the provider's `Retry-After`), up to 8 attempts, then
  `failed`. A 4xx fails at once. A repeat after a lost answer is safe because
  every provider write is idempotent there: Klaviyo events carry `unique_id`,
  Mailchimp `PUT` and Omnisend `POST /contacts` are upserts by address.
- **Rejected key.** A 401 or 403 pauses the shop's queue without spending
  attempts, until the owner connects again.
- **Visible error state.** The dashboard card shows "Needs attention", the
  last error code, the counts waiting, synced and failed, and a "Try failed
  items again" button (`<name>Retry`).
- **Nothing about a buyer is logged.** Provider error bodies are discarded.
  Only the status code is kept.

## Privacy and retention

| Data                                   | Kept                                                             |
| -------------------------------------- | ---------------------------------------------------------------- |
| Sealed address in a queued row         | Until sent, then wiped at once                                   |
| Marker of a finished sync (no address) | 45 days, or until its restock request closes if that is later    |
| Failed or waiting rows                 | 30 days                                                          |
| Parked "Back In Stock" event           | Until the alert is sent or its request is gone, at most 100 days |
| Recorded order webhooks (Klaviyo)      | 2 days                                                           |
| Last seen ship date per shipment       | 180 days                                                         |

`erase.customer` deletes every row for the buyer's address, `erase.order`
every row for the order, uninstall and `shop/redact` cascade from `stores`
(including the stored key). `expire` enforces the table above and runs with
the flag off. Disconnecting deletes the key and all queued work.

Connecting again (a key rotation) and disconnecting keep the markers of
finished syncs, so a buyer who was synced and has since unsubscribed at the
provider is not subscribed a second time. The marker's key includes the list,
so choosing another list syncs to it normally. Known limit: an Omnisend
"list" is a free-text tag, so after switching to a different Omnisend account
with the same tag, buyers synced to the old account in the last 45 days are
not sent to the new one.

Not covered here: deleting the profile at the provider. The merchant is the
controller of their own Klaviyo, Omnisend or Mailchimp account.

## Klaviyo events

With "Send events" on, five metrics are created, each with product properties
so a merchant can build flows:

| Metric             | When                                                  | `unique_id`               |
| ------------------ | ----------------------------------------------------- | ------------------------- |
| Restock Signup     | A buyer asks for a restock alert                      | the alert code            |
| Back In Stock      | That alert has been sent                              | the alert code            |
| Preorder Placed    | `orders/paid` with a line on one of our selling plans | `placed-<order id>`       |
| Preorder Delayed   | `fulfillment_orders/rescheduled` to a later date      | `delayed-<order id>-<ms>` |
| Preorder Cancelled | `orders/cancelled` for such an order                  | `cancelled-<order id>`    |

Restock properties: `ProductName`, `VariantID`, `ProductID`, `URL`,
`ShopDomain`, `ExpectedDate`, `RemoveURL`, `SendMessage`. Order properties:
`OrderId`, `OrderName`, `ProductName`, `URL`, `ExpectedDate`, `ItemNames`,
`ItemCount`, `Items[]`, `Test`, `SendMessage`, plus `NewShipDate` and
`PreviousShipDate` on a delay. `value` is the total of the preorder lines.

**Who gets events** is a setting. `consented` (default): only buyers with a
marketing consent record become Klaviyo profiles. `all`: every buyer, for
transactional flows. Events never subscribe anyone to a list.

Other features can add events with
`queueEvent({ d, v, env }, shop, { metric, uniqueId, email, ... })` from
`features/klaviyo/events.js`, for example the cancellation engine for a
buyer's own cancellation.

## Klaviyo delivery mode

Per shop, "Who sends restock alerts and preorder messages": PreStockIt
(default) or Klaviyo. With Klaviyo, each message is handed over as an event
on the matching metric with `SendMessage: true`, `Channel`, `Subject`, `Text`
and `Html`. The merchant's flow, triggered by the metric and filtered on
`SendMessage is true`, sends it by email or SMS.

`events.js` exports the two handoff functions:

- `klaviyoChannel({ d, v, env }, shop, kind)` returns `null`, or a function
  with the signature and answers of the Resend `fetch` the built-in mailers
  already call. The mailer's own intent record, idempotency key and
  uncertain-outcome handling stay in force.
- `klaviyoSend({ d, v, env }, shop, message)` for a caller that is not built
  on the Resend request, such as SMS. It resolves to the vocabulary of
  `ctx.mail.send`.

**The mode needs a shared-file change this team does not own.** Until the
integrator makes it and sets `KLAVIYO_DELIVERY=1`, the setting is refused
(`delivery_unavailable`), because otherwise both would send. The change:

```js
// alerts.js, in tick():
await send(shop, klaviyoChannel({ d, v, env }, shop, "restock") ?? deliver, g);
// delays.js, where the delay notice is posted:
const post = klaviyoChannel({ d, v, env }, shop, "delayed") ?? send;
```

If the stored key is rejected while the mode is on, the shop falls back to
the app's own mailer, so buyers still get their alert, and the card shows the
error.

## Klaviyo SMS marketing consent (`features/klaviyo/sms.js`)

Row 77, text part. Off unless the owner ticks "Ask for SMS marketing
consent" (`smsMarketing` in `klaviyoSave`).

- **Collected** on the SMS feature's "Restock text alerts" block: a second,
  separate, unticked box with its own wording (`smsConsentText`, en/fr/es,
  version `klaviyo-sms-marketing-v1`). `sms.js` on the storefront asks
  `GET /f/klaviyo/sms/config` and posts a ticked box to
  `POST /f/klaviyo/sms/consent` after the restock text signup was accepted.
  The SMS feature's own request is unchanged.
- **Recorded** in `klaviyo_sms_consent`: keyed digest of the number, the
  number sealed, time, wording version, wording language, page locale and
  source. `klaviyo_sms_watch` holds the variant the buyer asked about.
- **Subscribed once.** The worker reads the profile
  (`smsConsentState`), sends one Bulk Subscribe job (`smsSubscribe`) and
  reads back until Klaviyo shows `SUBSCRIBED` (two days at most). A lost
  answer or a 5xx is settled by reading only. A 429 is tried again.
- **Opt-outs, both ways.** STOP at the app's own sender (`sms_optouts`,
  read by digest) queues a Bulk Unsubscribe at Klaviyo. A number Klaviyo
  reports as unsubscribed ends the record here: seen before every
  subscribe, before every event and once a day. An ended record keeps the
  digest and the reason, not the number, and the form cannot revive an
  opt-out.
- **Restock events.** When Shopify confirms the watched variant is sellable
  and Klaviyo, asked within the last ten minutes, reports the number as
  subscribed, one `Back In Stock` event goes to the phone profile with
  `Channel: "sms"`. Under Klaviyo delivery (`KLAVIYO_DELIVERY=1` and the
  shop's setting) it carries `SendMessage: true` and the SMS feature asks
  `klaviyoRestockText()` before its own send, so the buyer gets one text.
- **Privacy.** `erase.customer` removes both tables' rows for
  `payload.customer.phone`; disconnecting removes everything for the shop;
  `expire` enforces 90 days (requests), 400 days (confirmed records), 30
  days (unfinished work) and two years (opt-out digests);
  `features/_privacy/export.js` lists the records in a data request.
