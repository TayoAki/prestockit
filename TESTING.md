# Verification history

## Version 35 · December 27, 2026 UTC

The [Resend operator check](docs/verification/beta-ticket-review.md#isolated-resend-delivery-and-bounce--362) passed 127 email-related tests, including the 25 focused isolation, callback, operator and race tests. The staging preflight was read-only. The paid team and its live delivery and bounce checks are still pending.

[Signed-in buyer verification](docs/verification/beta-ticket-review.md#signed-in-buyer-cancellation) passed for #1016. The original Order status layout was restored. The focused application and mail rerun passed 137 tests with zero skips. The local ticketing suite passed all 10 tests. The isolated live email test remains pending.

The first staging candidate passed 2,442 application tests. A fresh Shopify editor exposed an untranslated block label. The added regression failed before the change. The final Node 24.22.3 run with `PS_THEME_RENDER=1 npm test` passed 2,443 with zero failures, skips, cancellations or pending tests. The storefront asset check passed. The separate inspector suite passed 42 tests against the candidate assets and `python3 tools/test_release_board.py` passed 10 tests in temporary directories.

Focused counts overlap. The final account and cancellation group passed 113. Restricted staff and fulfillment passed 99, automated phone layouts and recovery passed 65, and the mail isolation group passed 24. These are automated checks. Read [the store verification record](docs/verification/beta-ticket-review.md) for the independent Shopify observations, cleanup and unresolved tests.

## Version 33 · December 26, 2026

On Node 24.22.3, both full runs with Liquid rendering passed 2,430 tests with zero failures, skips, cancellations or pending tests. The separate inspector suite passed 42 tests with the release assets. Four authenticated preview measurements passed after a configuration-read fix. The live theme correctly reported the missing block. [Verification and remaining risks](docs/verification/combined-staging.md) includes test orders #1014 and #1015 and the Cedar alert.

### Reproduction

Run the full suite as below using the approved private fixture. Verify the fixture digest before linking it into the ignored rehearsal path. Compare the runtime manifest, app scopes, webhook bindings and extension identities against [the combined release record](docs/verification/combined-staging.md). Never replay a one-time store test from an earlier release.

## Version 32 · December 26, 2026

The final Node 24.22.3 run with locked dependencies, Liquid rendering and the private external rehearsal fixture passed 2,205 tests with no failures, cancellations or skips. Run `PS_THEME_RENDER=1 node --test`, then `node extensions/storefront-source/build.mjs --check` and `git diff --check`. The quick asset is 9,908 bytes raw and 3,926 compressed. The stock asset is 9,941 raw.

Shopify CLI validated and built the staging release. Separately, 25 ordinary compiled Function cases passed and two extreme cases exceeded the execution budget. The suite total excludes these separate stress probes. Read the [activation record](docs/verification/blue-activation.md) for the live tests, isolated checks, limitations and cleanup. Both services answered health checks and production reported closed merchant access. Unauthenticated staging requests to admin, webhooks and both account cancellation endpoints returned 401. An invalid buyer link returned 404.

The live follow-up exercised the collection signup, one Shopify Flow trigger, 11 targeting checks and the 15% pay-in-full discount through an unpaid Dawn cart. The first full run exposed a privacy test that mistook digits in a timestamp for a readable order number. The updated test deliberately recreates the overlap and checks the complete stored row and keyed identifiers. All 15 attribution tests passed. The deployment replaced only `shop.js`. A health request during the staging restart returned 502. After Railway reported success, both health endpoints and the access checks passed. All 190 runtime files matched.

The subsequent waitlist and fulfillment checks ran on Shopify version 32. The final suite includes 44 alert-trigger tests, seven sibling reconciliation tests and 33 fulfillment tests. An earlier suite stalled reading the private PDF while it was offloaded to iCloud. After downloading the existing file, all 13 agreement checks passed separately and the clean full run finished with all 2,205 passing. Keep that private fixture outside the application package and Git.

Resend reported four delivered waitlist messages. Both signed removal links cleared the test records. The second confirmation named the wrong variant. Revised buyer instructions and the option-aware email path were tested without extra deliveries. The live stock notification selected the correct variant. See [the buyer and fulfillment checks](docs/verification/blue-activation.md#first-publication-and-any-option-delivery), including the date change observed on the unrelated regular line during the first hold test. The QA harness issued no second open on that order.

The [fulfillment retest](docs/verification/blue-activation.md#fulfillment-retest-after-the-guard) ran after the guard deployment. All 190 runtime files matched the tested build. Neither unsafe action attempted a write on #1012. The app held and released #1013. Fresh Shopify reads confirmed both test refunds, zero net payments, closed groups, original inventory levels and no shipments. Anonymous access checks passed and production remained closed.

## Version 28 · Ten review findings

## Local checks

Node 24.22.3, locked dependencies and the original external private rehearsal fixture. The final run passed 2,132 tests with zero failures or skips using `PS_THEME_RENDER=1 node --test` and the installed Shopify theme LiquidJS package. This includes the new refund, deposit, consent, rollover, erasure, quantity, rejoin, quick-price and confirmation regressions. The two standalone refund failures from review also pass. Earlier integration runs caught a missing privacy export and a flaky substring test. Both were corrected and rechecked.

`node extensions/storefront-source/build.mjs --check` passed. The final quick and stock scripts measure 9,901 and 9,941 bytes. All 20 checked Admin operations validated against the 2026-10 GraphQL schema. CLI 5.2.9 validated the isolated staging configuration and built four extensions with no remaining theme errors or warnings.

## Staging observations

The encrypted backup rehearsal verified a single store and three plans. Railway successfully deployed the isolated 194-file runtime to the staging service. Health returned 200. Invalid cancellation links returned 404. Unauthenticated buyer-account, admin and webhook requests returned 401. Production continued reporting merchant access closed.

ThemeLizard was verified as a development store using Shopify's test gateway. Nonbinding acceptance of the updated test documents opened the embedded dashboard and was independently verified on the service. The three existing QA preorder variants remained accessible.

## Version 28 on December 26, 2026

After approval, Shopify granted extension network access and activated version 28. An independent pull matched all nine configured scopes and 13 webhook bindings. ThemeLizard granted order writes, edits and customer reads. The Admin API IP allowlist remained enabled. Production stayed closed.

Two test checkouts ran on the unpublished Dawn theme using the test gateway. Both receipts used the QA inbox. Resend reported delivery of each confirmation. The tests opened the actual signed links from the delivered messages in Resend and used the buyer portal to confirm. Neither cancellation required a merchant action.

| Test in USD | Shopify at checkout | Buyer action | Shopify after cancellation |
| --- | --- | --- | --- |
| Preorder only | Amber, January 5 scheduled fulfillment, $13.07 captured | Cancel whole order | Customer cancellation, one successful $13.07 credit to the original capture, $0 net and closed fulfillment |
| Mixed basket | Slate, January 12 scheduled fulfillment, plus two standard units, $17.43 paid | Cancel only Slate | Slate quantity zero, scheduled fulfillment closed, both regular units open with $4.36 paid and nothing due. One successful $13.07 credit to the original sale |

The mixed order had a zero-value refund record in addition to the credit. The app submitted one refund for the overpayment. Count successful money movements by transaction and inspect the remaining lines, outstanding amount and net payment separately. A count of refund records or webhook deliveries alone gives a misleading result.

Shopify admin attributed both refunds to PreStockIt. Its timelines showed an order cancellation email on the full order and order edit and refund notifications on the mixed order. These are Shopify send events. Resend delivery was verified separately for the two PreStockIt confirmations.

The embedded cancellation table showed the correct scope and amount on both rows. Railway application logs showed two create events, two paid events, one cancellation, one edit and three refund events. The app created two confirmation jobs. Merchant notices were skipped by the staging recipient restriction.

After the server update for pending account refunds, both original links still displayed the settled amount. Replaying each completed confirmation returned 303, with the same request identifier, timestamp and refund attempt count. Neither produced an extra credit. Unauthenticated account status, cancellation, webhook and admin requests returned 401. An invalid buyer link returned 404.

## Delayed verification and cleanup

The five-minute and ten-minute Shopify checks each showed exactly one successful refund transaction per order. The remaining two standard items were still open and paid at the ten-minute check. For cleanup only, the operator then cancelled those two units with restocking enabled and the extra notification disabled. Shopify recorded a separate $4.36 credit. Both test orders ended fully refunded, with zero net payment, nothing due and all three fulfillment orders closed. PreStockIt retained the $13.07 amount for the buyer action on each order.

The 194-file staging package matched the local source. The deployed contents of the 186 unchanged runtime files matched their local hashes. The other eight files comprise build inputs and files configured during the Docker build. The public branch excludes the private rehearsal PDF, credentials, live app configuration and buyer links.

## Limits

These were synthetic USD orders with immediate settlement. Uncertain gateway statuses, retries, agreement rollover and customer-account responses were exercised in automated tests. The signed-in order status block, real merchant notices, live deposits and App Store approval remain unverified. See [remaining work](TASKS.md).
