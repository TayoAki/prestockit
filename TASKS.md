# Release checks after staging version 28

## Verified on ThemeLizard

- [x] Release the approved version, check network access, effective order permissions, the IP allowlist and webhook configuration.
- [x] Use the unpublished Dawn preview for one fully prepaid preorder and a second variant in a mixed cart. Verify the scheduled fulfillments, signed confirmation emails, self-cancellation, refund transactions and the two dashboard rows. See [test evidence](TESTING.md).
- [x] Reopen the two buyer links and replay both completed requests on the updated server. Compare Shopify's ledger and app attempt counts.
- [x] Check the Shopify transaction histories again after ten minutes. Refund the remaining standard items separately for cleanup and verify that both test orders have zero balances and closed fulfillment.

## Still required before wider release

- Verify the customer-account block on an authenticated Shopify order status page, including ownership checks and placement. Capture the reviewer walkthrough. The signed email portal was exercised independently.
- Complete the remaining [store checks](docs/verification.md), including partial fulfillment, prior edits, other currencies, delayed gateway settlement, deposits, billing, device coverage, quick-add price changes and stock signup. Verify merchant notifications in an authorized delivery environment.
- Confirm explicit continuing authority and cutoffs for every historical agreement being carried forward. Rehearse [rollover](docs/verification/cancellation-rollover.md) and check access for older open orders before changing any binding terms.
- The parallel cancellation changes are merged. The order-bound authorization checks and the restricted renewal worker stayed together. Following the owner decision that a buyer must be able to cancel whatever the store's agreement state (review requirement 5.4.8), the order-bound check refuses a buyer's cancellation only with `CANCELLATION_REQUIRE_GRANT=1`; it is off by default, so the staging behaviour of version 28 (refuse without a grant) needs that variable. Decide which mode each deployment runs before the next agreement revision.
- Keep merchant access closed. App Store review and production rollout remain separate decisions.
