# Testing on the real store

This is the short path. The detail for every step is in `docs/verification/`, and the
full index is `docs/verification.md`. Nothing here has been run before: every feature was
tested only against stand-ins written from Shopify's documentation.

Work in order. Each stage has a stop rule. Do not turn on a later stage's flags until the
earlier stage has passed.

## Before you start

Use the staging service, not production. Staging is locked to one store, so the app
there can only touch that store.

1. **Use test payments.** Turn on the Bogus Gateway, or Shopify Payments in test mode.
   Stage 3 needs Shopify Payments in test mode. Outside production the app cancels only
   test orders, so a real-money order cannot be cancelled by mistake.
2. **Prepare three products:**
   - one with a sold-out variant and an in-stock variant
   - one fully sold out
   - one ordinary in-stock product
3. **Prepare a buyer inbox you can read**, and set it as `QA_INBOX` on staging.
4. **Request the scopes** in the Partner Dashboard: `write_orders`, `write_order_edits`,
   `read_all_orders`, `read_customers` (`owner-tasks.md` section 2.1), and protected
   customer data (section 3).
5. **Subscribe the webhook topics** in `owner-tasks.md` section 4, including
   `orders/create`.
6. **App configuration:** copy `shopify.app.example.toml` to `shopify.app.toml`, replace
   every `REPLACE_ME`, and set the staging URL in
   `extensions/prestockit-account/src/config.js`.
7. **Deploy this branch to staging**, then run `shopify app build` and
   `shopify app deploy`. Commit the `uid` lines the CLI writes.
8. **Update the agreement hash:** set `APPROVED_AGREEMENT_SHA256` to the value from
   `owner-tasks.md` section 9.1, open the app in the store and accept the new terms.

Stop rule: if `shopify app build` fails, send me the error. No extension has ever been
built by the CLI, so this is the most likely first failure.

## Stage 1: nothing switched on

Purpose: prove the merge did not break what already worked.

1. Open the dashboard. Publish a preorder on the sold-out product.
2. On the storefront, check the Preorder block, the badge, the ship date and the cart.
3. Place a test preorder. Check it appears in the order report.
4. Sign up for a restock alert on the sold-out variant, restock it, and check the email.

Stop rule: anything that worked before and does not now.

## Stage 2: cancellation (blocks App Store submission)

Set `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`.

| # | Do this | You must see | Detail |
| --- | --- | --- | --- |
| 1 | Place a preorder-only test order | A confirmation email with a "Manage or cancel your preorder" link | `verification/order-mail.md` steps 1, 5 |
| 2 | Open the link and cancel | The order cancelled in Shopify, restocked, **one** refund to the original payment method, a confirmation email | `verification/cancellation.md` section 2 |
| 3 | Place a **mixed** order (preorder item plus the ordinary product), cancel the preorder line | Only the preorder line removed. Count the refunds at once and again after ten minutes: **exactly one** | `verification/cancellation.md` section 1 |
| 4 | Fulfil a preorder order, then open its link | The page says it can no longer be cancelled | same |
| 5 | Place the "PreStockIt manage preorder" block on the Order status page, sign in as the buyer | The block shows the order and cancels it | `verification/account-ext.md` steps 1 to 5 |
| 6 | Sign in as a different customer and try the first buyer's order | Nothing shown | same |
| 7 | Publish a new agreement revision on staging and open a cancel link **before** re-accepting | The cancel page still works | `verification/cancellation.md` |
| 8 | Reschedule a fulfillment | A delay email with the cancel link | `verification/order-mail.md` |

Stop rule: **two refunds in step 3.** Turn `FEATURE_CANCELLATION` off and tell me. The
code sends its own refund after the order edit; if Shopify also refunds, buyers are paid
twice, and the fix is to remove the app's refund.

## Stage 3: money and stock

One feature at a time. Each needs its own scopes and setup from `owner-tasks.md`
section 2.2.

| Flag | The test that decides it | Detail |
| --- | --- | --- |
| `FEATURE_QUANTITY_CAPS` | Activate the cap Function, then try to buy more than the per-order limit of a preorder. If checkout lets it through, the cap cannot be enforced at checkout: leave `QUANTITY_CAPS_CHECKOUT_RULE` unset | `verification/quantity-caps.md` section 1 |
| `FEATURE_QUANTITY_CAPS` (presale from stock) | Four checkouts at once for a variant with two units. Only two may succeed | `verification/quantity-caps.md` section 2 |
| `FEATURE_DEPOSITS` | Buy with a deposit, let the balance fall due, and check there is one balance charge. Repeat with a declined card. Then the six storefront steps before `DEPOSITS_STOREFRONT=1` | `verification/deposits.md` |
| `FEATURE_PLANS` | Create the pricing plans, subscribe, and check the app recognises the plan and bills usage once | `verification/plans.md` sections 2, 3 |
| `FEATURE_FULFILLMENT` | Hold, release and split a preorder's fulfillment | `verification/fulfillment.md` |

Stop rule: any double charge, any oversell, or a paying plan the app does not recognise.

## Stage 4: everything else

No order is required between these. Each row of `docs/verification.md` section 3 names
the flag, the detail file and the point most likely to fail. Suggested order, by how many
buyers each one reaches:

1. `FEATURE_SIGNUP` (double opt-in writes marketing consent to real customers)
2. `FEATURE_ALERT_TRIGGERS`, reminders, digests
3. `FEATURE_I18N`, `FEATURE_MARKETS`
4. `FEATURE_SMS` (needs a Twilio account)
5. `FEATURE_KLAVIYO`, `FEATURE_OMNISEND`, `FEATURE_MAILCHIMP`, `FEATURE_FLOW`
6. `FEATURE_CHANNELS`, POS, `FEATURE_PUBLIC_API`, the rest

## Recording results

For each step write down: pass or fail, the order name, and for a failure the exact text
on screen and the time. Send me failures with the staging log lines from that minute.

When every step for a feature passes:

1. Leave its flag on in staging.
2. Change its rows in `docs/parity-matrix.md` from Flagged to Built.
3. Tick its items in `docs/owner-tasks.md`.
