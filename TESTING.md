# Evidence for the ten review findings

## Local checks

Node 24.22.3, locked dependencies and the original external private rehearsal fixture. All 2,130 tests passed with zero skips using `PS_THEME_RENDER=1 node --test` and the installed Shopify theme LiquidJS package. This includes the new refund, deposit, consent, rollover, erasure, quantity, rejoin, quick-price and confirmation regressions. The two standalone refund failures from review also pass. Earlier integration runs caught a missing privacy export and a flaky substring test. Both were corrected and rechecked.

`node extensions/storefront-source/build.mjs --check` passed. The final quick and stock scripts measure 9,901 and 9,941 bytes. All 20 checked Admin operations validated against the 2026-10 GraphQL schema. CLI 5.2.9 validated the isolated staging configuration and built four extensions with no remaining theme errors or warnings.

## Staging observations

The encrypted backup rehearsal verified a single store and three plans. Railway successfully deployed the isolated 194-file runtime to the staging service. Health returned 200. Invalid cancellation links returned 404. Unauthenticated buyer-account, admin and webhook requests returned 401. Production continued reporting merchant access closed.

ThemeLizard was verified as a development store using Shopify's test gateway. Nonbinding acceptance of the updated test documents opened the embedded dashboard and was independently verified on the service. The three existing QA preorder variants remained accessible.

Shopify created version 28 but withheld release pending extension network access. Version 27 was the last verified active version. No new payment, cancellation or refund has been submitted. The component tests above do not establish live payment or Shopify review outcomes.
