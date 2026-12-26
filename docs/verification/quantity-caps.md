# Quantity caps and presale from stock: what a tester must check on a real store

Feature: `features/quantity-caps/` (flag `FEATURE_QUANTITY_CAPS`) and the
checkout validation Function in `extensions/prestockit-cap-guard/`. Design
and limits: `features/quantity-caps/DESIGN.md`.

The local suite covers the customer-facing Function using Shopify's runner,
plus three dashboard languages. Live development-store checks are separate.
Use synthetic QA products, test payment methods and the approved test inbox.

Before you start:

- A development store with Shopify Payments in test mode, two browsers (or
  one browser and one private window), and the app installed from a deployment
  with `FEATURE_QUANTITY_CAPS=1`.
- The webhook topics `orders/create`, `orders/cancelled`, `orders/edited` and
  `refunds/create` subscribed (`shopify.app.example.toml` lists them).
- A way to run Admin GraphQL as the app (the GraphiQL app, or `curl` with the
  app's offline token).
- Two test products, each with one variant: **A**, sold out, inventory
  tracked, "continue selling when out of stock" on; **B**, 3 units in stock,
  inventory tracked, "continue selling" off.

Record every result in the sign-off table at the end.

## 1. Verify the checkout warning and counter input

[Shopify lists preorder checkout as unsupported for Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces).
Leave `QUANTITY_CAPS_CHECKOUT_RULE` off. The server counts reported orders
and attempts to pause a full offer. One order or simultaneous checkouts
can exceed the threshold. The per-order target is advisory.

1. Run the [offline Wasm checks](../../extensions/prestockit-cap-guard/README.md#reproduce-both-guard-checks-offline).
   The local runner returned the expected decisions for the standard cases.
   With 200 distinct capped preorder variants the stress input exceeded
   Shopify's instruction limit. Neither result establishes live invocation.
2. Run `node --test features/quantity-caps/panel.test.mjs`. The warning must
   remain visible in English, French and Spanish even when an earlier server
   reports an active rule.
3. For an authorized development-store checkout test, choose a synthetic
   sold-out variant A whose orders can all be fulfilled. Set an incoming
   stock pause threshold of 5, a per-order target of 2, and a margin of 0.
   Verify that the variant metafield `$app:prestockit` / `cap` contains
   `{"v":1,"plan":"<plan ID>","left":5,"max":2}`. This checks data publication.
4. Place an authorized test order for 2 units and confirm that the
   counter records 2 sold and 3 left before proceeding to section 3.

## 2. Presale from stock: does Shopify refuse the sale that would pass zero?

This separate inventory test checks whether a `DENY` variant with a
`PRE_ORDER` plan whose `inventoryPolicy.reserve` is `ON_SALE` is decremented
atomically at checkout.

1. In the panel declare product B as "Tracked stock on hand" (no cap). Publish a
   preorder offer on B (section 10 walks through the dashboard steps).
2. Confirm what was created:

   ```graphql
   {
     productVariant(id: "gid://shopify/ProductVariant/<B>") {
       inventoryPolicy
       inventoryItem {
         tracked
       }
       sellableOnlineQuantity
       sellingPlanGroups(first: 2) {
         nodes {
           sellingPlans(first: 2) {
             nodes {
               id
               category
               inventoryPolicy {
                 reserve
               }
             }
           }
         }
       }
     }
   }
   ```

   Expected: `DENY`, `tracked: true`, quantity 3, one plan, `PRE_ORDER`,
   `reserve: ON_SALE`.

3. One order of 2 units. Expected: completes, and `sellableOnlineQuantity`
   is 1 immediately after (inventory is taken at sale, not at fulfilment).
4. **The race.** In two browsers put 1 unit of B in each cart, go to the
   last checkout step in both, and press Pay in both within a second.
   Expected: exactly one order. The other buyer is told the item is no
   longer available. Repeat three times after restocking to 1.
5. With stock at 0: the product page shows the offer as unavailable, and a
   cart that still holds B cannot be checked out.
6. Cancel one order with "Restock items". Expected: stock rises by its
   units and the offer can be bought again.

If both orders complete, record both test order numbers. Keep strict inventory enforcement claims out of the listing.

## 3. A backorder cap end to end

Uses product A from section 1 (cap 5, per order 2, 2 units sold so far).

1. Place a second order of 2 units, then within a minute look at the panel:
   "4 of 5 sold", "1 left". The metafield now says `"left":1`.
2. Place an order of 1 unit. Within about a minute:
   - the panel shows "Paused automatically: limit reached";
   - the product can no longer be bought as a preorder;
   - `sellingPlanGroups` of the variant is empty;
   - the metafield says `"left":0` with the old plan ID;
   - **one** email "Preorder offer paused: …" arrives at the store's contact
     address (Settings → General → Store contact email), in the language of
     the panel, and no second one in the next hour. Outside production mail
     goes only to `QA_INBOX`, so set that to the store contact address, or
     check this step in production.
3. If Shopify Flow is installed with `FEATURE_FLOW=1`: the trigger "Preorder
   cap reached" ran once.
4. Note the time between placing the order in step 2 and the pause. This is
   the window in which other checkouts could still pass (section 8).

## 4. Capacity comes back exactly once

Continue with product A. After each action wait a minute and read the panel.

| Action in Shopify admin                                           | Expected count                        |
| ----------------------------------------------------------------- | ------------------------------------- |
| Start: three orders of 2, 2 and 1                                 | 5 of 5                                |
| Cancel the 1-unit order                                           | 4 of 5                                |
| Edit one 2-unit order: reduce the line to 1                       | 3 of 5                                |
| Refund 1 unit of the other 2-unit order, restock on               | 2 of 5                                |
| Refund a money amount on the same order without selecting an item | 2 of 5                                |
| Edit the first order again: raise the line to 4                   | 5 of 5                                |
| Raise it to 6                                                     | 7 of 5, "2 units sold past the limit" |

Then:

1. Missed and repeated deliveries. Stop the app server (or block its
   webhook URL) for three minutes. Meanwhile cancel one order and place
   another. Start the server again. Expected: within ten minutes the count
   is right (Shopify delivers the failed webhooks again, possibly more than
   once, and the worker's sweep reads whatever never arrives). The count
   must not drop twice for the one cancellation.
2. If `FEATURE_CANCELLATION=1`: let a buyer cancel a whole order from the
   order status page. Expected: the count drops by that order's units once,
   although both the app's own event and Shopify's webhook report it.
3. Press "Show orders past the limit" as a staff member who may see orders.
   Expected: the order raised to 6, with 2 past the limit.
4. The offer is still paused after all of this. Publishing again with the
   count at or over the limit pauses it again within a minute and sends one
   more email. "Start a new count", then publish: it stays live with
   "0 of 5 sold".

Also confirm the scope note in `shopify.app.example.toml`: the metafield
write in section 1 step 4 worked with `write_products` and no metafield
scope.

## 5. Separate rule detection from preorder enforcement

Run `node --test features/quantity-caps/notice.test.mjs`. Test the existing
configuration through fixtures without changing the store's permissions
or validation settings.

- `checkoutDeclared` records the deployment flag. `checkoutDetected` records
  the last state available from Shopify. A missing scope or unsuccessful
  read leaves detection unknown.
- The dashboard must receive `checkout: "inactive"` and
  `preorderValidationSupported: false` even with a declared and detected
  active rule. The advisory warning must remain visible for every state.

## 6. A cart filled before the pause

1. Put 1 unit of a capped preorder in a cart in browser 1 and stop at the
   payment step.
2. In browser 2 buy the last units so the offer pauses.
3. Complete the checkout in browser 1.

Record whether Shopify rejects the stale selling plan. If payment
succeeds, verify whether the line still carries the plan and whether the
counter records the extra units. Do not rely on the Function for this case.

## 7. Drift of a presale from stock

With the offer on B live:

1. Switch B to "continue selling when out of stock". Within ten minutes
   (usually within a minute of the next catalog sync) the offer pauses, the
   panel shows "Paused automatically: the Shopify inventory settings no
   longer protect this presale", and one email arrives.
2. Restore the setting, publish again, then untick "Track quantity" on B.
   Expected: the same pause within ten minutes.

## 8. Timing and cost, to size the advice we give merchants

1. Webhook delay. For ten orders note Shopify's order time and the time the
   panel count moved (or the `X-Shopify-Triggered-At` header against the
   server's receipt time). Report the median and the worst. The hold-back
   margin a merchant needs is about "orders per second at peak × this delay ×
   units per order".
2. Query cost. Run the sweep query from `features/quantity-caps/engine.js`
   (`queries.sweep`) with `query: "updated_at:>='2026-01-01T00:00:00Z'"` and
   read `extensions.cost.requestedQueryCost`. Expected: below 1,000 (the
   calculated figure is about 850). Above 1,000 Shopify refuses the query
   and lost webhooks are never recovered: report the number.
3. Burst. With a cap of 20 and per order 2, have four people (or a script
   driving four browser sessions) each place five orders as fast as they
   can. Expected: the offer pauses; the panel's "sold past the limit" equals
   Shopify's own count of units minus 20; every order past the limit is
   listed. Report how many units went over.

## 9. Owner actions that cannot be tested from the repository

- Verify pause notification delivery on staging with the approved QA
  inbox. Keep production mail and checkout settings unchanged.

## 10. The dashboard path to a presale from stock

Built and tested against a fake catalog only (`presale-path.test.mjs`,
`dashboard.test.mjs`, `panel.test.mjs`). Needs a third test product **C**
with three variants, inventory tracked, "continue selling" off on all:
**C1** 5 in stock, **C2** sold out, **C3** 2 in stock. Sync after every
change made in Shopify.

1. With the flag **off** (a second deployment, or before switching it on):
   find C1 in the catalog list. Expected: "One or more sizes are in stock.
   Use alerts for sold-out sizes.", no draft editor, and no Preorder limits
   panel. This is the behaviour before the feature.
2. Flag on. In Preorder limits the variant list shows "… · 5 in stock" for
   C1. Choose C1 and "Stock on hand". Expected: a note with the stock and
   the sentence that in-stock variants cannot keep selling as ordinary items
   on the same product.
3. Enter a limit of 6 and save. Expected: refused, "Only 5 units are in
   stock…". Save with 5 (or empty). Expected: saved; the rule card says the
   product cannot be published yet and names C3.
4. Try anyway: in the catalog list C1, C2 and C3 show no draft editor and
   the sentence about ordinary items. **This is the refusal of ordinary
   in-stock siblings.** Confirm on the storefront that C3 is still bought as
   an ordinary item and nothing about the product changed in Shopify
   (`requiresSellingPlan` is false, no selling plan group).
5. Declare C3 as "Stock on hand" too. Expected: both cards say "Ready for a
   draft" and show "Show in catalog", which lists that variant.
6. In the catalog list save a draft for C1, tick both confirmations (the
   first now reads "… Shopify stops sales of this size when its stock on hand
   reaches zero.") and press "Require selling plan". Expected: accepted.
   The card for C1 now says "Ready to publish". Publish C1.
   If Shopify refuses to require a selling plan on a product that holds
   stock, or the publish is refused, report the message: the server path was
   only exercised against the fake.
7. Run the query of section 2 step 2 for C1. Expected: `DENY`, quantity 5,
   one `PRE_ORDER` plan with `reserve: ON_SALE`.
8. The dashboard's store checks: no "Stock has returned" and no "An active
   plan needs review" for C1 once its placement check is recent.
9. C2 (sold out) beside it: switch C2 to "continue selling" in Shopify,
   sync, draft and publish C2. Expected: both offers live, C2 on the usual
   backorder terms (`reserve: ON_FULFILLMENT`).
10. C3 was declared but has no offer. On the storefront C3 cannot be bought
    (the product requires a plan and C3 has none). This is expected and is
    what the note in step 2 warns about: publish C3 as well, or keep it on a
    separate product.
11. Try to declare a variant that continues selling when out of stock, and
    one that is sold out. Expected: refused with "… continues selling when
    out of stock …" and "… has no stock on hand …".

The dependency of section 2 is unchanged: all of this is only a hard limit if
Shopify refuses, atomically, the sale that would pass zero (section 2 step 4).

## Sign-off

| Section | Result (pass / fail / skipped) | Evidence (order numbers, screenshots, values) | Tester, date |
| ------- | ------------------------------ | --------------------------------------------- | ------------ |
| 1       |                                |                                               |              |
| 2       |                                |                                               |              |
| 3       |                                |                                               |              |
| 4       |                                |                                               |              |
| 5       |                                |                                               |              |
| 6       |                                |                                               |              |
| 7       |                                |                                               |              |
| 8       |                                |                                               |              |
| 10      |                                |                                               |              |
