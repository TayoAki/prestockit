# ThemeLizard beta verification

December 27, 2026 UTC. The pilot is closed. Use the [private ticket board](../../tools/release-board.md) to record further checks. It never changes a store setting.

The [Marshal Factory architecture](https://github.com/ski043/marshal-factory-v2/blob/main/docs/architecture.md) informed the ticket history and the separate queue for work waiting on access. Here, the source of truth is the local Markdown tracker. The generated HTML has no credentials or deployment capability.

## What each ticket establishes

| Ticket | Result | Remaining limit |
| --- | --- | --- |
| 356 · Protected carts | Passed the two draft themes, plan changes, native form and saved checkout tests below. | Other channels, third-party buttons, actual wallet payments and a payment attempt after pause remain untested. |
| 357 · Ocean | Confirmed the existing Shopify restriction is manual. The embedded dashboard now explains why the app cannot take ownership. | Preserve the restriction. Do not adopt it or remove it automatically. |
| 358 · Placement and channels | Both Duo variants passed desktop and mobile measurement on the published template during the authorized test. Reviewed both Duo and Ocean in Shopify Admin. | The original template was restored and has no block. No approval was issued. Both products still showed pending Shopify Catalog eligibility. |
| 359 · Staff and phones | Passed the authorized automated scope. Read-only staff cannot queue or resume fulfillment writes or issue refunds. | The owner deferred actual restricted staff login, physical iOS and Android checks. |
| 360 · Account cancellation | The signed-in buyer cancelled #1016 through the PreStockIt block without merchant intervention. Verified a single $13.07 refund and zero net. | The original zero-block layout was restored. Re-enable the block for an approved rollout. |
| 361 · History | The owner review exposed one excluded line on #1004. Live figures remain independent. | The source ID is still missing. Never reconstruct the amount or plan from the title. |
| 362 · Delivery events | Signature, scope, replay, suppression and queue tests passed. | The only available Resend team also handles SignuDoc and monitoring. No shared webhook was created. No live test messages were sent. |

## Checkout and cleanup

1. Missing and wrong-size adds for Amber and Slate returned HTTP 422 with two ordinary units untouched. A valid mixed cart held both distinct allocations. Removing a plan or replacing it with the other size’s plan returned 422 without changing any line. Removing just Amber preserved Slate and both ordinary units. Confirmed the disposable cart was empty after cleanup.
2. Shopify throttled the first sessions. The first anonymous session ended without a confirmed clear. No order was placed. The successful run used an initially empty cart and a slower request cadence.
3. Browser showed January 5 for Amber and January 12 for Slate on Dawn and Vaquxy. Neither offered an ordinary purchase or Buy it now on the protected product. The Dawn card linked to details. Vaquxy offered Quick shop on Standard and only full details on Duo. On one transient lookup failure Dawn withheld the purchase control and recovered through Check availability again. No wallet transaction was attempted.
4. The isolated product had zero tracked inventory, a product-wide plan requirement and a single full-price February 10 plan on Small. Only Small allowed continued selling. Shopify returned a publication timestamp but no onlineStoreUrl. The test used the exact Online Store page confirmed in the admin and independently loaded in Browser. This exception was confined to the temporary operation journal. No store enrollment, launch gate or production URL logic changed.
5. Script-free adds without a plan and a Large add with Small’s plan returned 422. Both direct size links returned 410. The valid Small form returned 302, retained the allocation and reached a dated checkout. There was no payment.
6. After pause, Shopify removed the group and emptied the original cart. The saved URL still returned initial checkout HTML with an old product title, a disabled submit button and no date. Browser followed that same URL twice. Both visits ended at the store homepage without an active checkout. A separate cart read was empty. The homepage still recommended the product. That is distinct from a payable line. Both sizes rejected retired and missing plans with 422.
7. Restored both policies to DENY, retired the product to draft, deleted it and verified absence by ID and handle. Staging retained two inactive catalog records with no URL, plan or group, as expected after sync. No existing plan, order or inventory quantity was changed.

## Verification boundaries

- Shopify version 34 and the Railway staging runtime carried the functional changes. Compared all 272 runtime files to the candidate after normalizing the approved public build identifiers. The release preserved 18 extension identities, 13 scope entries and 13 webhook topic bindings. No validation rule or workflow was enabled.
- The isolated Railway inspector found one mounted, visible block on each Duo variant at both 1366 × 900 and 390 × 844. The original published product template was restored byte for byte. Two independent pulls matched its SHA-256 digest `9a3f8f4b5f96562fb382fd05b7ece68fe294500a436fba48d16d637030c5faf1`. Both live selections then measured zero blocks. Both Dawn preview selections still measured one. A preview is never launch evidence.
- Online Store was the sole selectable sales channel on both products. Neither had a selected catalog. Agentic listed Shopify Catalog eligibility as pending on both. No channel confirmation was recorded. Require a fresh review before activation. Verify all three active variants on the actual template that will be used.
- Browser confirmed the updated Ocean guidance and the owner-only report link. Before #1016, the default 30-day view showed zero live orders and no live omission. The test scope showed 13 attributable orders, 14 original units and one excluded line on #1004. The earlier QA record documents a refunded Cedar line. It cannot supply the missing source identifier. Test history remains partial.
- The Order status editor initially displayed the literal key `t:name`. Version 35 changed only the merchant-facing label in the released configuration. Browser confirmed “PreStockIt manage preorder” in the editor and the Order status target. Added and undid an unsaved preview. The editor returned to zero instances with Save disabled. Shopify warned that saving the active configuration could affect the paused rollout’s reporting. The owner subsequently authorized a temporary save, test payment and reversal. The results below extend the [earlier email-link tests](combined-staging.md).
- Live event verification requires the isolated sender and its endpoint-specific signing secret. The staging readiness check returned false. Only use the two authorized delivery and bounce cases once isolation is proven. Verify suppression, duplicate receipts, withdrawal and cleanup before closing the ticket.

## Signed-in buyer cancellation

The approved test used Shopify staging version 35 on the ThemeLizard development store. No production changes or real payments were made. Shopify records the order on December 26 in shop time and December 27, 2026 UTC.

1. Browser confirmed the authenticated QA buyer matched the checkout, the cart started empty and marketing was unchecked. The active Order status editor initially showed zero added blocks. Saved one PreStockIt block and verified it persisted on reload.
2. Ordered one QA Duo Amber through Shopify’s Test Payment Gateway. The checkout showed $12.00 plus $1.07 tax, paid in full. Shopify returned the expected selling plan 22299050020 and one scheduled fulfillment for January 5, 2027 at 12:00 UTC.
3. The buyer opened #1016 in their signed-in order history. PreStockIt displayed the correct line, quantity, dispatch date and refund amount. The buyer selected **Cancel preorder** and confirmed once. No merchant action was required. The block confirmed the refund. Reloading showed an already-cancelled state and no second cancellation action.
4. Two independent Shopify reads showed one successful authorization, one capture linked to it and exactly one successful $13.07 refund linked to that capture. All three transactions were test transactions. Net payment and outstanding balance were both $0.00. The fulfillment group was closed and no shipment was created. The staging receipt recorded the account as the source, a full cancellation, the original line and quantity, and a verified refund.
5. Removed only the temporary block, saved and reloaded the editor. The active Order status target again showed zero added blocks and Save disabled. The buyer page no longer displayed the app block and still showed the refund. The rollout remained paused. Its reporting impact was not measured.
6. The embedded test-order view showed #1016 as refunded and cancelled with zero due, 14 attributable test orders and 15 original units. The pre-existing exclusion on #1004 remained visible. The live view had zero orders and no missing plan IDs. Production health reported merchant access closed.

## Isolated Resend delivery and bounce · 362

Browser confirmed the current team also sends SignuDoc and monitor messages. Resend offered only an endpoint and event selection on the webhook form. The form was dismissed without saving. The new-team screen required a paid plan. The existing team and sender were left untouched.

The read-only staging check confirmed the single ThemeLizard tenant and expected QA recipient. Cedar was eligible, neither test had a reservation and neither had a receipt. The unconfigured endpoint rejected the unsigned probe with HTTP 503. No provider delivery claim follows from this check.

The operator formerly used storefront signup and alert scheduling flags in an in-memory queue without the feature tables. With both staging flags enabled, it could reserve both jobs and then fail before the first provider request. The isolated queue now ignores those two policies. The actual store configuration, recipient checks and the one-shot reservation guard are unchanged. The regression uses both flags, exercises delivery and bounce callbacks, verifies withdrawal and refuses a second send.

### Controlled verification sequence

1. Confirm the active team is dedicated to PreStockIt staging. Verify the sender domain and set a domain-restricted sending key. Use the staging endpoint `/hooks/resend` for `email.delivered` and `email.bounced` only. Never configure the shared team for this check.
2. Configure `RESEND_WEBHOOK_SOURCE` as `isolated-staging-team`, `RESEND_WEBHOOK_SENDER` as the exact bare address in `MAIL_FROM` and `RESEND_WEBHOOK_SECRET` as the signing secret for this specific endpoint. Store secrets in the staging service only. Require the signed endpoint to reject an unsigned POST with HTTP 401 before sending.
3. Use a private copy of `tools/verify-resend.mjs` bound to the approved Shopify staging client and the SHA-256 digest of the lowercased approved recipient. The tool checks the staging service, database path and recipient. Run `--check` from the app container. Continue only if ready, an eligible variant exists, and both jobs are absent.
4. Invoke `--send-approved-pair` once. The destinations are the approved QA inbox and Resend’s test bounce address. If interrupted, use only `--check`. Never clear reservations or repeat an uncertain send. Confirm one delivered and one bounced outcome via signed callbacks. Provider acceptance alone does not prove either.
5. Compare receipt counts before and after a controlled duplicate callback. Save only sanitized outcomes before `--withdraw` removes the temporary delivery registration. Confirm repeat withdrawal makes no additional change. The test bounce has no customer registration. Verify that it leaves buyer suppression untouched. Real subscriber suppression is separately covered by automated tests.
