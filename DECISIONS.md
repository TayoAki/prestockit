# Release decisions

## December 27, 2026 UTC · Verification scope

- A product-wide Shopify restriction outside the app’s ownership record remains external even if every plan matches. Preserve it and require review.
- Use confirmed selling plan identifiers for attribution. Keep orders with unidentified lines out of complete exports for that scope. A test-only gap cannot invalidate live activity.
- Each release ticket records the boundary, evidence and open dependency. Use separate observations for the provider, Shopify, the embedded admin and the buyer. A preview placement, a provider acceptance or an automated fixture cannot satisfy a live check by itself.

## December 26, 2026 · Restricted activation

- Shopify can merge shipments when a scheduled group opens. A line filter by itself does not protect other lines. Require complete order and group reads, matching outstanding units and no other open group before opening. If the result contains unrelated lines, stop before another write.
- Waitlist confirmation requires an explicit button press. Do not infer a parent title from a variant display name. Use a verified product title or a localized generic description and identify the exact option on actual restock.
- Limit catalog repair to one additional direct lookup per pass, up to 100 variants. Leave larger gaps to regular synchronization. Never use a conflicting count to authorize single-variant selling.
- Keep Flow workflows, paid meters and automatic balance collection off until their own prerequisites pass. Keep dedicated API keys revocable and short-lived in QA.
- [Shopify excludes preorders from Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces). The dashboards must warn even when a Function is installed. Do not admit finite-stock launches on that basis.
- Validate translations with reversible source-field probes before enabling a second locale. Avoid catalog-wide writes during installation.
- Shopify's product group count can be zero even when variant groups appear on the product. Require an empty product connection, consistent ownership and the existing variant-level checks before changing product-wide checkout. Reconcile an uncertain result by reading the recorded group before considering another write.

## Order and billing decisions

- Preserve the tested order-level cancellation grant by default. A reviewed continuing grant can cover earlier orders during a renewal. The separate bypass mode requires an explicit decision and remains disabled on staging.
- Default to no continuing authority unless a verified prior delegation and reviewed exclusive cutoff cover the order. Keep test evidence isolated. Never authorize older merchant-mediated wording or allow the buyer to supply a purchase date.
- Hold ambiguous refund changes for reconciliation. Reserve pending funds and require successful settlement evidence before confirming a refund. Never collect a rescheduled balance early.
- Use uninterrupted per-meter consent to decide whether late usage can be billed. Missing timing evidence cannot authorize a charge.
- Ship the server separately from the Shopify extension version. Public access, billing overages and automated collection remain out of the staging release.
