# Changes since 1575651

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

## ThemeLizard staging version 28

- Released the Shopify extension bundle and verified both full and mixed buyer cancellations through emailed links on the development store.
- Reserve credits in `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` against the original payment. Require settlement before showing refund success in customer accounts.
- Changed the buyer review message in English, French and Spanish so it does not claim the merchant received an email.
