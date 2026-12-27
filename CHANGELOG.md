# Changes since 1575651

## December 27, 2026 UTC · Staging versions 34 and 35

- Fixed the staging email test runner when signup policies and scheduled alerts are both enabled. Added coverage for signed outcomes, cleanup and duplicate prevention.
- Verified the authenticated account block on ThemeLizard order #1016. Shopify returned a single successful $13.07 test refund, zero net and no shipment. Restored the previous layout.
- Blocked quick checkout while configured cart review is unavailable. Protected existing cart lines after plan changes.
- Stopped read-only staff from queueing writes. Invalidated stale buyer sessions and account responses. Corrected the label in Shopify’s Order status editor.
- Explained external checkout restrictions separately from plan changes. Separated incomplete test history from live reporting and added a scoped owner review.
- Added the [local release board](tools/release-board.md) and [ThemeLizard verification](docs/verification/beta-ticket-review.md). The test layout was reverted. No public release.

## December 26, 2026 · Staging version 33

- Verified full and mixed buyer cancellations, separate refund amounts and cleanup, plus the inventory-to-email journey on ThemeLizard. See the [test record](docs/verification/combined-staging.md).
- Updated the separate private inspector to check the signup configuration read without permitting signup submissions. Both preview themes passed. The published product template still lacks the block.
- Merged the parallel features and staging fixes. Kept the mixed-order refusal, consent controls and market checks, plus direct staff actions, scheduled balance updates and expanded translations.
- Fixed POS response validation, quantity preservation and translated confirmation prompts. Rechecked all four Shopify translation keys for stock and delay messages.
- Separated theme editor guidance from the main product block. Removed unverified claims about inventory stopping at zero. Keep the pilot limited to sold-out products with sufficient fulfillment capacity.

## December 26, 2026 · Staging version 32

- Block scheduled fulfillment opening when Shopify could merge it with an open group. Check all unfulfilled quantities on each read. Explain when a removed hold leaves a preorder scheduled.
- Fix waitlist confirmations in English, French and Spanish. The request starts after an explicit confirmation. Buyers asking for any returning option no longer see an arbitrary variant name.
- Check one incomplete product directly after catalog pagination and guard against conflicting sibling counts.
- Released Flow, two inactive validation Functions and the POS tile. Fixed owner controls, storefront confirmation, subscriber imports, rejoin withdrawal, reporting and the standalone Dawn action.
- Hardened API pagination and key scope checks, trigger delivery, translation publishing, metafield cleanup and initial waitlist usage accounting.
- Added a [row-by-row status report](docs/verification/blue-activation.md). The earlier release evidence below remains specific to version 28.
- Verified collection signup through Shopify Flow, both targeting engines and a discounted Dawn cart. The product protection and restoration checks now inspect the group connection even when Shopify reports a count of zero. The attribution privacy regression checks the entire stored record.

## Earlier review fixes

- Fixed stale refund replays and premature settlement reporting. Added order-specific cancellation coverage, restricted renewal processing, erasure and export handling.
- Fixed collection retries after rescheduling or line removal and mixed-plan intake during publication. Applied billing consent at usage time.
- Unified requested quantities, enforced rejoin limits, corrected pending signup feedback and revalidated quick-order prices.
- Repaired Liquid parsing, extracted shared payment and dialog markup, and reduced both theme scripts below 10,000 bytes. The order erasure test now checks the identifier fields directly.

## Merge with the feature branch

- Merged with merchant order administration, wholesale preorders, the 24-language pages, market rules on every block, SMS billing, Klaviyo SMS, customer sync, the cart drawer terms embed, balance date changes and self-serve launches.
- Retained both cancellation modes. The merged build requires a valid grant by default, including for the cancellation worker. A missing or invalid setting cannot opt a shop out of order-level checks.
- The merchant's line refund reserves `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` credits and reports a refund as arrived only on successful transactions, like the buyer path.
- A `cancellation_requests` table from either line is migrated without losing a row or a column. The buyer review message changed in the other 21 languages as well.
- `quick.js` carries the market path and wording at 9,995 bytes. Every script budget is the smallest round number above its built size.

## ThemeLizard staging version 28

- Released the Shopify extension bundle and verified both full and mixed buyer cancellations through emailed links on the development store.
- Reserve credits in `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` against the original payment. Require settlement before showing refund success in customer accounts.
- Changed the buyer review message in English, French and Spanish so it does not claim the merchant received an email.
