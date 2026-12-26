# Changes since 1575651

- Fixed stale refund replays and premature settlement reporting. Added order-specific cancellation coverage, restricted renewal processing, erasure and export handling.
- Fixed collection retries after rescheduling or line removal and mixed-plan intake during publication. Applied billing consent at usage time.
- Unified requested quantities, enforced rejoin limits, corrected pending signup feedback and revalidated quick-order prices.
- Repaired Liquid parsing, extracted shared payment and dialog markup, and reduced both theme scripts below 10,000 bytes. The order erasure test now checks the identifier fields directly.

## ThemeLizard staging version 28

- Released the Shopify extension bundle and verified both full and mixed buyer cancellations through emailed links on the development store.
- Reserve credits in `PENDING`, `AWAITING_RESPONSE` and `UNKNOWN` against the original payment. Require settlement before showing refund success in customer accounts.
- Changed the buyer review message in English, French and Spanish so it does not claim the merchant received an email.
