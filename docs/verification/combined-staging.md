# Combined staging verification

December 26, 2026. ThemeLizard development store only. Public merchant access remains closed.

The release combines `bf1e216` with `2dd739d`. All 16 file conflicts were resolved. The Shopify and Railway releases are independent. No subscription meter, SMS sender, deposit collection, additional customer writes or checkout validation rule was activated. Treat translated copy outside English, French and Spanish as pending review.

## Release boundaries

- Use paid preorders only for tracked, fully sold-out QA products where every accepted order can be fulfilled. The stock-on-hand controls do not establish a strict checkout limit. Mixed-stock and finite runs remain outside this pilot.
- A current agreement or a reviewed continuing grant must cover the purchase. Only an explicit opt-out disables that order-level check. This release preserves the checked mode.
- Do not infer a live integration from the presence of code. The [version 32 record](blue-activation.md) and the [original checkout evidence](../../TESTING.md) remain separate from this run.
- An authenticated order status block, real shared-group splits, delayed settlement, native POS, restricted staff, human language review and provider-specific tests remain release checks. Changing existing due dates requires payment terms access, which was not added.

## What shipped

The application commit is `e81fe06` on `release/combined-staging`. It merges `feat/blue-activation` at `bf1e216` and `claude/practical-johnson-x5dxie` at `2dd739d`. This release did not update main. The [MVP decision](mvp-decision.md) explains which journeys matter for a restricted pilot.

| Check | Evidence |
|---|---|
| Application | Node 24.22.3, locked dependencies, original private fixture and Liquid enabled. Both full runs passed 2,430 of 2,430, including cancellation, inventory, staff, shop isolation and the merged extensions. Zero cancelled, skipped or pending. |
| Theme assets | The generated assets matched source. The seven scripts total 19,049 compressed bytes. The quick action script is 9,973 bytes raw and 3,988 compressed. |
| API contracts | Validated 28 changed Admin operations against the 2026-10 schema, both Partner queries and 24 representative input shapes. Live coverage is limited to the paths below. |
| Railway staging | Deployment `4d226859`. Verified 275 build inputs and 271 deployed file hashes, plus initialization of 32 features, 30 panels and 109 modules with optional flags on and off. A transient startup timeout cleared. |
| Shopify | Version 33 active. Compared 18 extension identities, the 13 configured scope entries and 13 webhook bindings. The release preserved permissions and webhook configuration. Neither validation rule was activated. |
| Access | One staging tenant, ThemeLizard, in QA acceptance mode. The order-level grant check remained enabled. Unsigned calls to admin, webhooks and both account endpoints returned 401. Invalid management link returned 404. Health checks passed and production returned `merchantAccess: false`. |

## Buyer verification on the development store

Both checkouts used Shopify's test gateway in USD, no real payment method, no marketing consent and no shipment. Resend marked each preorder confirmation delivered to the QA inbox. The buyer opened the signed link, reviewed the affected lines and confirmed the refund. The merchant took no action to authorize either preorder cancellation.

| Order | Shopify before cancellation | Buyer action and verified result |
|---|---|---|
| #1014 | Amber, $12 paid in full, plan 22299050020. Scheduled January 5, 2027 at noon UTC. | Whole order cancelled. Exactly one successful $12 test refund. Zero net. |
| #1015 | Slate, $12, plan 22299082788, scheduled January 12, 2027 at noon UTC. Standard, $2, no plan and open separately. Total $14. | Only Slate was removed and refunded. Verified partial refund, $2 net, Standard quantity one and its group still open. Cleanup later cancelled Standard in Shopify, restocked one item and refunded the remaining $2 separately. |

Shopify's API subsequently returned both orders cancelled and refunded, zero net, zero shipments and all fulfillment groups closed. All payments and refunds were test transactions. The test-only report showed both as refunded, cancelled and zero due. Live preorder and unit counts remained zero. The dashboard warns about older lines without selling plan IDs and limits export when coverage is incomplete. These two orders both had the expected plan IDs.

## Cedar restock

- Started with no waiting alerts. On the unpublished Dawn preview, selected sold-out Cedar. Temporarily required confirmation for every shopper. The form disclosed that signup is free and reserves nothing. One request was pending before explicit confirmation.
- Restored the original regional confirmation policy. The confirmation link opened a review step. Confirming activated exactly one alert for Cedar. Verified that the only destination matched the QA inbox before changing inventory.
- Set available stock at one location from zero to one. The inventory webhook was processed. Resend showed a delivered confirmation and one delivered restock email linking to Cedar. The app recorded a single restock attempt and cleared the email and delivery payload. No other recipient was involved.
- Restored Cedar to zero. Pine stayed at zero. The second inventory webhook was processed. The buyer removed the saved details. The app showed no waiting or unconfirmed requests and the database contained zero alerts, pending signups or signup profiles. No theme edits, customer sync or marketing opt-in.
- Delivery evidence came from the provider dashboard. Signed delivery-event ingestion on an isolated provider account remains unverified. This run exercised removal after delivery. It did not repeat the separate pre-send suppression test.

## Placement diagnosis and recovery

The real product template exposed a mismatch between the widget and the separate Railway inspector. Both previews had one visible block but the inspector classified the optional read of translated signup settings as a submission attempt. The widget worked in the actual buyer checkouts. The inspector reproduced the failure locally at both sizes.

The private inspector now verifies one same-shop configuration response per viewport only when the status response enables email and signup options. It validates a locale-only request and checks that the widget received the confirmation text. It still rejects signup submissions, cart writes and checkout attempts. The selector check also verifies the current full-price wording. All 42 inspector tests passed with the merged assets. The private inspector deployment `c3bc97c9` matched all 11 runtime files. The worker and deployment credentials stay outside this public repository.

| Authenticated owner check | Result at 1366 × 900 and 390 × 844 |
|---|---|
| Unpublished Dawn | Amber and Slate each had one visible connected block. |
| Unpublished Vaquxy | Amber and Slate each had one visible connected block. |
| Published default product template | Amber had zero blocks. The editor instructed the merchant to add one in Product information beside the buy buttons. No theme change was made. |

This is an on-demand check. It does not establish continuous scanning, physical phone behavior or alternate checkout protection. Neither draft passed as live proof. Two products need channel review. Three active variants lack fresh published placement evidence. Launch changes remain blocked and existing plans remain in place. The older Ocean sample still requires a selling plan in Shopify and has a matching group, but the app has no record that it owns that protection. Resolve ownership before attempting any change. No ownership flags were inferred or inserted.

## Before opening access

1. Reconcile Ocean and complete channel review. Verify authorized published placements and supported checkout paths, including retained carts, accelerated buttons and checkout links after a pause.
2. Repeat buyer checks on physical devices and the authenticated account block, verify restricted staff and test agreement renewal with a covered open order. Run the current build's delay, retry and stock-suppression scenarios before relying on them for a merchant.
3. Reconcile missing plan IDs, verify provider event isolation and retest privacy and recovery on the release candidate. Obtain Shopify review and explicit launch approval before enrollment. The [earlier feature matrix](blue-activation.md) lists other provider and hardware dependencies.

This run used the two approved test orders and one registration. Obtain fresh authorization before repeating those actions. No older order, live subscription or other merchant was used.
