# Changes since 1575651

- Fixed stale refund replays and premature settlement reporting. Added order-specific cancellation coverage, restricted renewal processing, erasure and export handling.
- Fixed collection retries after rescheduling or line removal and mixed-plan intake during publication. Applied billing consent at usage time.
- Unified requested quantities, enforced rejoin limits, corrected pending signup feedback and revalidated quick-order prices.
- Repaired Liquid parsing, extracted shared payment and dialog markup, and reduced both theme scripts below 10,000 bytes. The order erasure test now checks the identifier fields directly.

## Merge with the feature branch

- Merged with merchant order administration, wholesale preorders, the 24-language pages, market rules on every block, SMS billing, Klaviyo SMS, customer sync, the cart drawer terms embed, balance date changes and self-serve launches.
- Buyer cancellation is no longer closed by a store's agreement state. The order-bound grant check applies to the buyer routes and the cancellation worker only with `CANCELLATION_REQUIRE_GRANT=1`. Order confirmations and the restricted renewal worker use it as before.
- The merchant's line refund reserves `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` credits and reports a refund as arrived only on successful transactions, like the buyer path.
- A `cancellation_requests` table from either line is migrated without losing a row or a column. The buyer review message changed in the other 21 languages as well.
- `quick.js` carries the market path and wording at 9,995 bytes. Every script budget is the smallest round number above its built size.

## ThemeLizard staging version 28

- Released the Shopify extension bundle and verified both full and mixed buyer cancellations through emailed links on the development store.
- Reserve credits in `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` against the original payment. Require settlement before showing refund success in customer accounts.
- Changed the buyer review message in English, French and Spanish so it does not claim the merchant received an email.
