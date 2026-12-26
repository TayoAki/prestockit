# PreStockIt: buyer data, retention, consent and erasure

Written 2026-12-26 from the code in this repository (`db.js`, `alerts.js`, `mail.js`,
`delays.js`, `order-tags.js`, `tag-inbox.js`, `privacy-export.mjs`, `feature-kit.js`).
It describes what the software does. It is written for merchants, their data protection
officers and App Review. The contract texts a merchant accepts in the app (Terms of
Service, Privacy Policy, Data Processing Agreement) are in `agreement.js`. Where this
document and those texts differ, the accepted texts govern and this document must be
corrected.

This is technical documentation, not legal advice. Section 9 lists what the operator
still has to complete before it is published to merchants.

## 1. Roles

| Role          | Who              | For what                                                                                      |
| ------------- | ---------------- | --------------------------------------------------------------------------------------------- |
| Controller    | The merchant     | Decides to offer pre-orders and stock alerts, and to whom                                     |
| Processor     | The app operator | Processes buyer data only to provide those two functions, on the merchant's instructions      |
| Sub-processor | Railway          | Hosts the application, its database and backups                                               |
| Sub-processor | Resend           | Delivers the emails. Receives the recipient address and the message content                   |
| Platform      | Shopify          | Store, checkout, orders, payment and refunds, under the merchant's own agreement with Shopify |

The app has no advertising, analytics or tracking component. It sets no cookie and uses
no browser storage for buyers. Buyer data is never used across stores: every record is
bound to one shop.

## 2. What is stored about buyers

"Sealed" means encrypted with AES-256-GCM under a key held outside the database, with
the shop domain bound into the ciphertext so a record cannot be opened in another shop's
context. "Keyed hash" means an HMAC under the same secret: it lets the app find a record
again without storing the value, and it cannot be reversed or matched across shops.

### 2.1 Back-in-stock alerts

Collected on the storefront when a buyer enters an email address and presses the alert
button on a sold-out variant.

| Data                                                                                           | Form at rest        | Why                                                                                                                    | Kept for                                |
| ---------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Email address                                                                                  | Sealed              | To send the one alert that was asked for                                                                               | See below                               |
| Lookup value of the email                                                                      | Keyed hash per shop | To spot a duplicate signup, to honour erasure and access requests, and to stop sending to an address that just bounced | Same as the alert                       |
| Shop, variant, signup time                                                                     | Plain               | To match the request to that variant's stock                                                                           | Same as the alert                       |
| Language of the page (en, fr, es)                                                              | Plain               | To send the alert in the buyer's language                                                                              | Same as the alert                       |
| Wanted quantity, 1 to 10, only if the merchant turned the question on                          | Plain               | Demand planning for the merchant. Never used to reserve stock                                                          | Deleted when the alert is sent or fails |
| Withdrawal code                                                                                | Only its hash       | Lets the buyer withdraw from the product page without an account                                                       | Same as the alert                       |
| Delivery state, attempt count, provider event times (accepted, delivered, bounced, complained) | Plain, no address   | Retry safely, never send twice, show the merchant delivery health                                                      | Same as the alert                       |
| Message waiting for a retry                                                                    | Sealed              | A retry must send the identical message                                                                                | At most 23 hours, then discarded        |

Retention of an alert record (`expireRecords` in `db.js`, `cleanMail` in `mail.js`):

- **Not yet sent:** deleted 90 days after signup. The buyer is not emailed after that.
- **Sent:** deleted 30 days after the email was accepted for delivery.
- **Failed for good:** the sealed address is blanked at once and the remaining row is
  deleted 30 days after the final failure.
- **Withdrawn by the buyer, deleted by the merchant, or erased by Shopify:** deleted
  immediately. Only a per-day count of withdrawals is kept, for 30 days, with nothing
  about who withdrew.

What is **not** stored: name, postal address, phone number, IP address, device or
browser data, customer account ID, purchase history.

### 2.2 Pre-orders

The buyer checks out in Shopify. The app receives no card data and stores no buyer
name, address, phone number or email for an order.

| Data                                                                              | Form at rest                                                                    | Why                                                  | Kept for                                                                               |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Order ID and number of pre-order units                                            | Plain                                                                           | The merchant's pre-order report                      | 30 days after it was cached, then re-read from Shopify if still needed                 |
| Fulfillment order reference and new date, when a merchant reschedules a pre-order | Sealed                                                                          | To prepare the shipping-delay email Shopify requires | Blanked when the email is accepted or abandoned, row deleted after 30 days             |
| Order reference for the delay email                                               | Keyed hash, plus a sealed order ID                                              | To answer access and erasure requests for that order | Deleted with the delay record, 30 days                                                 |
| Order email address                                                               | **Not stored.** Read from Shopify at the moment of sending and passed to Resend | To address the delay email                           | Not kept. Only a hash of the message body is stored, to make sure a retry is identical |
| Order tag job, only if the merchant turned order tagging on                       | Keyed hash of the order, sealed order ID while queued                           | To add the merchant's "preorder" tag to a paid order | Queue entry 1 day, outcome 30 days                                                     |

### 2.3 Buyer cancellation and the pre-order confirmation

With `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1` buyers get the link
**Manage or cancel your preorder** in the confirmation email, in delay emails and on
the order status page. It lets a buyer cancel pre-order items and be refunded without the merchant
(`features/cancellation/`, `features/order-mail/`, `extensions/prestockit-account/`).
Refunds are issued by Shopify to the original payment method. The app never sees or
stores payment details, and stores no buyer name, postal address or phone number.

| Data                                                                                                                                                                                                                                                                                | Form at rest                                                                                | Why                                                                                                                              | Kept for                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manage link: one random value per order, with the shop and the numeric order ID it belongs to (`cancellation_links`). The link itself is the random value and a signature. It carries no shop, order ID, name or email                                                              | Plain. Not personal on its own                                                              | Proves the request comes from someone holding that order's link                                                                  | 400 days after the link was last issued (each email or order status view renews it). Deleted on erasure of the order                                                   |
| The order, read from Shopify when the page is opened and again when the buyer confirms: lines, quantities, ship date, amounts, cancelled or fulfilled state                                                                                                                         | Not stored beyond the record below                                                          | To show the pre-order lines, ship date and refund amount, and to check the items have not been fulfilled                         | Not kept                                                                                                                                                               |
| Customer account session token on the order status page, and the customer ID of the order (`Order.customer.id`)                                                                                                                                                                     | **Not stored.** Verified and compared in memory                                             | To confirm the order belongs to the signed-in buyer before anything is shown or cancelled                                        | Not kept                                                                                                                                                               |
| Cancellation record (`cancellation_requests`), one per order: numeric order ID, where the request came from (link or account), which line items and quantities, each step sent to Shopify and its outcome, the Shopify job and refund references, refund amount and currency, times | Plain, except the **order number, which is sealed**                                         | So one cancellation is carried out exactly once, even if an answer from Shopify is lost, and so the merchant can see it happened | 180 days after it finished, and never longer than 400 days from creation. Deleted on erasure of the order                                                              |
| Merchant notice about a buyer cancellation: sent to the shop's contact email with the order number and refund amount                                                                                                                                                                | Only a delivery record without address, subject or body (`feature_mail`)                    | To tell the merchant afterwards. There is no approval step                                                                       | 30 days                                                                                                                                                                |
| Confirmation email job (`order_mail_jobs`): keyed hashes of the order ID and customer ID, a sealed order ID and, once composed, the sealed message (the buyer's email address, order number, item titles, amounts, manage link)                                                     | Keyed hashes. Order ID and message **sealed**                                               | To send one confirmation per order and repeat an unconfirmed submission with the identical content                               | Sealed content is cleared when the message is accepted, refused or abandoned (at most about two days). The row, then only hashes and a state, is deleted after 30 days |
| Order email address for the confirmation                                                                                                                                                                                                                                            | Read from Shopify when the message is composed. Stored only inside the sealed message above | To address the confirmation                                                                                                      | As the sealed message                                                                                                                                                  |

`customers/redact` deletes the link and the cancellation record of every order named in
`orders_to_redact`, and blanks the confirmation job of those orders and of that customer
(its hashes stay until the 30-day deletion so a late event cannot queue the order
again). Uninstall and `shop/redact` delete everything with the shop. All of this also
runs while the feature flags are off. Nothing about a buyer or an order is written to
the logs by these modules.

### 2.4 Privacy requests

| Data                                                                                                                 | Form at rest | Why                                    | Kept for                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| A `customers/data_request` from Shopify: request ID, customer ID, customer email, the order IDs named in the request | Sealed       | To produce the export for the merchant | While the request is open, then 30 days after the operator records that the export was handed to the verified merchant |

### 2.5 Merchants and staff

Not buyer data, listed for completeness: the shop domain, sealed Shopify access tokens,
the store owner's Shopify user ID with the accepted document version and time (sealed),
app settings and email designs. All of it is deleted on uninstall.

### 2.6 Logs

Application logs contain fixed text and error class names only. They do not contain
email addresses, names, order numbers or request payloads. Each access to personal data
writes one audit line with the purpose (for example `restock_delivery`,
`shipment_recipient`, `customer_redaction`, `privacy_export`), a keyed hash of the shop
and of the actor, and the time. The audit line contains no buyer data.

## 3. Emails sent to buyers

| Email                  | Trigger                                                      | Legal nature                                    | Recipient address comes from |
| ---------------------- | ------------------------------------------------------------ | ----------------------------------------------- | ---------------------------- |
| Back-in-stock alert    | The variant the buyer asked about is back in stock           | Requested by the buyer, one message per request | The signup                   |
| Pre-order confirmation | A pre-order is paid                                          | Transactional                                   | The Shopify order            |
| Shipping-delay notice  | The merchant moves a pre-order's fulfillment to a later date | Transactional, required by Shopify              | The Shopify order            |

No other email is sent to buyers. Outside production, mail can only be delivered to the
operator's test inbox. Resend receives the recipient address and the content of each
message and keeps its own delivery logs under its own retention policy.

## 4. Consent and lawful basis

**Stock alerts.** The buyer types an address into a field labelled "Email for one
restock alert" and presses the button. The text beside it says there is no charge and
that it does not reserve stock. That single action is the request. The app:

- sends **one** email per request, for that variant, and nothing else;
- never adds the address to a newsletter, an audience or a marketing tool, and offers
  the merchant no export of addresses (the waitlist export omits contact details);
- records the time of the request, which is the evidence of it;
- gives the buyer two ways out without contacting anyone: a private withdrawal code
  shown at signup that works on the product page, and a "Delete my stock alert" link in
  the alert email.

For merchants subject to the GDPR the usual basis is the buyer's request (Art. 6(1)(b)
or consent under Art. 6(1)(a), depending on the merchant's own assessment). The
merchant should mention stock alerts in its privacy policy. A merchant's own free-text
note next to the field is shown as written and must not turn the signup into a
marketing opt-in.

**Double opt-in.** Signup is currently single opt-in: no confirmation email is sent
before the address is stored. Merchants in Germany and other markets where confirmed
opt-in is expected for email should know this before enabling alerts. A confirmed
opt-in mode is planned (finish-plan workstream SIGN) and is not part of this document
until it ships.

**Pre-order emails.** The confirmation and the delay notice are transactional messages
about a purchase the buyer made. They contain no promotion. They do not depend on
marketing consent and do not change the buyer's marketing status in Shopify.

**Cancellation.** The buyer starts it. No consent is collected because the app acts on
the buyer's explicit instruction to cancel their own order.

## 5. Retention summary

The worker deletes expired records for every installed shop on its first pass after
start and then about once an hour, including for shops that have not accepted the
current terms and for features that are switched off.

| Record                                                                     | Deleted after                                                      |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Pending stock alert                                                        | 90 days from signup                                                |
| Sent stock alert                                                           | 30 days from sending                                               |
| Failed stock alert                                                         | Address at once, row 30 days after the final failure               |
| Sealed message awaiting retry                                              | 23 hours                                                           |
| Cached pre-order order (ID and units)                                      | 30 days                                                            |
| Delay notice record                                                        | 30 days. Sealed fulfillment reference removed when processing ends |
| Order tag queue entry / outcome                                            | 1 day / 30 days                                                    |
| Daily withdrawal counter                                                   | 30 days                                                            |
| Inventory webhook receipts (no buyer data)                                 | 7 days                                                             |
| Email idempotency records of feature modules (no address, subject or body) | 30 days                                                            |
| Privacy request payload                                                    | 30 days after verified handoff to the merchant                     |
| Everything of a shop                                                       | On uninstall or `shop/redact`                                      |

Backups: the hosting provider's daily snapshots rotate after six days. Before a backup
is restored into service, erasures received since it was taken are applied again.

## 6. Erasure

| Trigger                                                       | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Buyer uses the withdrawal code or the link in the alert email | That alert, its sealed address, language, quantity and delivery records are deleted at once                                                                                                                                                                                                                                                                                                                                                                                              |
| Merchant deletes a signup under Restock requests              | Same, for the chosen signup                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Shopify `customers/redact`                                    | Alerts matching the customer's email (by keyed hash) are deleted. Stored privacy requests for that customer are deleted. For each order in `orders_to_redact`: the cached order, its delay notices and its order-tag records are deleted, and a short-lived marker (a keyed hash, at most about a day) stops in-flight work for that order from recreating them. Feature modules' `erase.customer` and `erase.order` hooks then delete their own records, including cancellation records |
| Shopify `shop/redact`, or uninstall                           | The shop row is deleted and every table cascades from it: alerts, orders, delay records, mail records, settings, tokens. Feature modules' `erase.shop` hooks run for anything without that cascade                                                                                                                                                                                                                                                                                       |
| Retention period reached                                      | Section 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Erasure handlers are idempotent. If one fails, the webhook answers with an error so
Shopify delivers it again.

## 7. Access requests

When Shopify sends `customers/data_request`, the app stores the sealed request. The
operator then runs `privacy-export.mjs` for that shop and request. It reads the database
in read-only mode and writes one JSON file, readable only by the operator account, with:

- the customer ID and email from the request;
- every stock alert for that email at that shop: variant, product title, request time,
  wanted quantity, status;
- the cached order entries for the order IDs named in the request;
- notification records for those alerts and orders: kind, language, status, attempt
  count and delivery events;
- order-tagging activity for those orders, if any.

It never contains another buyer's data, a delivery capability, a message body or an
internal identifier. The operator sends the file to the merchant through a verified
channel and records the handoff, which starts the 30-day deletion clock for the request.
The merchant answers the buyer. Records kept by feature modules are part of the same
file (`features/_privacy/export.js`): for the orders named in the request, the
cancellation record and manage-link dates, and the state and dates of the confirmation
email job.

Buyers who write to the operator directly are referred to the merchant, and the
operator helps the merchant answer.

## 8. Security measures

- Encryption at rest for every email address, access token and privacy request
  (AES-256-GCM, per-shop binding), and TLS in transit.
- The encryption key is supplied to the server as an environment variable and is not in
  the database or the repository.
- Records are separated by shop in every query. Storefront requests are accepted only
  with Shopify's app-proxy signature, admin requests only with a Shopify session token,
  webhooks only with a valid Shopify signature.
- Links sent to buyers are signed. The value that identifies an email delivery to the
  provider is never the value that authorises an action.
- Staff permissions follow Shopify's: contact details of signups are visible to the
  store owner only.
- Signup limits per address and per shop reduce abuse of the alert form.
- No buyer data in logs. Access to personal data is audited with pseudonymous lines.

## 9. To complete before publishing

| Item                                                                                                                                                                                                                                                                                                                                                                                                                  | Who         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Legal name, address and privacy contact of the operator, and the support address (the texts in `agreement.js` still carry `support@example.test`)                                                                                                                                                                                                                                                                     | Owner       |
| Processing locations of Railway and Resend, and the transfer mechanism for data leaving the EEA or UK (the Data Processing Agreement says this document alone does not establish one)                                                                                                                                                                                                                                 | Owner       |
| Add the figures of section 2.3 (cancellation record 180 days, at most 400; manage link 400 days; confirmation job 30 days) to "How long records remain" in `agreement.js`, if they are not there yet                                                                                                                                                                                                                  | Integrator  |
| Confirmed opt-in for stock alerts (section 4) and a setting to show these retention periods in the app                                                                                                                                                                                                                                                                                                                | Signup team |
| Have counsel review this document and the texts in `agreement.js`, then publish it at a public URL and link it from the App Store listing                                                                                                                                                                                                                                                                             | Owner       |
| After any change to `agreement.js`, set `APPROVED_AGREEMENT_SHA256` to the new revision in the same deployment: in production the server does not start without it. Every installed shop must then accept the new version, and until its owner does, the storefront block, alert signup and emails are off for that shop. Collect all text changes into one version per release (`docs/review-notes.md`, section 6.1) | Owner       |
