# Open items reported by team deposits

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Buyers cannot purchase a deposit plan through our storefront Preorder block. It only accepts a full checkout charge and there are 45 bytes left in the stock.js budget, so I did not change it. This blocks rows 12 and 16 end to end and is the reason the flag must stay off.
- Nothing was verified against a real Shopify store. All Shopify, Resend and gateway behaviour is faked in tests.
- API details I could not confirm from the docs and assumed: (a) the mandate ID comes from order.paymentCollectionDetails.vaultedPaymentMethods[].id; (b) sellingPlanGroupUpdate accepts billingPolicy and pricingPolicies on an existing plan and adds exactly one pricing policy; (c) Shopify accepts a balance exact time equal to, before or after the ship date; (d) a failed mandate payment appears as an order transaction with status FAILURE or ERROR and an errorCode; (e) the orders/create payload carries financial_status 'partially_paid' for a deposit order; (f) the order status page lets the buyer pay an outstanding balance, which the buyer email relies on. The deferred purchase option guide pages returned 404, so I worked from the API reference pages only.
- The one-step publish with terms exists in shop.js and is tested at that level, but no server action calls it. A lost response on that path cannot be recovered by the worker, only by a deliberate re-publish with the same terms.
- Deposit terms cannot be removed or have their deposit or discount changed once applied; only the balance date can change. The merchant has to pause and republish. I did not build removal because I could not confirm how Shopify replaces an existing pricing policy.
- Changing the balance date does not update the payment schedule due date on existing Shopify orders and does not notify buyers; only our own charge date moves.
- Lite-tier gating for rows 14 to 16 is not enforced. I did not block collection by plan because that would stop charging balances buyers already owe.
- An order with several deposit plans is collected as one balance using the first open payment schedule; I did not handle separate schedules per line.
- Each failed manual 'Collect now' beyond the automatic limit sends the buyer another final notice.
- depositsCollect requires edit and order-read access, not store owner. Shopify's own permission for this is pay_orders_by_vaulted_card; whether to require owner is a product call I did not make.
- The cart terms block was not rendered in a theme. It reads the balance date from the selling plan description the builder writes, shows terms for any selling plan with a remaining balance (not only ours), and cannot appear in cart drawers.
- The plan description stored in Shopify is English only.
- paidSoFar uses the caller's reader when called from an action for the same shop, so staff without order access will get a scope error; the cancellation team should call it with an offline reader in that case.
