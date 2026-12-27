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
| 360 · Account cancellation | The order status extension is available in Shopify. Session changes, logout, stale results and duplicate requests have regression coverage. | Await the separate buyer login, temporary placement, cancellation, full test refund, zero net and restoration. |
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
- Browser confirmed the updated Ocean guidance and the owner-only report link. The default 30-day view showed zero live orders and no live omission. The test scope showed 13 attributable orders, 14 original units and one excluded line on #1004. The earlier QA record documents a refunded Cedar line. It cannot supply the missing source identifier. Test history remains partial.
- The Order status editor initially displayed the literal key `t:name`. Version 35 changed only the merchant-facing label in the released configuration. Browser confirmed “PreStockIt manage preorder” in the editor and the Order status target. Added and undid an unsaved preview. The editor returned to zero instances with Save disabled. The active configuration is part of a paused rollout. No layout was saved and no new paid test order was created. Prior email-link refund evidence on [version 33](combined-staging.md) cannot verify the authenticated extension.
- Live event verification requires the isolated sender and its endpoint-specific signing secret. The staging readiness check returned false. Only use the two authorized delivery and bounce cases once isolation is proven. Verify suppression, duplicate receipts, withdrawal and cleanup before closing the ticket.
