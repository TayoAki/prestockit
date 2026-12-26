# Combined staging verification

December 26, 2026. ThemeLizard development store only. Public merchant access remains closed.

The release combines `bf1e216` with `2dd739d`. All 16 file conflicts were resolved. The Shopify and Railway releases are independent. No subscription meter, SMS sender, deposit collection, additional customer writes or checkout validation rule was activated. Treat translated copy outside English, French and Spanish as pending review.

## Release boundaries

- Use paid preorders only for tracked, fully sold-out QA products where every accepted order can be fulfilled. The stock-on-hand controls do not establish a strict checkout limit. Mixed-stock and finite runs remain outside this pilot.
- A current agreement or a reviewed continuing grant must cover the purchase. Only an explicit opt-out disables that order-level check. This release preserves the checked mode.
- Do not infer a live integration from the presence of code. The [version 32 record](blue-activation.md) and the [original checkout evidence](../../TESTING.md) remain separate from this run.
- An authenticated order status block, real shared-group splits, delayed settlement, native POS, restricted staff, human language review and provider-specific tests remain release checks. Changing existing due dates requires payment terms access, which was not added.
