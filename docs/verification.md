# Verification before each flag is turned on

Written 2026-12-26 from the "not done" notes of every team, the integration and the
wiring pass.

**Nothing in this repository has been run against a real Shopify store, theme, POS
device, or any provider.** Every test uses a stand-in written from documentation. This
file lists what a tester must see on a development store (and in provider test accounts)
before each flag is set in production.

How to use it:

- Features are ordered by importance: the ones that block App Store submission first,
  then money and stock, then the rest.
- "Do" lists steps to follow. "Not proven" lists the specific API details that were
  written from documentation or memory. If a step fails, look there first.
- Do the setup in `owner-tasks.md` for a feature (scopes, topics, keys) before testing it.
- When every step for a feature passes, set its flag and change its rows in
  `parity-matrix.md` from Flagged to Built.

Common setup: a development store with the app installed from the real app configuration,
the Bogus Gateway, a readable buyer inbox equal to `QA_INBOX` on staging, a product
"Review Hat" with a sold-out Blue variant and an in-stock Green variant, and an ordinary
in-stock product "Review Socks".

## 0. Checks nobody could run

Do these once, before any feature below.

1. Run the full test suite on a quiet machine: `node --test`. Expect exactly one failure,
   "delivery rehearsal only accepts the fixed shop…". A few timing-sensitive tests
   (`campaigns.test.mjs`, `mail-product-preview.test.mjs`, `plans.test.mjs`) failed for
   several teams under heavy load and passed alone. Rerun a failing file by itself before
   treating it as real.
2. Run the Liquid render tests with `@shopify/theme` installed and `PS_THEME_RENDER` set
   (`cancellation-contact.test.mjs`, `theme-custom-cart.test.mjs`). Their expectations
   were updated by hand and never run.
3. Run `shopify app build` and the TypeScript checks for the extensions. No extension was
   bundled by the Shopify CLI.
4. Build the Docker image and start it. The file list was checked in a scratch directory
   but no image was built.
5. Run `node extensions/storefront-source/build.mjs --check`.
6. Start the app with every `FEATURE_*` flag on against the dev store and load the
   dashboard. This was only done locally with stand-ins.

## 1. Buyer cancellation (`FEATURE_CANCELLATION`). Blocks submission

Do, each with a real test payment:

1. Place an order with only the Blue hat. Open the manage link (from the confirmation
   email, section 2). No login is asked. The page shows the line, ship date and refund
   amount. Confirm. Expect "cancelled and refunded".
2. In Shopify admin: the order is cancelled with reason Customer, restocked, and the
   refund is on the original payment method. Nobody approved anything.
3. Open the link again. Expect "already cancelled".
4. Place a mixed order (hat and socks). Cancel from the link. Expect the socks to remain,
   the hat line removed, and **exactly one** refund for the hat's amount. Wait ten
   minutes and check again that no second refund appeared.
5. Repeat step 4 on an order with a discount code, on one with tax and shipping, and on
   one paid in a currency other than the shop's.
6. Fulfil a hat order in admin, then open its link. Expect no cancel offer and the text
   that the item has shipped.
7. Double-click Confirm and open the link in two tabs. Expect one cancellation.
8. Cancel an order older than 60 days if the store has one (needs `read_all_orders`).
9. Check the merchant notice email arrives after the fact, and the "Buyer cancellations"
   panel lists each one.
10. Do steps 1 and 4 on a phone.
11. Start a cancellation and fulfil the order in admin at the same moment. Expect Shopify
    to refuse one of them and the buyer to be asked to try again. Note what happens: if
    both succeed, that is the known residual race and must be documented for merchants.

Not proven:

- **Whether committing an order edit refunds by itself.** Shopify's docs only say a
  refund "might" be needed. The engine reads after the commit and sends `refundCreate`
  only for what is still owed. If Shopify refunds a moment after the commit, the read
  could come first and the buyer could be refunded twice. Step 4 is the test.
- `refundCreate`: that amounts and currency are in the presentment currency; that a
  refund with only transactions is accepted after an order edit; how long an idempotency
  key stays valid.
- That a calculated line item in an order edit has the same numeric ID as its line item.
  The code changes nothing if no match is found.
- That `netPaymentSet` drops promptly after a refund and leaves out refunds still
  pending. A refund pending for more than 24 hours is flagged "needs review".
- That `Order.customer` needs `read_customers` and protected customer data.
- Rate limits are per process and reset on restart.

## 2. Order confirmation and delay email (`FEATURE_ORDER_MAIL`). Blocks submission

Do:

1. With `orders/paid` subscribed, place and pay a hat order. Expect one confirmation
   email with the items, ship date, amount charged and a working "Manage or cancel your
   preorder" link.
2. Repeat with the storefront in French and in Spanish.
3. Place a second order and reschedule its fulfillment to a later date in admin. Expect
   the delay email with the old and new dates and the same link.
4. Reschedule by more than 30 days. Expect the email to offer cancel and refund.
5. Turn `FEATURE_CANCELLATION` off on staging and repeat step 3. Note the wording: it
   falls back to "select Cancel items if available, or contact the store". Do not submit
   for review in that state.
6. If `FEATURE_HTML_TEMPLATES` is on and a confirmation template is published, check the
   confirmation uses it.

Not proven:

- The order fields read: `Order.customerLocale`, `totalReceivedSet`,
  `totalOutstandingSet`, `LineItem.currentQuantity`, `LineItem.sellingPlan`, on the API
  version the app pins.
- The ship date is parsed from the plan name "Preorder · ships YYYY-MM-DD". A plan with
  another name shows "ship date to be confirmed".
- The confirmation does not appear in the mail log and gets no delivery callbacks.
- The "mail unavailable" retry path has no test.

## 3. Order status block (`extensions/prestockit-account`). Blocks submission

Do:

1. Deploy the extension with its app URL set and network access approved. Place the
   "PreStockIt manage preorder" block on the Order status page.
2. As a signed-in buyer, open the order status page of a hat-only order. Expect the
   preorder section with a cancel action. Cancel. Expect the whole order cancelled and
   refunded.
3. Reload the page. Expect "already cancelled", not an empty page.
4. Open the order status page of an order with no preorder. Expect nothing shown.
5. Open the page from an email link without signing in. Expect a sign-in prompt. If
   nothing shows, see the first item below.
6. Sign in as a different customer and try to open the first customer's order. Expect no
   access.
7. Check the thank-you page: note whether the action appears there too.
8. Turn the server flag off and reload. Expect the block hidden, with no error banner.
9. Keyboard and screen-reader pass on the block. None was possible outside Shopify.

Not proven:

- The whole extension has never run inside Shopify. Target name, API fields and
  components come from the installed type definitions.
- That the order status page populates `merchandise.sellingPlan` on lines. The sign-in
  prompt for signed-out buyers depends on it.
- That `[extensions.capabilities] network_access = true` is the right shape for a
  customer account extension.
- That the session token carries the customer in `sub`.
- A malformed request body gets a 400 without a CORS header, which the block sees as a
  network error.

## 4. Storefront copy and theme extension. Blocks submission

Do:

1. Deploy the theme extension. On the hat page, open "How to cancel a preorder". Expect
   the self-service wording in English, French, Spanish and at least German and
   Japanese.
2. Check the cart line property and the cart review still show the terms.
3. On a page with a restock form, watch the network tab. Expect `signup.js` to be
   requested once, on demand. With `FEATURE_SIGNUP` off, expect one 404 from the options
   request and the form still working. Check that a 404 through the app proxy is small
   and not a full theme page.
4. Submit the alert form immediately on page load, before `signup.js` arrives. Expect the
   signup to succeed through the built-in route.
5. Add the "Cart payment terms" block to the cart template and the "Waitlist signup"
   block to a product template. Expect both to render in the theme editor.
6. Switch the storefront through several of the 21 added languages and look for broken
   word order where a string is joined to a value (ship date, price "each", product
   title). Polish, Czech and Romanian were named as likely problems.
7. Check that Translate & Adapt lists the extension's strings.

Not proven:

- The Liquid block has never been rendered.
- The 21 added languages, including the cancellation wording written at integration, are
  machine translations with no native review.
- A Shopify limit on locale file size (the team had 15 KB in mind) is unverified. Files
  are 4 to 9 KB.

## 5. Plans and metering (`FEATURE_PLANS`). Needed for review step "plan change"

Do:

1. With the plans created in Shopify App Pricing, install on the Free plan. Expect the
   usage card to show orders and alerts against the Free limits.
2. Change to Lite on Shopify's plan page. Expect the card to show Lite, the trial end
   date and the first charge.
3. Place preorder orders up to the Free limit on a second store. Expect warnings at 80%
   and 100%, then the Preorder block to stop offering on the storefront and the alert
   form to stop taking signups at the alert limit. Existing orders and queued alerts are
   untouched.
4. On Free, try to switch on a Lite capability (for example a sender domain). Expect a
   refusal that names the plan needed.
5. Downgrade from Lite to Free with a Lite capability in use. Expect it to keep running
   and only new switch-ons to be refused.
6. If overage is on: pass the limit on Lite with overage chosen, then check Dev
   Dashboard, Logs, App Billing Event for the usage record.
7. Send a text alert (section 12) and check it counts as one alert per segment.

Not proven:

- The Partner API fields `trialEndsAt`, `pendingUpdate`, tiered price and usage come from
  the 2026-07 reference; the app calls 2026-10.
- **How usage meters appear in the subscription.** The code assumes separate items whose
  handle equals the meter handle. If Shopify shapes them differently, a metered
  subscription is refused until `billing.js` is adjusted.
- The App Events version: the reference says `2026-10`, the setup guide `unstable`.
- A 202 from App Events is treated as accepted. Charges are not reconciled.
- Orders with a preorder line beyond the first 250 lines × 8 pages are not counted.
- No buyer-facing "preorders paused" text exists.

## 6. Quantity caps and presale from stock (`FEATURE_QUANTITY_CAPS`)

This is the feature that can oversell. Do not turn it on from tests alone.

Do:

1. Set a cap of 3 on the sold-out Blue variant. Place 3 single-unit orders. Expect the
   offer to pause itself after the third is confirmed.
2. Cancel one order from the buyer link. Expect one unit released, once, and the panel
   count to match Shopify.
3. Declare the in-stock Green variant a stock source with 5 units and publish a presale.
   Open the product page. Expect the Preorder block to offer it.
4. **Concurrent checkout test.** With stock at 2, start four checkouts at once and
   complete them all. Expect exactly two to succeed and Shopify to refuse the rest at
   checkout. This is the assumption the whole stock mode rests on.
5. On a sold-out variant with a cap of 2, do the same. Record how many orders get
   through. The cap can be passed by orders Shopify has not yet reported; the panel must
   list the excess orders.
6. Build, deploy and activate the checkout Function. Try to buy more than the per-order
   limit in one order. Expect the checkout error.
7. Drop an `orders/create` webhook (pause delivery) and check the 10-minute sweep finds
   the order.
8. Check a Flow workflow on "Preorder cap reached" starts once.

Not proven:

- That a variant set to deny oversell, with a preorder plan that reserves on sale, is
  refused atomically at checkout once stock is zero.
- That `metafieldsSet` on the app namespace works with `write_products`, and that a
  Function can read that variant metafield.
- The Function's TOML for API 2026-10 (build section and `uid`), and that
  `SellingPlan.inventoryPolicy.reserve` is readable.
- That the `orders/create` payload always carries `variant_id` and `quantity`.
- The server cannot tell whether the Function is active on a store.
- No merchant path for presale from stock exists in the built-in dashboard screens.
- Recovery of a stock-source publish whose acknowledgment was lost needs manual repair.

## 7. Deposits and promotions (`FEATURE_DEPOSITS`)

Keep `DEPOSITS_STOREFRONT` unset in production until step 4 has passed on a throwaway
store with the current theme extension deployed. Test the promotion and cart parts in a
production-like setup, and the deposit parts on the throwaway store.

Do:

1. Apply a 10% promotion to a pay-in-full preorder. Expect the plan in Shopify to carry
   the discount and the product page to charge the discounted price.
2. Add the "Cart payment terms" block and check the saving shows in the cart.
3. Try the same offer through the headless SDK. It may refuse a discounted plan; record
   the result.
4. On a throwaway store with `DEPOSITS_STOREFRONT=1` and the payment scopes: apply a
   percentage deposit and a fixed deposit. On the product page expect the amount charged
   today, the remaining balance, the date it is charged and the ship date, and a working
   buy button (storefront steps in `docs/verification/deposits.md`).
5. Create a deposit order another way (Shopify's own purchase option picker, if the theme
   has one). Check the `orders/create` payload says `partially_paid` and the order
   appears in the timeline.
6. Let the balance fall due. Expect one charge of the full remaining balance.
7. Force a declined card. Expect retries, a buyer notice, and "Collect now" for the
   merchant.
8. Check the buyer can pay the balance from the order status page, as the buyer email
   says.
9. Start a buyer cancellation of a deposit order while a balance is due. Expect no charge
   while the cancellation is pending, and a refund of only what was paid.
10. Change a balance date. Check whether the due date on existing Shopify orders moves
    (expected: it does not).
11. Publish deposit terms on a stock-source variant with `FEATURE_QUANTITY_CAPS` on. No
    test covers the two together.

Not proven:

- That the mandate ID comes from `order.paymentCollectionDetails.vaultedPaymentMethods`.
- That `sellingPlanGroupUpdate` accepts a billing policy and pricing policies on an
  existing plan and adds exactly one pricing policy.
- That a failed mandate payment shows as an order transaction with status FAILURE or
  ERROR.
- That Shopify accepts a balance time before, equal to or after the ship date.
- An order with several deposit plans is collected as one balance.
- The plan description stored in Shopify is English only.

## 8. Signup quality (`FEATURE_SIGNUP`)

Do:

1. Sign up for a restock alert from a storefront with country set to Germany. Expect a
   confirmation email and no alert until the link is pressed.
2. Sign up with the marketing box ticked from a US storefront. Expect the confirmation
   step anyway.
3. Confirm, then check the signup appears as a Shopify customer with email marketing
   consent set to confirmed opt-in.
4. Sign up with an email that already belongs to a Shopify customer. Expect no duplicate
   and no error shown to the buyer.
5. Restock the variant. Expect the alert email with a rejoin link. Press it. Expect one
   button to rejoin.
6. Withdraw from the email link. Expect the consent record gone.
7. Keyboard and screen-reader pass on the two new form fields and the confirm and rejoin
   pages.
8. Run a storefront that still has the old script against the flag on. Expect
   confirmation to be enforced by the server.

Not proven:

- `defaultEmailAddress.marketingState` and `marketingUpdatedAt`, the exact errors for a
  duplicate email on `customerCreate`, and `customerEmailMarketingConsentUpdate` on
  2026-10.
- The country is the storefront's claim and a buyer can change it. Under "EU only" a
  plain alert from a claimed non-EU country skips confirmation.
- After double opt-in the buyer has no storefront withdrawal code; withdrawal is by the
  email link.

## 9. Marketing integrations (`FEATURE_KLAVIYO`, `FEATURE_OMNISEND`, `FEATURE_MAILCHIMP`)

Needs `FEATURE_SIGNUP=1`. Do, once per provider with a test account:

1. Connect with an API key. Choose a list (Omnisend: a tag).
2. Make one consenting, confirmed signup. Expect that person on the list within a
   minute, and nobody else.
3. Make a signup without the tick. Expect nobody synced.
4. Withdraw consent before the sync runs. Expect nothing sent.
5. Unsubscribe the contact at the provider, then sync again. Record whether they are
   re-subscribed (Mailchimp: expected not; Klaviyo: expected yes on new consent;
   Omnisend: unknown).
6. Klaviyo only: check the events Restock Signup, Back In Stock, Preorder Placed, Preorder
   Delayed and Preorder Cancelled arrive with product properties. Cancel part of a mixed
   order and expect Preorder Cancelled.
7. Klaviyo delivery (`KLAVIYO_DELIVERY=1`): build one flow per metric filtered on
   "SendMessage is true". Choose Klaviyo as the channel. Restock a variant. Expect the
   Klaviyo email and **no** email from the app. Then reschedule a fulfillment in a
   production-mode run and check the delay notice is handed over too; that path was
   tested at the hook only.

Not proven:

- Klaviyo: that revision 2026-10-15 accepts the request bodies; the consent body shape
  (written from memory); whether a profile with both email and phone can be rejected.
- Omnisend: the key check, the `Omnisend-API-Key` header, re-subscribe behaviour.
- Mailchimp: that tags are accepted on the member call and that `status_if_new` leaves an
  unsubscribed member alone.
- SMS through Klaviyo cannot work (see `parity-matrix.md` row 77).

## 10. Fulfillment control (`FEATURE_FULFILLMENT`)

Do:

1. On a paid preorder order with a scheduled fulfillment, press Hold. Record whether
   Shopify allows a hold on a still-scheduled fulfillment order. If not, expect the
   message telling the merchant to reschedule.
2. Release, split and reschedule one order each. After each, check the order in admin.
3. Reschedule and check the delay email goes out (it depends on Shopify sending
   `fulfillment_orders/rescheduled` after the app's own change).
4. Run a bulk release on a batch of ten orders. Close the tab half way, reopen, and press
   Continue. Expect no order acted on twice.
5. On an order where the hat shares a fulfillment order with socks, release only the hat.
   Expect the socks untouched.
6. Try an order fulfilled by a third-party service. Expect a clear refusal.
7. Use the panel inside the embedded admin in a browser. It was tested in JSDOM only.

Not proven:

- `fulfillmentOrderOpen` was not checked against its doc page.
- The status a fulfillment order returns to after a hold is released.
- `Location.fulfillmentService.type` values, and whether `read_locations` is needed.
- Whether Shopify merges fulfillment orders on reschedule or open.
- Orders with more than 8 fulfillment orders or 20 lines in one are refused as too large.

## 11. Shopify Flow (`FEATURE_FLOW`)

Do:

1. Deploy the 11 extensions. Record any TOML the CLI rejects.
2. Enable a workflow for each trigger. Expect the lifecycle callback to answer within 5
   seconds.
3. Fire each trigger for real: restock signup, alert sent, preorder placed, ship date
   changed, buyer cancellation (whole and partial), cap reached. Expect one run each.
4. Run each action from a workflow: add restock subscriber, pause preorder offer, send
   restock alerts now.
5. Choose Flow as the delivery channel. Restock a variant. Expect the delivery trigger to
   fire and no email from the app.
6. Disable the workflow and restock again. Expect the alert held for the merchant, then
   sent by email after "use email".

Not proven:

- Whether the lifecycle extension needs `name` and `handle`; whether action field keys
  may contain underscores; whether number fields may be sent as JSON numbers.
- That the offline token may call `flowTriggerReceive`.
- Flow gives no receipt, so an unanswered send is "uncertain" and only the merchant can
  resend it.
- With only `orders/paid` subscribed, a deposit preorder paid after 28 days never fires
  "Preorder placed".

## 12. Text messages (`FEATURE_SMS`)

Do, with the Twilio account and `SMS_QA_PHONE` on staging:

1. Place a paid preorder as a customer with a phone number and SMS marketing consent.
   Expect one confirmation text.
2. Check the status callback arrives and the ledger shows the carrier's segment count.
3. Reply STOP, then HELP. Expect opt-out to hold and one HELP reply, not two.
4. Send a text outside quiet hours and one inside. Expect the second to wait.
5. Cut the connection after Twilio accepts a message (or simulate a timeout). Expect no
   duplicate text.
6. Test a storefront-domain short link. Expect the redirect to reach the product.
7. The signup block is not in the theme extension. To test restock texts, the block must
   first be shipped (owner-tasks section 3).

Not proven:

- `Customer.defaultPhoneNumber { phoneNumber marketingState }` on 2026-10. If the names
  differ, confirmations fail in the worker; restock texts are unaffected.
- Twilio: whether a queued message appears in the message list, the `OptOutType`
  parameter name, error codes other than 21610, and whether the list returns the
  original body when redaction is on.
- Twilio has no idempotency key. A text is re-sent only if the list shows it absent two
  minutes after the attempt.
- That the app proxy passes a 302 through to the buyer.

## 13. Sender and HTML templates (`FEATURE_SENDER`, `FEATURE_HTML_TEMPLATES`)

Do:

1. With a real domain: add it, publish the DNS records shown, press verify. Expect
   "verified".
2. Send a test. Expect the From to be the merchant's address and Reply-To as saved.
3. Trigger a restock alert, a delay email, an order confirmation and a signup
   confirmation. Expect the same sender on each.
4. Remove the DNS records. Expect a fall back to the global sender within the hour.
5. Check delivery callbacks are recorded for mail sent from the merchant's address.
6. Publish an HTML template that tries a script tag, a remote style sheet and white text
   on white. Expect the script and style sheet removed, and the required notices still
   present in the plain-text part.
7. Send each email kind with the template and look at it in Gmail, Outlook and Apple
   Mail.

Not proven:

- No live Resend call was ever made. Domain status values other than `verified`, record
  name format, and the meaning of a 403 on an existing domain are from memory.
- The sanitiser is hand-written and has had no independent security review. Get one
  before the flag goes on in production.
- A message first tried from a verified domain keeps that From on retry; if the domain
  lapses it is marked failed, not resent.

## 14. Languages and Translate & Adapt (`FEATURE_I18N`)

Do:

1. Press "Send email wording to Translate & Adapt". Expect success, and the
   `prestockit.*` shop metafields under Store metadata in Translate & Adapt.
2. If the panel says "not offered for translation", stop. The mechanism must change to a
   metafield definition or a metaobject. Keep the flag off.
3. Translate the wording into German in Translate & Adapt. Within an hour, sign up from
   a German storefront and restock. Expect the German wording.
4. In the email editor, create and publish a design in a language other than English,
   French or Spanish.
5. Open the withdrawal page in several languages.

Not proven:

- That shop metafields without a definition are translatable, and that writing them needs
  no extra scope.
- That `shopLocales` needs `read_locales` (from memory).
- Delay emails are not sent in the buyer's language.

## 15. Alert triggers (`FEATURE_ALERT_TRIGGERS`)

Do:

1. Turn reminders on. Sign up, restock, do not buy. Expect up to 3 reminders at the set
   intervals.
2. Buy with the same email. Expect reminders to stop. Buy with a different email and note
   that they continue.
3. Restrict alerts to one location. Add stock at another location. Expect no alert. Add
   stock at the chosen one. Expect the alert.
4. Create a draft product marked coming soon, collect signups with the "Waitlist signup"
   block, then publish. Expect one alert each. Repeat with a scheduled publication and on
   a password-protected store.
5. Set timed groups of 2 every 10 minutes with 5 signups. Expect 2, 2, 1.
6. Use the any-option signup on a product with all variants sold out, then restock one.

Not proven:

- How `publishedAt` behaves for scheduled publication and password-protected stores.
- That location names need `read_locations`.
- A variant with more than 200 inventory locations stays held.

## 16. Catalog rules (`FEATURE_CATALOG_RULES`)

Do:

1. On a store with tens of thousands of variants, run a whole-catalog job. Record how
   long it takes and watch for throttling.
2. Run a collection job, remove a product from the collection before applying, and
   expect it to be skipped.
3. Upload a 50,000-row CSV. Drop the connection mid-upload. Expect the panel to retry and
   finish, or cancel cleanly.
4. On Free with plans on, start a collection job. Expect a refusal naming Lite.

Not proven:

- `Product.inCollection(id:)`, the query cost of 250 products per page, and cursor
  stability of collection products.
- A tab closed mid-upload leaves the job "uploading" for up to 2 days.

## 17. Channels and POS (`FEATURE_CHANNELS`)

Do:

1. On a store with POS, a B2B company and a Shopify Bundles bundle, open the channel
   check for a preorder product. Expect each channel listed with a warning.
2. Record what happens to a plan-only product in the B2B catalog and in the Shop channel.
3. Create a wholesale draft order for a company location. Record whether Shopify accepts
   a draft line for a plan-only product.
4. Lose the answer to a draft creation (close the tab). Reopen. Expect no second draft.
5. In POS, open the tile, find a product, register a customer for a restock alert. Expect
   the confirmation in the inbox.
6. In POS, send a preorder link. Expect the customer to complete the preorder online.
7. Go through each row of `docs/compatibility.md` and each item under "Not verified" in
   `docs/channels.md`.

Not proven:

- That a POS session token has the same claims as an admin session token. If not, every
  POS route answers 401.
- `resourcePublicationsV2`, `AppCatalog.apps`, `ProductVariant.productParents`,
  `Company.mainContact`, and the app handles used to recognise Shopify's own channels.
- Bundle-app detection beyond Shopify's own bundles is a name heuristic.

## 18. Reporting features

Digests (`FEATURE_DIGESTS`):

1. Turn on the weekly summary. Expect one email to the store owner with signup and
   preorder totals. Compare the numbers with the dashboard. Periods are UTC.

Attribution (`FEATURE_ATTRIBUTION`):

1. Sign up, restock, then buy with the same email. Expect the order attributed and the
   amount to match the line price less its discount.
2. Cancel the order. Expect the match removed. Refund it without cancelling and note it
   still counts.

Waitlist import (`FEATURE_WAITLIST_IMPORT`):

1. Import a CSV with valid rows, a duplicate, a missing opt-in time and an address that
   withdrew on the storefront. Expect each rejected row to carry its reason.

Subscriber records (`FEATURE_SUBSCRIBERS`):

1. Edit a subscriber's variant, quantity and language. Sort and filter the list.

Not proven: the `orders/paid` payload fields used (`email`, `contact_email`,
`line_items[].discount_allocations`), written from memory. The four panels were tested in
JSDOM only.

## 19. Developer surface (`FEATURE_PUBLIC_API`, `FEATURE_METAFIELDS`, developer embed)

Do:

1. Create an API key. Call each endpoint in `docs/api.md`.
2. Make one signup call from a Hydrogen app under `shopify hydrogen dev`. The SDK has
   never run on that runtime.
3. Turn metafields on for a shop. After two worker passes, expect the product and variant
   metafields in the app namespace, readable from Liquid as written in
   `docs/metafields.md`.
4. Switch the shop off in the panel. Expect the metafields and definitions removed.
5. Turn on the "PreStockIt developer mode" embed on a draft theme. Check unstyled mode,
   the custom properties and the events in a real browser.

Not proven:

- All metafield API shapes, and that `$app:prestockit` resolves in queries.
- The `:has()` rules, CSS specificity against merchant button rules, and whether a
  body-target embed accepts a paragraph setting.
- `storefront-sdk/index.js` and `card.js` still send `redirect: "error"`, which older
  Oxygen runtimes reject if those modules are used in server rendering.

## 20. AI assist (`FEATURE_ASSIST`)

Do:

1. With the key set, ask for a draft in English, French and Spanish. Expect a draft
   within 25 seconds, and other dashboard actions not to wait for it.
2. Judge the copy. Note any draft that states a date, price or stock level: that rule is
   enforced by the prompt only.
3. Press "save as email template draft". That path has no automated test.
4. Paste a description with a customer's email address. Expect a refusal.
5. Pass the hourly limit. Expect a clear message.

Not proven: no real request was ever sent, so model access, the fallback beta header,
latency and how often an over-length reply is discarded are all unknown.

## 21. Support, milestones and switching

Do:

1. `FEATURE_SUPPORT`: send a ticket. Expect an email to `SUPPORT_EMAIL` with diagnostics
   and saved configuration inline. Break the proxy path and check the repair guidance.
2. `FEATURE_MILESTONES`: on a **non-development** store, complete a first preorder and
   reload the dashboard twice. Expect Shopify's review prompt at most once. Shopify
   bypasses its limits on development stores.
3. `FEATURE_SWITCH`: with `SWITCH_PLANS` set, open the comparison and check our prices.

Not proven: the review prompt against real App Bridge; the chat hook with any provider.

## 22. Flags that already existed

`CAMPAIGN_TOOLS`, `ENABLE_ORDER_EXPORTS`, `ENABLE_DEMAND_PLANNER`, `MAIL_TEMPLATES`,
`ORDER_TAGS`, `DASHBOARD_TOOLS`, `INBOUND_PLANNING`, `INVENTORY_RULES`,
`REQUESTED_UNITS`, `TASK_LIST`. For a production-configured shop that is not the pilot,
these were tested for reach only (flag on reaches the tool, flag off is 404).

1. Run one full successful operation of each on staging: an order CSV export, a waitlist
   CSV export, the demand planner, a template edit and send, a batch draft, an inbound
   shipment.
2. Set an end cutoff on an offer and let it pass.
3. Confirm `LAUNCH_SCHEDULER` stays unset.

## 23. Combinations no test covers

1. Quantity caps and deposits on the same variant (section 7, step 11).
2. A full production-mode worker pass with `KLAVIYO_DELIVERY=1` and a delay notice.
3. `FEATURE_SENDER` on with the built-in restock and delay paths, through the real worker.
4. Two replicas: rate limits are per process and are not shared.

## 24. Pending merge

`team/markets` and `team/placement` are not merged. Their checks belong here once they
are. In short: the market checkout Function has never been built or deployed, the market
import query fields are unverified, and the card and quick-view scripts were tested in
JSDOM only, not on Dawn, Horizon or a custom theme.
