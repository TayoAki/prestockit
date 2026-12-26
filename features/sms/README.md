# Text messaging (`features/sms`, flag `FEATURE_SMS`)

Restock alerts and preorder confirmations by SMS through Twilio's REST API
(plain `fetch`, no SDK). Parity rows 39 (text part), 65, 66 and 79.

## What it does

- **Signup.** The "Restock text alerts" theme block
  (`storefront/sms-signup.liquid`, script source `storefront/sms.js`; **not in
  the extension yet**, see "Storefront block" below) posts to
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
  `erase.order` removes the confirmation and the queued order, and every table
  except `sms_optouts` cascades from `stores`. `expire` deletes signups after
  90 days, texts and order markers after 30 days, click counts after 400 days
  and ledger rows after 25 months.

## Storefront block

The block, its style sheet and its script source are in
`features/sms/storefront/`, **outside the theme extension, so buyers cannot
sign up for texts yet.** Each storefront script has its
own size budget, and the scripts together have a documented total, in
`extensions/storefront-source/budget.mjs` (the earlier single 10,000 byte
total was replaced when the signup options were split into `signup.js`).
`sms.js` builds to about 1,073 compressed bytes with that build's options and
has no budget yet. Theme blocks also cannot follow `FEATURE_SMS`, so the block
must not be published before the flag is on.

To ship it, the integrator and the storefront team need to:

1. move `storefront/sms-signup.liquid` to `extensions/preorder/blocks/`,
   `storefront/sms.css` to `extensions/preorder/assets/` and
   `storefront/sms.js` to `extensions/storefront-source/`;
2. give `sms` a budget in `budget.mjs`, update the totals there and say why
   in its comment (the block loads its own script, only on pages that carry
   the block), then run `build.mjs` and commit
   `extensions/preorder/assets/sms.js`;
3. point the three paths in `sms.test.mjs` and `ui.test.mjs` at the new
   locations.

`sms.test.mjs` fails if the block is in the extension without a built script
inside the budget.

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
