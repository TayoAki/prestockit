# Verification on a development store: buyer cancellation

On ThemeLizard, staging version 28 was exercised with two test orders. The buyer
used signed links delivered by email to cancel a whole preorder and the preorder
line of a mixed order. See [test evidence](../../TESTING.md) for the observed
results. The account block and agreement rollover require separate checks.

Setup for all steps: a development store with the Bogus Gateway (test mode), the app
installed with `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`, webhooks
`orders/create`, `orders/paid`, `orders/cancelled`, `orders/edited`, `refunds/create` subscribed, one
variant on a PreStockIt pre-order ("Hat", 40.00) and one ordinary product ("Socks",
10.00). Outside production the app only cancels **test orders**, which Bogus Gateway
orders are. After each step open the order in Shopify admin and read its timeline and
its "Paid / Refunded / Net payment" figures.

## 1. Mixed order: exactly one refund (double-refund risk)

After `orderEditCommit`, the engine reads the order and checks what is still owed.
Count successful refund transactions and inspect unsettled transactions separately.
A zero-value refund record can accompany the edit. On ThemeLizard the edit and
payment generated two refund records but only one monetary credit.

1. Buy 1 Hat + 1 Socks in one order (50.00 plus shipping and tax). Open the manage
   link from the confirmation email, cancel and confirm.
2. Expect in admin: the Hat line removed and restocked, the Socks line untouched, **one**
   refund for the Hat's price (plus its tax), to the original payment, net payment
   equal to the new total. Not two refunds, not zero.
3. Reopen the link, then reload the order ten minutes after cancellation. Confirm
   there is still exactly one refund and the ordinary line is unchanged. If a second
   refund appears, stop the test and reconcile the transactions before proceeding.
4. In the dashboard list the cancellation shows "refunded", the buyer page says the
   amount "has been refunded", and the store contact receives one notice when delivery is enabled. On
   restricted staging, verify that notices to other addresses were suppressed.
5. In the server log there is no line containing the order number or the buyer's email.

## 2. Whole order: cancel, restock, refund

1. Buy 2 Hats only. Cancel from the link.
2. Expect: order cancelled with reason "Customer", both units restocked, one full
   refund including shipping, the buyer received Shopify's cancellation email, the page
   shows "Preorder cancelled".
3. Open the link again and press back/reload on every page: nothing further happens in
   admin (one cancellation, one refund).

## 3. The calculated line item ID

`orderEditSetQuantity` takes a `CalculatedLineItem` ID. The engine matches it to the
order's `LineItem` by the numeric part of the ID, which the documentation does not
promise. Step 1 already proves it for a normal order. Repeat step 1 with an order of
three different lines where the pre-order line is the **second** line, and once with an
order that was edited before (add a line in admin first). If the buyer sees "We could
not complete the cancellation" on an order with nothing fulfilled, the IDs did not
match: nothing was changed, but report it.

## 4. Multi-currency

1. Enable a second market currency. Buy 1 Hat + 1 Socks in that currency. Cancel.
2. Expect the refund in the buyer's currency for the Hat's presentment price, and the
   page and merchant notice showing that currency. A `refundCreate` error here means
   the `currency` / amount assumption is wrong (the request becomes "needs review" and
   the merchant notice says "Action needed").

## 5. Fulfillment

1. Buy 1 Hat, fulfill it in admin, open the link: no cancel button, "already shipped".
2. Buy 2 Hats on one line, fulfill 1 unit: no cancel button (rule: any unit fulfilled).
3. Buy 2 Hats, **remove** 1 unit with an order edit in admin, fulfill the other. Open
   the link. Expected: no cancel button. If a button appears, `unfulfilledQuantity`
   counts removed units: do not press it, report it (the engine compares
   `unfulfilledQuantity >= currentQuantity`).
4. Buy 1 Hat + 1 Socks, fulfill only the Socks, cancel the Hat from the link: the Hat
   is removed and refunded, the fulfilled Socks stay.
5. Race: open the confirm page for an unfulfilled order, fulfill the order in admin,
   then press confirm. Expect "can no longer be cancelled" or "could not complete",
   and no change and no refund in admin.

## 6. Payments that are not a simple captured card

1. Manual capture (Settings, Payments, capture manually): buy 1 Hat, do not capture.
   Cancel from the order status page. Expect the order cancelled, the authorization
   voided, and the buyer told that nothing had been charged. If Shopify refuses
   ("pending payment authorizations"), the buyer sees "could not complete": report it.
2. Two payment methods (gift card + card): cancel a mixed order. The refund must go
   back to the original methods and total exactly the overpayment.
3. A gateway with slow refunds (if available): the page says the refund "is on its
   way" and changes to "has been refunded" after `refunds/create`. If a real refund
   stays pending for more than 24 hours the request becomes "needs review" and the
   merchant is asked to check: decide whether that window fits the store's gateway.

## 7. Lost answers (optional, needs a proxy or a short outage)

Block the app's outbound traffic to Shopify for a few seconds right after pressing
confirm on a mixed order. Expect the buyer page "Cancellation in progress", then the
final state within a minute of traffic returning, and in admin still exactly one edit
and one refund.

## 8. Scopes

1. With the app's real scopes, the status endpoint must read `Order.customer { id }`.
   Sign in as the buying customer and open the order status page: the block appears.
   If it never appears and the server answers 503, `read_customers` or protected
   customer data access (level 1) is missing.
2. Open an order older than 60 days by its manage link: it loads only with
   `read_all_orders`.

## 9. Agreement renewal

- **Decided: cancellation works without the shop's current agreement acceptance.** To
  see it: on staging, deploy a new agreement revision, open an emailed link before
  re-accepting (the order page loads), cancel, and check the order is cancelled and the
  confirmation email arrives while the rest of the storefront is still off.
- **Optional stricter rule (`CANCELLATION_REQUIRE_GRANT=1`, off by default).** Follow
  the [rollover runbook](cancellation-rollover.md). Before re-acceptance, check the
  emailed link and account block for a preorder covered by a continuing cancellation
  and refund grant. Verify the same installation, acceptance by the time Shopify
  created the order and creation strictly before the revision cutoff. The buyer should
  still be able to cancel that preorder and receive confirmation. Check that missing
  proof or an order at or after the cutoff prevents access under the old grant. With
  the rule on, a signed link alone cannot authorize a refund.

## Decisions to confirm with the owner

- A refused cancellation shows "try again ... if it keeps failing, contact the store".
  There is no automatic escalation to the merchant for repeated refusals.
- Rate limits are per process and reset on restart. With several replicas each has its
  own budget.
