# Release checks

## Closed beta · Shopify version 35

Use the [seven-ticket review](docs/verification/beta-ticket-review.md) and [board instructions](tools/release-board.md) for current evidence.

- [x] 356. Test the protected cart and retained checkout on the approved paths. Reverse all temporary changes.
- [x] 357. Verify Ocean’s existing external protection without taking ownership.
- [x] 358. Measure temporary published placement on both Duo variants, inspect both products’ channels and verify restoration.
- [x] 359. Complete the authorized automated staff and phone checks. Genuine restricted staff and physical mobile checks remain deferred.
- [ ] 360. Verify the signed-in customer’s cancellation, test refund, zero balance and cleanup on the actual Order status block. Confirm the impact of the paused rollout before saving.
- [x] 361. Reconcile the omitted QA line and separate incomplete test history from live figures. Shopify still lacks its source ID.
- [ ] 362. Verify the sender in an isolated team before configuring the staging webhook, then run one delivery and one bounce and confirm cleanup.

Launch also requires a persistent live block, fresh proof on every participating variant, channel approval, independent release review and explicit permission. Keep enrollment closed.

## Staging version 33

- [x] Combine both branches, resolve 16 conflicts, run the application and inspector suites, release to staging and verify closed access.
- [x] Verify both dated plans, buyer cancellation and refunds for #1014 and #1015. Reconcile the mixed order before removing the regular line. Confirm both orders have zero due and zero shipments.
- [x] Verify Cedar signup, confirmation, the inventory webhook, one correct restock delivery and withdrawal. Restore stock and signup settings.
- [x] Resolve the inspector's configuration read failure. Verify both variants in both previews and the missing block on the main theme.

## Staging version 32

- [x] Verify effective grants, POS packaging, Shopify release, runtime hashes and closed access.
- [x] Complete Cedar opt-in, quantity, consent, restock, rejoin, SDK and featured signup checks. Revoke both keys, withdraw test signups and restore Dawn.
- [x] Complete approved digest, French HTML, read-only targeting and temporary metadata checks.
- [x] Exercise one log-only Shopify Flow workflow from collection signup through withdrawal and uninstall.
- [x] Test temporary product targeting, discount-only pricing, the no-plan rejection and the unpaid Dawn cart. Restore all fixtures.
- [x] Require a live product group connection before changing product-wide checkout and verify both read shapes.
- [x] Verify first-publication and any-option email delivery, remove both requests, restore both Dawn previews and delete the temporary product.
- [x] Reproduce incomplete catalog reads and verify the bounded direct query for QA Duo.
- [x] Reconcile the #1011 reschedule, hold, release, date-change notification, refund and inventory restoration.
- [x] Verify the #1012 mixed-order refusals and #1013 preorder hold and release. Confirm test refunds, zero net payments, closed groups, stock restoration and no shipments.
- [ ] Verify a real split on a shared fulfillment order, multi-order batches, interrupted work and restricted staff separately.
- [ ] Close the individual gaps in the [55-row verification record](docs/verification/blue-activation.md). Preserve the distinction between a local test, a provider response and a full store workflow.
- [ ] Keep checkout validation inactive. A finite inventory promise needs a supported Shopify mechanism and a successful contention test.

## Version 28 verified on ThemeLizard

- [x] Release the approved version, check network access, effective order permissions, the IP allowlist and webhook configuration.
- [x] Use the unpublished Dawn preview for one fully prepaid preorder and a second variant in a mixed cart. Verify the scheduled fulfillments, signed confirmation emails, self-cancellation, refund transactions and the two dashboard rows. See [test evidence](TESTING.md).
- [x] Reopen the two buyer links and replay both completed requests on the updated server. Compare Shopify's ledger and app attempt counts.
- [x] Check the Shopify transaction histories again after ten minutes. Refund the remaining standard items separately for cleanup and verify that both test orders have zero balances and closed fulfillment.

## Still required before wider release

- Verify the customer-account block on an authenticated Shopify order status page, including ownership checks and placement. Capture the reviewer walkthrough. The signed email portal was exercised independently.
- Complete the remaining [store checks](docs/verification.md), including partial fulfillment, prior edits, other currencies, delayed gateway settlement, deposits, billing, device coverage, quick-add price changes and additional theme placements. Verify merchant notifications in an authorized delivery environment.
- Confirm explicit continuing authority and cutoffs for every historical agreement being carried forward. Rehearse [rollover](docs/verification/cancellation-rollover.md) and check access for older open orders before changing any binding terms.
- Keep the order-level cancellation check on. Before any agreement change, confirm all open orders retain coverage through renewal. No exception was enabled in staging.
- Keep merchant access closed. App Store review and production rollout remain separate decisions.
