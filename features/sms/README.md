# Text messaging (`features/sms`, flag `FEATURE_SMS`)

Restock alerts and preorder confirmations by SMS through Twilio's REST API
(plain `fetch`, no SDK). Parity rows 39 (text part), 65, 66 and 79.

## What it does

- **Signup.** The "Restock text alerts" theme block
  (`extensions/preorder/blocks/sms-signup.liquid`, script source
  `extensions/storefront-source/sms.js`) posts to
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
- **Delivery status.** `POST /f/sms/status/<message id>` (signature checked).
- **Quiet hours.** 09:00 to 20:00 local time in every time zone of the
  destination country (`countries.json`).
- **Metering.** `sms_ledger` holds messages, segments and cost per month and
  destination country. Prices are data: `prices.json`, overridable with
  `SMS_PRICES`. The owner sets a monthly budget; nothing is sent beyond it and
  the plan is never changed.
- **Links.** One short link per variant (never per buyer), on the app domain,
  the store's own domain (through the app proxy) or a custom domain whose
  CNAME points at the app. `sms_clicks` is a counter per link and day.

## Safety

- Intent is written to `sms_messages` before the provider request. A lost
  response leaves the row `uncertain`: it is resolved by a status callback or
  by reading Twilio's message list, and sent again only after that list shows
  the text is absent. Twilio has no idempotency key for this endpoint.
- Numbers and message bodies are sealed with the vault. `tag` columns are keyed
  digests. Logs carry fixed text only.
- Outside production only `SMS_QA_PHONE` can sign up or be texted.
- `erase.customer` removes signups and texts for `payload.customer.phone`,
  `erase.order` removes the confirmation and the queued order, and every table
  except `sms_optouts` cascades from `stores`. `expire` deletes signups after
  90 days, texts and order markers after 30 days, click counts after 400 days
  and ledger rows after 25 months.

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
each message.
