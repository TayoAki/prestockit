# Fulfillment (FEATURE_FULFILLMENT): what still needs a real store

Code: `features/fulfillment/`. Offline tests: `node --test "features/fulfillment/*.test.mjs"`
(the directory form `node --test features/fulfillment/` does not pick up the test file).

[Staging has verified merchant-managed fulfillment grants](blue-activation.md). The production reader returned complete results for closed test orders #1009 and #1010. Neither offered an eligible action. The [mixed-order test](blue-activation.md#mixed-order-fulfillment) on #1011 exposed an automatic merge while opening a scheduled group to hold it. The [retest](blue-activation.md#fulfillment-retest-after-the-guard) confirmed that both risky actions were refused without a write on #1012 and a single preorder could be held and released on #1013. Before opening, the engine must verify all unfulfilled units and check for an open group, even one outside the selected variant. When a hold is removed but the line remains scheduled, the dashboard must say so. The request and
payload shapes were re-checked against the public Admin GraphQL **2026-10**
reference on 2026-12-26 (section 3). Everything the reference does not say is
listed below as a tester step, most important first. Keep the flag off for merchants until
steps 1 to 8 pass.

## 1. Before you start

- A development store with at least two locations you fulfill yourself, and
  (for step 10) one fulfillment-service location (any 3PL test app).
- App scopes: `write_merchant_managed_fulfillment_orders`,
  `read_merchant_managed_fulfillment_orders`, `read_orders`. Protected customer
  data access must be approved for the app (the `FulfillmentOrder` object
  requires it).
- `FEATURE_FULFILLMENT=1`, a preorder offer with a ship date about three weeks
  out, and a second preorder variant with the same date.
- GraphiQL (Shopify GraphiQL app or `shopify app dev`) for the read below.
  Use it after every step to see the truth in Shopify:

```graphql
query Check($id: ID!) {
  order(id: $id) {
    name
    updatedAt
    displayFinancialStatus
    fulfillmentOrders(first: 20) {
      nodes {
        id
        status
        fulfillAt
        updatedAt
        requestStatus
        supportedActions {
          action
        }
        fulfillmentHolds {
          id
          handle
          reason
          reasonNotes
          heldByRequestingApp
          heldByApp {
            title
          }
        }
        assignedLocation {
          name
          location {
            fulfillmentService {
              type
            }
          }
        }
        lineItems(first: 50) {
          nodes {
            id
            totalQuantity
            remainingQuantity
            lineItem {
              id
              name
            }
          }
        }
      }
    }
  }
}
```

Test orders to place (all paid, test gateway):

| Name | Contents                                                          |
| ---- | ----------------------------------------------------------------- |
| A    | 1 preorder unit                                                   |
| B    | 2 preorder units of variant 1 + 1 in-stock item                   |
| C    | 1 unit of preorder variant 1 + 1 unit of preorder variant 2       |
| D    | 1 preorder unit, order left unpaid (manual payment, pending)      |
| E    | 1 preorder unit, stocked only at the fulfillment-service location |

## 2. Tester steps

### Step 1. What a scheduled fulfillment order supports (decides how "Hold" works)

1. Run the `Check` query on order A before touching it.
2. Write down `status`, `fulfillAt` and the full `supportedActions` list.

Expected: `status: SCHEDULED`, `fulfillAt` = the offer's ship date at 12:00 UTC.

Record which of these is true, because the engine behaves differently:

- `HOLD` **is listed** on the scheduled fulfillment order: "Hold preorder items"
  sends one `fulfillmentOrderHold` and never opens anything. This is the safe
  path.
- If the scheduled group can only be opened and opening risks merging shipments, both hold and release must stop with `open_merge_risk` and no write. Recheck this after any change in other unfulfilled quantities.
- When `HOLD` is absent and the group can safely use `MARK_AS_OPEN`, "Hold" first sends
  `fulfillmentOrderOpen` (the item becomes ready to fulfill) and then
  `fulfillmentOrderHold`. If the second step fails the order is reported as
  `Failed. The items were taken off their schedule but the hold could not be placed`
  and is ready to ship until someone holds it again. **Owner decision:** if this
  is the real behaviour, decide whether that two-step hold is acceptable or
  whether "Hold" should be refused for scheduled items (reason `scheduled`).
- Also note whether `SPLIT` is listed on a scheduled fulfillment order (needed
  for steps 5 and 6; without it the app answers `mixed_fulfillment_order`).

### Step 2. Hold and release one order

1. In the app: Preorder fulfillment, Load orders, select A, "Hold preorder items", Review, Confirm.
2. Run `Check`.
   Expected: `status: ON_HOLD`; exactly one hold with
   `reason: INVENTORY_OUT_OF_STOCK`, `heldByRequestingApp: true`, a `handle`
   starting with `prestockit-`, `reasonNotes` "Preorder held until release (PreStockIt)";
   the merchant received no notification email.
3. In the Shopify admin, add a second, manual hold to the same order
   (Order page, the fulfillment card, Hold fulfillment, any reason).
4. In the app: select A, "Release for fulfillment now", Confirm.
   Expected in the app: `Changed. On hold for another reason, not placed by this app.`
   Expected in `Check`: still `ON_HOLD`, only the manual hold left.
5. Release the manual hold in the admin, then hold A again from the app and
   release it from the app.
   Expected: `status: OPEN` after the release. **Record the status**: if it is
   `SCHEDULED` instead, the app sends one more `fulfillmentOrderOpen` and the
   end state must still be `OPEN` for this isolated order. If a new merge risk appears after removal, expect `hold_removed_scheduled` and verify the date instead.
6. Repeat "Release" on A. Expected: `Already as requested`, nothing changes.

### Step 3. Mixed order safety

Check the groups first. If the scheduled preorder needs to be opened and another group is open, expect both hold and release to refuse the change. Compare both IDs, dates, quantities and statuses. Stop there for this fixture. A separate group at checkout does not test the split mutation.

Only use the following steps on a separate authorized fixture where Shopify supports a direct hold and a test fulfillment is permitted.

1. Select B, "Hold preorder items", Confirm.
2. Run `Check`.
   Expected: two fulfillment orders. One `ON_HOLD` with only the 2 preorder
   units and one hold. One with only the in-stock item, same status and
   `fulfillAt` as before the hold, no hold. Fulfill the in-stock item in the
   admin to prove it ships.
   Record which of the two kept the original fulfillment order ID (the engine
   accepts either).
3. Release B from the app. Expected: preorder part `OPEN`, the already
   fulfilled part unchanged.

### Step 4. Unpaid order

1. Select D, "Release for fulfillment now", Confirm.
   Expected: `Not changed. The order is not fully paid`, `Check` unchanged.
2. Select D, "Hold preorder items", Confirm, then "Release".
   Expected: held; release again refused for payment. (If step 1 showed the
   two-step hold, note that D is opened before it is held.)

### Step 5. Change the ship date, and the delay email

1. Load batches, select the batch of variant 1 (orders A, B, C), "Change the
   ship date", pick a date two weeks later, Confirm.
2. `Check` on C.
   Expected: variant 1 in its own fulfillment order with the new `fulfillAt`
   (12:00 UTC of the chosen date); variant 2 still at the old date. If
   `SPLIT` is not offered on scheduled fulfillment orders the result is
   `Not changed. These items share a fulfillment order…` and C is untouched:
   record that.
3. Check the buyer inboxes (QA inbox outside production).
   Expected: **exactly one** delay email per order whose date moved later,
   naming only variant 1. None for variant 2.
4. Run the same batch and date again. Expected: `Already as requested`, no
   second email.
5. Move variant 2 of order C to the same new date.
   Expected: done. Run `Check` and **record whether Shopify merged the two
   fulfillment orders into one** (the reference says it may). Either way the
   app must report `Changed` and one delay email for variant 2.
6. Change the date back to an earlier one. Expected: done, no delay email.
7. In the app's mail log / `delays` table confirm one row per reschedule, and
   in the Partner Dashboard webhook log that
   `fulfillment_orders/rescheduled` was delivered for each one.

### Step 6. Separate preorder items

1. New order like B, still scheduled. Select it, "Separate preorder items from
   in-stock items", Confirm.
2. `Check`. Expected: two fulfillment orders, same `status` and `fulfillAt` as
   before, quantities add up to the original, nothing `OPEN` that was not
   `OPEN` before. Record whether the response's fulfillment order IDs changed
   (`replacementFulfillmentOrder`).
3. Repeat. Expected: `Already as requested`.

### Step 7. Staff permissions

1. Staff member with Orders access but **without** "Fulfill and ship orders":
   run "Hold" on a fresh order.
   Expected: `Failed. Your account or this app is not allowed to manage fulfillment for this store.`
   and `Check` unchanged. (Shopify, not the app, enforces this permission.)
2. Staff member without Orders access: the panel is not shown.

### Step 8. Interruptions and two people at once

1. Select about 30 orders, "Hold", Confirm, and close the browser tab while
   the progress bar is moving.
2. Reopen the app. Expected: a line `Unfinished: Hold preorder items, n of 30 orders`
   with Continue. Press it. Expected: the rest is processed; orders done
   before the interruption are not touched again (one hold each in `Check`).
3. Open the app in two browsers as two staff members, select the same 10
   orders in both, and Confirm "Hold" in both within a second.
   Expected: every order has exactly one hold; one job reports `Changed`,
   the other `Already as requested`.
4. Turn the network off (DevTools, Offline) during a job, wait 10 seconds,
   turn it on. Expected: the job continues or shows Continue; no order ends
   up with two holds or two splits.

### Step 9. Large orders

1. Create a draft order with 25 different line items, one of them the
   preorder variant, and complete it. Run "Hold".
   Expected: the preorder line is held alone, the other 24 lines stay in one
   ready fulfillment order.
2. In GraphiQL run the app's first-page query shape (the `Check` query with
   `fulfillmentOrders(first: 8)` and `lineItems(first: 20)` plus the order's
   `lineItems(first: 50)`) with the header `Shopify-GraphQL-Cost-Debug: 1`.
   Expected: `requestedQueryCost` below 1000.
3. Run `Check` on an order, hold it in the admin, run `Check` again.
   Record whether **`order.updatedAt` changed** and whether the fulfillment
   order's `updatedAt` changed. The page-by-page read relies on these two
   timestamps to notice a change between pages; if `order.updatedAt` does not
   move on fulfillment order changes, tell the developer (the duplicate-ID
   check and Shopify's own validation remain, but the stamp must be replaced).

### Step 10. Fulfillment services

1. Order E (assigned to the fulfillment-service location): "Check" in the
   order list and "Hold".
   Expected without `read_third_party_fulfillment_orders`:
   `Not changed. The preorder items are handled by a fulfillment service or are not accessible to this app.`
   Expected with that scope: `A fulfillment service handles these items…`.
   Nothing changes in Shopify either way.
2. Record what `assignedLocation.location.fulfillmentService.type` returns
   for your own location (`null` expected) and for the service location
   (`THIRD_PARTY` expected), and whether the staff token may read it at all
   (the `FulfillmentService` object needs a fulfillment or product scope;
   without it the app falls back to request status and supported actions).

### Step 11. Held together (informational, the engine refuses this today)

1. Hold order C whole (no batch filter), then run `Check`.
2. Record whether the `ON_HOLD` fulfillment order lists `SPLIT`.
3. From the batch list release only variant 1.
   Expected: `Not changed. These items are on hold together with items outside this selection.`
4. If the merchant needs per-variant release of a held order, try
   `fulfillmentOrderSplit` on the held fulfillment order in GraphiQL on a
   throwaway order and record **which part keeps the hold**. The engine can
   only be relaxed once that is known.

### Step 12. The panel in the embedded admin

1. Open the app inside Shopify admin in Chrome, Safari and the Shopify mobile
   app. Check the panel with the browser language set to English, French and
   Spanish: every label, every result reason from steps 2 to 11.
2. Keyboard only: Tab to "Review selection", Enter, focus lands on Confirm.
   Screen reader: the status line is announced when a job finishes.

### Step 13. Privacy

1. Send `customers/redact` for a buyer of a processed order (Partner
   Dashboard, or wait for the real one), then check the job in the panel no
   longer lists that order.
2. Thirty days after a job, its row is gone (or set the clock in staging).

## 3. Checked against the 2026-10 reference (no store needed)

Confirmed unchanged:

- `fulfillmentOrderHold(id:, fulfillmentHold:)` with
  `FulfillmentOrderHoldInput { reason!, reasonNotes, notifyMerchant, handle, externalId, fulfillmentOrderLineItems }`;
  payload `fulfillmentHold`, `fulfillmentOrder`, `remainingFulfillmentOrder`,
  `userErrors`. `INVENTORY_OUT_OF_STOCK` is a valid `FulfillmentHoldReason`
  (others: `AWAITING_PAYMENT`, `AWAITING_RETURN_ITEMS`, `HIGH_RISK_OF_FRAUD`,
  `INCORRECT_ADDRESS`, `ONLINE_STORE_POST_PURCHASE_CROSS_SELL`, `OTHER`,
  `UNKNOWN_DELIVERY_DATE`). Since 2025-01 a fulfillment order can carry
  several holds, 10 per app; a handle is unique per app and fulfillment
  order (max 64 characters); naming line items is refused on a fulfillment
  order that is already on hold.
- `fulfillmentOrderReleaseHold(id:, holdIds:, externalId:)`; payload
  `fulfillmentOrder`, `userErrors`. **Without `holdIds` every hold is
  released.** After the only hold is released the status is `OPEN`; with
  another hold left it stays `ON_HOLD`.
- `fulfillmentOrderSplit(fulfillmentOrderSplits: [{ fulfillmentOrderId, fulfillmentOrderLineItems: [{ id, quantity }] }])`;
  payload `fulfillmentOrderSplits { fulfillmentOrder remainingFulfillmentOrder replacementFulfillmentOrder }`.
  The named lines move to the new (`remainingFulfillmentOrder`) one.
- `fulfillmentOrderReschedule(id:, fulfillAt:)`: only `SCHEDULED`, only a
  future time; the result may be a **merged** fulfillment order.
- `fulfillmentOrderOpen(id:)`: "Marks a scheduled fulfillment order as open";
  payload `fulfillmentOrder` and `userErrors` of plain `UserError` (no
  `code`). A fulfillment order on hold cannot be opened.
- `FulfillmentOrderStatus`: `CANCELLED`, `CLOSED`, `IN_PROGRESS`,
  `INCOMPLETE`, `ON_HOLD`, `OPEN`, `SCHEDULED`.
- `FulfillmentOrderAction`: `CANCEL_FULFILLMENT_ORDER`, `CREATE_FULFILLMENT`,
  `EXTERNAL`, `HOLD`, `MARK_AS_OPEN`, `MERGE`, `MOVE`, `RELEASE_HOLD`,
  `REPORT_PROGRESS`, `REQUEST_CANCELLATION`, `REQUEST_FULFILLMENT`, `SPLIT`.
- `FulfillmentServiceType`: `GIFT_CARD`, `MANUAL`, `THIRD_PARTY` (the engine
  treats everything but `MANUAL` and "no service" as not its own).
- `FulfillmentHold { id handle reason reasonNotes displayReason heldByApp heldByRequestingApp }`.
- Scopes: all five mutations need `write_merchant_managed_fulfillment_orders`
  (or the third-party write scope) **and** the staff permission
  `fulfill_and_ship_orders`.
- Webhook `fulfillment_orders/rescheduled`, payload
  `{ fulfillment_order: { id, status, fulfill_at } }`; when a merge happened
  the merged fulfillment order is the one in the body.

Corrected in code and in the test fake:

- Typed user errors (`field message code`) are now requested on hold,
  release, split and reschedule; open keeps `field message` only.
- `holdIds` is a required variable and a release without IDs can never be sent.
- The split payload also selects `replacementFulfillmentOrder`.
- The fake now refuses what Shopify refuses (open on a held or open
  fulfillment order, reschedule of a non-scheduled one or to the past,
  duplicate handle, the 10-hold limit, line items on an already held one,
  invalid quantities), releases every hold when `holdIds` is missing, and can
  merge on reschedule.

Not stated by the reference (hence steps 1, 2.5, 3.2, 5.5, 6.2, 9.3, 11):
which actions a scheduled fulfillment order supports; the status after a
release when the hold was placed on a scheduled one; which part of a partial
hold keeps the ID; when exactly a reschedule merges; what a split does to
holds; whether `Order.updatedAt` moves with fulfillment order changes.

## 4. Owner actions

- Grant `write_merchant_managed_fulfillment_orders` in the Partner Dashboard
  and the deployed app configuration (optional block in
  `shopify.app.example.toml`); merchants must approve the new scope.
- Optional: `read_third_party_fulfillment_orders` for the clearer
  "third party" message (step 10).
- Decide on the two-step hold for scheduled items (step 1).
- Out of scope, as built: no cancel, refund or mark-as-fulfilled from the app;
  a job only advances while a staff member's browser drives it (the worker
  only confirms unproven writes by reading).
