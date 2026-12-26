# Deposits: what a tester has to prove on a real store

Feature: `features/deposits/` (flag `FEATURE_DEPOSITS`, off by default).
Everything below is faked in the automated tests (`features/deposits/*.test.mjs`).
Nothing here has been run against Shopify. Do the steps in order: the first
ones decide whether the flag may be switched on at all.

Last checked against the public Shopify documentation: Admin GraphQL reference
`2026-10` (the version in `shop.js`), the deferred purchase options guides and
the webhook reference, on 2026-12-26. See "Documentation check" at the end.

## Before you start

1. A development store on **Shopify Payments in test mode** (pre-orders with a
   deferred balance need Shopify Payments, PayPal Express, Adyen or, for some
   merchants, Stripe). Use the test cards from Shopify's documentation: one
   that succeeds, one that is declined, and one that fails with insufficient
   funds.
2. The app installed with these scopes **in addition to** the default line in
   `shopify.app.example.toml`:
   `write_payment_mandate, read_payment_mandate, read_customer_payment_methods, read_payment_terms`.
   For section 11 (changing a balance date on existing orders) also
   `write_payment_terms`, which is not yet in the example configuration.
   `read_payment_terms` is needed because the documentation says
   `Order.paymentTerms` and `PaymentSchedule` require it; the example
   configuration lists it with the deposits scopes. Shopify must approve the payment mandate
   scopes, and `PaymentTerms`, `PaymentSchedule` and `PaymentMandate` also need
   protected customer data access.
3. Webhook topics subscribed: `orders/create`, `orders/paid`,
   `orders/cancelled`, `orders/fulfilled`, `orders/edited`, `refunds/create`.
4. Environment: `FEATURE_DEPOSITS=1`, `DEPOSITS_STOREFRONT=1`,
   `FEATURE_CANCELLATION=1`.
5. A way to read the app database (`deposits_orders`, `deposits_events`) and
   the server log, and the Shopify admin order page open beside the app.

To make a balance fall due without waiting, publish the preorder with a ship
date a few days ahead and set the balance to "On a date" = tomorrow, or run
with a ship date of tomorrow. The worker runs every 30 seconds.

## 1. One balance, one charge (do this first)

1. Publish a preorder for a 100.00 product. In the app panel add terms:
   20% deposit, balance on a date (tomorrow).
2. Buy it on the storefront with the succeeding test card. (If the product
   page block cannot sell a deposit plan yet, add the plan to the cart with
   the Ajax cart API: `POST /cart/add.js` with `id` and `selling_plan`. Note
   that this blocker is still open, see "Owner actions".)
3. Check, and write down what you see:
   - checkout showed 20.00 due today and 80.00 due on the date;
   - the `orders/create` webhook payload: its `financial_status` (expected
     `partially_paid`; anything except `paid`, `refunded`, `voided` works);
   - in the admin GraphQL explorer, for that order:
     `paymentTerms { paymentTermsType paymentSchedules(first:5){nodes{id dueAt completedAt}} }`
     (expected type `FIXED`, one schedule, `dueAt` = the balance date,
     `completedAt` null), and
     `paymentCollectionDetails { vaultedPaymentMethods { id } }`
     (expected exactly one `gid://shopify/PaymentMandate/...`);
   - the app panel lists the order as "Balance scheduled" for that date.
4. Wait for the date. Expected within a minute of the worker pass after
   12:00 UTC: one "Charge attempt 1" entry, then "Balance paid". In Shopify:
   exactly **one** new transaction for 80.00, order "Paid", the payment
   schedule has `completedAt`.
5. Write down what `orderCreateMandatePayment` returned (server log shows
   nothing by design; read `deposits_orders.reference`): a non-empty
   `paymentReferenceId` is expected. Then in the explorer run
   `orderPaymentStatus(orderId:..., paymentReferenceId:...) { status }` and
   note the status of a finished payment (the code treats only `ERROR`,
   `RETRYABLE` and `VOIDED` as "failed, no money moved").
6. Leave the worker running for ten more minutes, press "Collect now" if the
   button is offered (it must not be), and confirm there is still exactly one
   80.00 transaction.

## 2. Idempotency key (the protection against a double charge)

The code repeats a charge whose answer was lost **with the same idempotency
key** and relies on the documented behaviour: "Subsequent calls with the same
key return the original payment result rather than creating a new payment."

1. Place a second deposit order and let it fall due, but stop the app first.
2. In the GraphQL explorer (an app token with `write_payment_mandate`), send
   `orderCreateMandatePayment(id, mandateId, idempotencyKey: "verify-1", paymentScheduleId)`
   once. Note `job.id` and `paymentReferenceId`.
3. Send exactly the same mutation again, immediately, then after 15 minutes,
   then after 24 hours and after 7 days. Expected each time: the same
   `paymentReferenceId`, and still **one** transaction on the order. Write
   down after how long (if ever) a repeat starts a new payment or returns an
   error: `resendAfter` (10 minutes) and the manual "Collect now" after an
   unconfirmed attempt rely on at least minutes; a person may press it days
   later, which is only safe because the order is read first.
4. Send it once more with the same key but a different `mandateId` (a wrong
   one). Note the answer (the code never does this on purpose, but a buyer
   can replace their payment method between two sendings).

## 3. A declined card: retries and buyer emails

1. Place a deposit order with a card that will be declined on the later
   charge (Shopify's "decline on subsequent charge" test card, or replace the
   payment method).
2. When the balance falls due, expected: attempt 1 fails. Write down exactly
   how the failure shows in Shopify: is there an order transaction with
   `status` `FAILURE` or `ERROR` and an `errorCode`, or no transaction at all
   and only `orderPaymentStatus.status` = `ERROR`? Both are handled; we need
   to know which one happens.
3. The buyer receives **one** "We could not collect the balance" email with
   the retry date and a link to the order status page. Open that link:
   **can the buyer pay the outstanding balance or change the payment method
   there?** The email promises it. If not, the wording in
   `features/deposits/strings.js` must change.
4. Retries happen 1, 3 and 5 days after each failure (4 attempts in all).
   After the fourth: one "Action needed" email, state "Needs your attention",
   and nothing more by itself. Total emails: 4.
5. Press "Collect now" three times with the card still failing. Expected:
   three more "Payment failed" timeline entries and **no** further email.
6. Fix the card (buyer pays from the order page). Expected: the app shows
   "Balance paid outside PreStockIt" after the `orders/paid` webhook.

## 4. Never charge what is not owed

For each case place a fresh deposit order, do the action **before** the
balance date, and confirm on the date that no transaction is created.

1. Merchant cancels the order in Shopify admin (with refund). Expected:
   "Cancelled".
2. Buyer cancels through the app's cancellation link. Expected: "Cancelled"
   at once (the `preorder.cancelled` event), one timeline entry, deposit
   refunded by the cancellation feature, no balance charge ever.
3. Mixed order (one deposit item, one normal item): buyer cancels only the
   preorder line. Expected: the order stays open in Shopify, the app shows
   "Cancelled" for the balance, no charge.
4. Merchant removes the deposit line with "Edit order". Expected the same.
   Write down what `totalOutstandingSet` shows after the edit.
5. Order with quantity 2: merchant removes one unit with "Edit order".
   Expected: on the date exactly the **remaining** outstanding amount is
   charged (the app sends no amount, Shopify decides). Write down the amount.
6. Merchant refunds the deposit without cancelling. Write down
   `displayFinancialStatus` (`REFUNDED` or `PARTIALLY_REFUNDED`?) and
   `totalOutstandingSet`. Expected in the app: "Needs your attention, the
   order was refunded or voided", no charge.
7. Cancel an order in Shopify admin within the minute in which the charge is
   sent (hard to hit: stop the app right after "Charge attempt" appears,
   cancel, start it). Expected: if the money still arrives the order shows
   "Refund the buyer"; nothing is refunded automatically.

## 5. Several deposit items in one order

1. Two preorders with different balance dates, both with a deposit, in one
   cart. Write down the single `dueAt` Shopify gives (documented: the
   earliest) and what checkout told the buyer. Expected: one row, one charge
   on that date for the whole balance.
2. Remove one of the two lines by order edit: the order stays scheduled with
   the lower balance. Remove both: "Cancelled".

## 6. Currency and rounding

1. Enable a second market currency and buy in it. Expected: the buyer email
   quotes the balance in the buyer's currency; the panel shows the shop
   currency; the charged amount equals Shopify's presentment outstanding.
2. A price where the percentage does not divide evenly (for example 33.33 at
   20%, quantity 3, with tax). Write down the deposit Shopify charged and the
   balance; the panel's "Today / later per unit" line is only an estimate.
3. If the store can sell in a three-decimal currency (KWD, BHD), repeat 1.

## 7. Balance "when the order ships"

1. Terms with balance "when the order ships". Fulfil the order before the
   ship date. Expected: charged within a minute of fulfilment, and only once
   Shopify itself shows the order as `FULFILLED`.
2. Partially fulfil a multi-item order: expected no charge (`orders/fulfilled`
   is not sent; confirm).
3. Postpone the ship date in the app: an unshipped order's charge date moves
   with it. Check what the order's payment terms in Shopify admin show: the
   app's date moves, Shopify's `dueAt` on existing orders does **not**
   (known gap: only a changed balance date is carried to existing orders,
   section 11, not a postponed ship date).

## 8. Terms on the selling plan

1. After "Apply terms", read the plan in the explorer and compare with the
   panel: `billingPolicy { ... on SellingPlanFixedBillingPolicy { checkoutCharge { type value { ... } } remainingBalanceChargeTrigger remainingBalanceChargeExactTime } }`
   and `pricingPolicies`. Expected: one pricing policy at most.
2. Apply terms with a discount to a plan, then (in the explorer only) send
   `sellingPlanGroupUpdate` with another `pricingPolicies` entry without an
   `id`. Does Shopify replace the policy or add a second one? The app does
   not offer changing a discount because this is undocumented; the answer
   decides whether "remove / change terms" can be built.
3. Set a balance date before, equal to and after the ship date. Does Shopify
   accept all three?
4. Shopify API 2026-01 added `remainingBalanceChargeTrigger: ON_FULFILLMENT`
   for pre-orders. The app deliberately still writes `EXACT_TIME` = ship date.
   If the owner wants the native trigger: create one plan with it by hand,
   place an order and record `paymentTerms.paymentTermsType` and `dueAt`
   (expected `FULFILLMENT`, null). The collector currently refuses to charge
   such orders ("due on fulfillment" is shown to the merchant).
5. Publish an offer with a deposit in one step and place a deposit order
   straight away, before the dashboard shows the terms as confirmed (hard to
   hit by hand: on staging, stop the worker, or publish while Shopify is
   slow). The order must appear on the payment timeline once the terms are
   confirmed, with its balance scheduled. While the publish is unrecorded
   the order is kept and looked at again every ten minutes; if the publish
   is refused, the order is dropped.

## 9. Access and privacy

1. Remove `read_payment_terms` (or install without it): orders must still
   appear, with "the store owner must approve the updated app permissions",
   and nothing is charged. Grant it: collection resumes.
2. Same for `read_payment_mandate`.
3. A staff member without order access must not see the order list; one
   without edit access must not see "Collect now".
4. `customers/redact` with the order in `orders_to_redact`: the row and its
   timeline are gone. Uninstall: all three `deposits_*` tables are empty.
5. With `FEATURE_DEPOSITS` unset: no panel, the six topics answer 400 unless
   another feature handles them, and a due order is **not** charged.
6. An order older than 60 days without `read_all_orders`: shown as
   unreadable, never charged, never deleted.

## 10. Storefront

1. Product page: the Preorder block with a deposit plan. Follow the six
   steps under "Owner actions and decisions" below before
   `DEPOSITS_STOREFRONT=1`.
2. Cart page: the cart terms block (`extensions/preorder/blocks/cart-terms.liquid`)
   shows deposit, balance and date in the theme language. Cart drawers and
   cart notifications are covered by the "Cart drawer terms" app embed: see
   [cart-drawer.md](cart-drawer.md).

## 11. Changing the balance date on orders already placed

Code: `features/deposits/move.js`. Needs `write_payment_terms`. None of this
has been run against Shopify: the mutation and its input are from the
documentation, and whether Shopify accepts it for payment terms that a
deferred purchase option created at checkout is **not documented**. Do step 1
first; if Shopify refuses, the feature reports every order as "Shopify
refused the new date" and nothing else happens.

1. Place two deposit orders (balance on a date three weeks ahead). In the
   explorer read one order's
   `paymentTerms { id paymentTermsType paymentSchedules(first:5){nodes{id dueAt completedAt}} }`
   and `paymentTermsTemplates(paymentTermsType: FIXED) { id paymentTermsType }`.
   Write down: the payment terms ID, the schedule ID, the exact `dueAt`
   (time of day and zone), and how many fixed templates there are (the app
   takes the first).
2. In the panel change the plan's balance date to a **later** day with "Also
   move unpaid orders" ticked. Expected within two worker passes (a minute):
   - the panel line "Date change on existing orders: 2 of 2 moved in
     Shopify, 2 buyers told";
   - in Shopify each order's payment terms show the new due date. Read
     `dueAt` again and write down the stored time: the app sends 12:00 UTC
     and accepts any stored time less than a day away. If Shopify stores
     another day, the move ends as "Shopify did not confirm the new date";
   - the schedule ID: the documentation says the update replaces the
     schedule. The app records the new ID and charges that one. Confirm
     `orderCreateMandatePayment` accepts the new schedule ID (step 6);
   - each buyer got **one** email with the new and the previous date, in
     the order's language, with the order status link and, with
     `FEATURE_CANCELLATION=1`, the cancellation link. Open the order status
     page: does it show the new date?
   - Shopify itself may also email the buyer about changed payment terms.
     Write down whether it does: two emails about one change need a decision.
3. Change the date to an **earlier** day that is 10 days away. Expected: the
   app's "Balance scheduled" date does not move until Shopify shows the new
   date and the email was accepted; then it does. Timeline: "Asked Shopify to
   move the due date", "Shopify shows the new due date", "The buyer was
   emailed the new balance date", "Charge date moved".
4. Try an earlier day that is 5 days away with the box ticked. Expected: "An
   order already placed would be charged earlier with less than 7 days'
   notice", and nothing changed in Shopify, on the plan or on the orders.
   Untick the box: the plan changes, existing orders keep their date and no
   email is sent.
5. Start a buyer cancellation that waits for the merchant (or stop the
   worker with a cancellation pending), then change the date. Expected: that
   order is neither written nor emailed while the cancellation is pending,
   and it ends as "kept their date" once the order is cancelled.
6. Let a moved order fall due. Expected: one charge on the new date, none on
   the old one, against the new schedule ID.
7. Remove `write_payment_terms` and change the date again. Expected: "failed:
   the store owner must approve the permission to change payment terms", no
   email, a later date still postpones the app's charge. Grant the scope and
   press "Try the failed orders again": the orders move and the buyers are
   told. Write down what Shopify answers without the scope (the code expects
   a top-level `ACCESS_DENIED` error).
8. Remove the buyer's email from one order's customer and change to an
   earlier date (10 days away). Expected: Shopify shows the new date, the app
   keeps charging on the old one, the panel shows "the buyer could not be
   emailed". Decide whether the due date in Shopify should then be put back.
9. An order paid with a currency other than the shop's: the email quotes the
   balance in the buyer's currency.

## Owner actions and decisions

- **Scope**: request `read_payment_terms` with the deposits scopes, justify it
  to Shopify, and request protected customer data access for payment terms.
- **Storefront**: the Preorder block now sells deposit plans, but only in
  tests. Before `DEPOSITS_STOREFRONT=1`, deploy the theme extension and check
  on a development store, with "Localize buyer text" off and on:
  1. A product whose plan has a percentage deposit and a balance date: the
     block shows the amount charged today per item, the remaining balance per
     item, the date the balance is charged and the ship date, and never "pay
     in full today". The amounts equal Shopify's checkout.
  2. The same with "balance at fulfillment": the text says the balance is
     charged when the order ships, no later than the date.
  3. A fixed-amount deposit, and a second currency through Markets.
  4. A product with one deposit variant and one pay-in-full variant: switch
     variants in a theme that does not reload the section (Dawn). The terms
     change with the variant; the selector, the confirmation box and the cart
     reminder use the neutral wording for both.
  5. With the Cart review block on: the dialog line for a deposit item says
     deposit today and balance later, not "pay in full today".
  6. A plan whose description has no "balance due" date (edit it in Shopify
     admin): the block must refuse to sell it.
     Until then keep `FEATURE_DEPOSITS` off or use it for discounts only.
- **Who may press "Collect now"**: today any staff member with product edit
  and order read access. Shopify's own permission for charging a vaulted card
  is `pay_orders_by_vaulted_card`. Decide whether to require the store owner.
- **Changing a balance date** (section 11): request `write_payment_terms`,
  add it and its justification to `shopify.app.example.toml` and
  `review-notes.md`, and run section 11 before relying on it. Decide what
  happens when Shopify also emails the buyer about changed payment terms, and
  whether an earlier date whose buyer could not be told should be put back
  in Shopify. A postponed **ship date** still moves only the app's charge
  date for a balance due at shipping; the delay email is the buyer's notice.
- **Native "due on fulfillment"** (section 8.4): adopt or keep the ship-date
  model.
- **Data request export**: already covered by `features/_privacy/export.js`
  (order ID, amounts, state and timeline). The columns added for an attempt
  in flight (payment mandate ID, payment reference, transaction ID list) are
  internal and are not exported; the mandate ID is cleared as soon as the
  attempt is decided. Mention them in `docs/data-processing.md` if that
  document lists stored fields.

## Documentation check (2026-12-26, API 2026-10)

Confirmed as the code assumed:

- `orderCreateMandatePayment(id, mandateId, idempotencyKey, paymentScheduleId, amount, autoCapture)`;
  payload `job`, `paymentReferenceId`, `userErrors { field message code }`.
  `amount` is Shopify Plus only, so the app sends none. Error examples
  ("Payment method was revoked", "No vaulted payment method found for this
  order.") come with `code: null`, `job: null`, `paymentReferenceId: null`.
  The only enum value of the code is `ORDER_MANDATE_PAYMENT_ERROR_CODE`.
- Needs `write_payment_mandate`; the user needs `pay_orders_by_vaulted_card`.
- The mandate ID is `Order.paymentCollectionDetails.vaultedPaymentMethods[].id`
  (`PaymentMandate`, needs `read_payment_mandate`).
- `PaymentSchedule { id dueAt completedAt }` under
  `Order.paymentTerms.paymentSchedules`.
- `SellingPlanFixedBillingPolicyInput`, `SellingPlanCheckoutChargeInput`
  (`PERCENTAGE` | `PRICE`, value `percentage` | `fixedValue`),
  `SellingPlanFixedPricingPolicyInput` (`PERCENTAGE` | `FIXED_AMOUNT` | `PRICE`),
  `sellingPlanGroupUpdate(input.sellingPlansToUpdate[{ id, billingPolicy, pricingPolicies }])`.
  A pre-order plan can have only one fixed pricing policy.
- `OrderTransaction { id kind status createdAt errorCode }`, kinds `SALE`,
  `CAPTURE`, `AUTHORIZATION`, error codes such as `CARD_DECLINED`.
- REST `financial_status` values include `partially_paid`; webhook payloads
  `orders/edited` → `order_edit.order_id`, `refunds/create` → `order_id`.
- An order has one deferred due date: with several selling plan lines the
  earliest date applies, and "due on fulfillment" takes precedence.
- Only removing a pre-order product is supported by order edits.

- `paymentTermsUpdate(input: PaymentTermsUpdateInput!)` with
  `{ paymentTermsId, paymentTermsAttributes: { paymentTermsTemplateId, paymentSchedules: [{ dueAt }] } }`,
  payload `paymentTerms`, `userErrors { field message code }` (the only code
  is `PAYMENT_TERMS_UPDATE_UNSUCCESSFUL`). Needs `write_payment_terms`. The
  documented example moves the due date of fixed terms by passing a fixed
  template and `dueAt`, and says the update replaces the payment schedule.
  `paymentTermsTemplates(paymentTermsType: FIXED) { id }` lists the template.
  `PaymentTerms { id paymentTermsType }` needs `read_payment_terms`.

Corrected in the code:

- `Order.paymentTerms` needs the **`read_payment_terms`** scope. The order
  read now falls back to a read without payment terms and reports the missing
  scope instead of failing every pass.
- Idempotency: a repeat with the same key returns the original payment. An
  unconfirmed attempt is therefore repeated under its own key instead of
  being abandoned (worker, once) or replaced by a new key (manual collect).
- `paymentReferenceId` is stored and polled with `orderPaymentStatus`, the
  documented way to follow the asynchronous payment, so a payment that fails
  without leaving a transaction is recognised.
- `OrderTransactionStatus` also has `AWAITING_RESPONSE` and `UNKNOWN`; both
  now count as "a payment is still in progress" like `PENDING`.
- `totalOutstandingSet` can be negative (the shop owes the buyer): read as
  nothing to collect.
- `displayFinancialStatus` `REFUNDED`, `VOIDED`, `EXPIRED` now stop collection.
- `remainingBalanceChargeTrigger` has `ON_FULFILLMENT` since 2026-01; the
  comment that said Shopify has no such trigger was wrong. Orders whose
  payment terms are of type `FULFILLMENT` are never charged by the app.

Not documented, needs the store (sections above): how long an idempotency key
is remembered; whether a failed mandate payment leaves a transaction; what
`financial_status` a deposit order has at creation; whether the order status
page lets the buyer pay a balance; how `pricingPolicies` on an update replaces
an existing policy; whether the balance time may differ from the ship date;
whether `paymentTermsUpdate` accepts payment terms created by a deferred
purchase option, which time of day it stores, whether it notifies the buyer
itself, and whether the replaced schedule can be charged (section 11).
