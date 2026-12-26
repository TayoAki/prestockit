# Release decisions

## December 26, 2026 · Restricted activation

- Keep Flow workflows, paid meters and automatic balance collection off until their own prerequisites pass. Keep dedicated API keys revocable and short-lived in QA.
- [Shopify excludes preorders from Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces). The dashboards must warn even when a Function is installed. Do not admit finite-stock launches on that basis.
- Validate translations with reversible source-field probes before enabling a second locale. Avoid catalog-wide writes during installation.

## Order and billing decisions

- Default to no continuing authority unless a verified prior delegation and reviewed exclusive cutoff cover the order. Keep test evidence isolated. Never authorize older merchant-mediated wording or allow the buyer to supply a purchase date.
- Hold ambiguous refund changes for reconciliation. Reserve pending funds and require successful settlement evidence before confirming a refund. Never collect a rescheduled balance early.
- Use uninterrupted per-meter consent to decide whether late usage can be billed. Missing timing evidence cannot authorize a charge.
- Ship the server separately from the Shopify extension version. Public access, billing overages and automated collection remain out of the staging release.
