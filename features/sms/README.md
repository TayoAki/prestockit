# Text messaging (`features/sms`, flag `FEATURE_SMS`)

Restock alerts and preorder confirmations by SMS through Twilio's REST API
(plain `fetch`, no SDK). Parity rows 39 (text part), 65, 66 and 79.

## What it does

- **Signup.** The "Restock text alerts" theme block
  (`extensions/preorder/blocks/sms-signup.liquid`, script source
  `extensions/storefront-source/sms.js`, see "Storefront block" below) posts to
  `/apps/stock-options/f/sms/subscribe`. The server requires the exact consent
  version shown (`consentVersion` in `messages.js`), a full E.164 number and a
  priced destination country. The answer is the same for a new, repeated or
  opted-out number.
- **Restock alert.** The worker nominates signups from the cached stock,
  confirms with Shopify (`confirmAvailability`, the query the email path uses),
  then sends one text in the buyer's language.
- **Preorder confirmation.** `orders/paid` stores only the order ID. The worker
  reads the order and texts only when a line carries one of this app's selling
  plans and the customer's Shopify SMS consent for that number is `SUBSCRIBED`.
  A restock signup does not count as consent for order texts.
- **Order texts with the confirmation email on.** With `FEATURE_ORDER_MAIL=1`
  as well (`order-texts.js`, wording in `order-messages.js`), and the same
  "confirm" switch of the merchant:
  - the confirmation carries the ship date of the order's selling plans (one
    date, or "first - last") and a short link `/f/sms/c/<16 characters>` to
    the buyer's "Manage or cancel your preorder" page. The link is per order,
    is resolved by the cancellation feature at each visit and is left out when
    that feature is off;
  - `orders/create` queues an order that is not paid at checkout, after the
    two minute settling wait the confirmation email uses. `orders/paid`
    makes it due at once. Still one text per order;
  - a delay notice is texted once, after the built-in delay email for that
    notice was accepted (`delays.state='accepted'`), with the new date and
    the same link. Only notices raised after the settings were last saved,
    and never one that a newer date replaced, whose date has passed, or that
    waited more than a day.

  Every rule of the confirmation applies unchanged: Shopify SMS consent for
  the order's customer, the opt-out list, priced countries, quiet hours, the
  monthly budget, an intent row before the request, the ledger. A delay text
  is a `sms_messages` row of kind `confirm` with `ref = 'delay:<notice key>'`,
  so the one-confirmation index also makes it one per notice. With
  `FEATURE_ORDER_MAIL` off none of this exists and the texts are as before.

- **Opt-out.** `POST /f/sms/inbound` (Twilio signature checked) handles STOP,
  START and HELP in English, French and Spanish. The sender is shared by every
  store, so an opt-out is global: `sms_optouts` keeps a keyed digest only.
  START lifts an opt-out once per inbound message: the signed message ID is
  recorded (a `start:` row in `sms_optouts`, keyed digest only), so a replayed copy of an old
  START cannot undo a later STOP.
- **Delivery status.** `POST /f/sms/status/<message id>` (signature checked).
- **Segments.** `countSegments` packs a text the way carriers do: 160
  septets (GSM-7) or 70 UTF-16 units (UCS-2) for a single text, 153 or 67
  per part otherwise, and a two-septet character or an emoji is never split
  across two parts.
- **Quiet hours.** 09:00 to 20:00 local time in every time zone of the
  destination country (`countries.json`).
- **Metering.** `sms_ledger` holds messages, segments and cost per month and
  destination country. A text is billed on the app's own segment estimate when
  it is accepted, then corrected to the provider's count: Twilio's create
  response has no count for a Messaging Service and its status callbacks carry
  none, so the worker reads the message resource (`num_segments`) once a
  callback reports it sent, or a minute after the send, and retries every five
  minutes for up to a day (`sms_messages.counted`). Prices are data: `prices.json`, overridable with
  `SMS_PRICES`. The owner sets a monthly budget; nothing is sent beyond it and
  the plan is never changed.
- **Billing through Shopify.** Only with `FEATURE_PLANS=1` and a flat
  `sms_segment` usage meter on the merchant's subscription (`usage.js`).
  The app is on Shopify App Pricing: usage is billed by App Events, and the
  Billing API's usage records and capped amounts do not exist there, so this
  reuses the plans feature's charge ledger and transport
  (`recordBatch` in `../plans/meter.js`, delivered by the plans worker).
  Saving the settings accepts the meter's price (`sms_settings.bill_micros`,
  `bill_at`). Once a text's segment count is final it gets one verdict in
  `sms_messages.bill`: the idempotency key of the batch it is in, or `-` and
  why it is not billed (`consent`, `period`, `unproven`, `price`, `cap`,
  `no_meter`, `trial`, `cycle`, `stale`, `unverified`). A verdict never
  changes. A batch is one usage event whose quantity is its segments, at most
  one batch per ten minutes and 200 texts. While texts are billed, sending
  also stops when the budget is reached within the billing cycle or when the
  owner's usage cap (plan card) would be exceeded, and the panel says which.
  Without the meter, or with plans off, nothing of this runs.
- **Links.** One short link per variant (never per buyer), on the app domain,
  the store's own domain (through the app proxy) or a custom domain whose
  CNAME points at the app. `sms_clicks` is a counter per link and day.

## Safety

- Intent is written to `sms_messages` before the provider request. A lost
  response leaves the row `uncertain`: it is resolved by a status callback or
  by reading Twilio's message list, and sent again only after that list shows
  the text is absent. Twilio has no idempotency key for this endpoint. The
  list is read by recipient only (`To`, 200 per page, up to 5 pages) with no
  date filter: a queued text has no `date_sent`, and a filter that hid it
  would cause a second send. A number with more than 1,000 messages in the
  account cannot be proven absent, so its uncertain text ends as failed
  instead of being repeated.
- Each storefront route has its own rate limit per shop (`proxyLimits` in
  `index.js`): 60 signups a minute, 1,200 `/config` reads (cacheable for 60
  seconds) and 1,200 link redirects.
- Numbers and message bodies are sealed with the vault. `tag` columns are keyed
  digests. Logs carry fixed text only.
- Outside production only `SMS_QA_PHONE` can sign up or be texted.
- `erase.customer` removes signups and texts for `payload.customer.phone`,
  `erase.order` removes the confirmation, the queued order, the order's cancel
  link, its delay notice rows and their texts, and every table
  except `sms_optouts` cascades from `stores`. `expire` deletes signups after
  90 days, texts, order markers and delay notice rows after 30 days, click
  counts and cancel links after 400 days and ledger rows after 25 months.
- A cancel link is per buyer, so its visits are not counted and its code is
  95 bits. The row holds the order ID only. It answers 404 while
  `FEATURE_ORDER_MAIL` or the cancellation feature is off.

## Storefront block

The block is `extensions/preorder/blocks/sms-signup.liquid`, with
`assets/sms.css` and the script source `extensions/storefront-source/sms.js`
(built to `assets/sms.js` by `build.mjs`, budget `sms` in `budget.mjs`). A
merchant adds "Restock text alerts" to the product template in the theme
editor. It shows a phone field, the consent wording with an unticked box, and
a link to the store's privacy policy.

The script is optional and no block schema loads it. On a product with a
sold-out variant the block prints a short loader that asks
`/f/sms/config` once per page. Only when the answer says the store has text
messages on, with the consent version the page shows, does it request
`sms.js`. With `FEATURE_SMS` off the route does not exist, the form stays
hidden and the script is never fetched, so the block may sit in a theme before
the flag goes on.

The consent wording exists in English, French and Spanish, the three
languages the server records consent in. Every other storefront language
shows the English wording.

Not verified: the block in a real theme (JSDOM only, `ui.test.mjs`), and the
build by the Shopify CLI.

## Environment

| Variable                                                                  | Meaning                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `FEATURE_SMS=1`                                                           | Turns the feature on                                                       |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID` | Provider credentials                                                       |
| `SMS_QA_PHONE`                                                            | The only number that can be texted outside production                      |
| `SMS_PRICES`                                                              | Optional JSON, country to US dollars per segment, `null` removes a country |
| `SMS_HELP_CONTACT`                                                        | Optional support address or URL in the HELP reply                          |
| `SMS_HELP_REPLY=0`                                                        | Optional. Leave HELP replies to Twilio                                     |

In the Twilio Messaging Service set the inbound request URL to
`<APP_URL>/f/sms/inbound` (HTTP POST). The status callback URL is sent with
each message. Tester steps for a real account are in
`docs/verification/sms.md`.
