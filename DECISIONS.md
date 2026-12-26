# Release decisions

- Buyer cancellation is not closed by a store's agreement state (owner decision, review requirement 5.4.8). The per-order grant rule below applies to the buyer's cancel routes only with `CANCELLATION_REQUIRE_GRANT=1`, and always to order confirmations and the restricted worker pass.
- Default to no continuing authority unless a verified prior delegation and reviewed exclusive cutoff cover the order. Keep test evidence isolated. Never authorize older merchant-mediated wording or allow the buyer to supply a purchase date.
- Hold ambiguous refund changes for reconciliation. Reserve pending funds and require successful settlement evidence before confirming a refund. Never collect a rescheduled balance early.
- Use uninterrupted per-meter consent to decide whether late usage can be billed. Missing timing evidence cannot authorize a charge.
- Ship the server separately from the Shopify extension version. Public access, billing overages and automated collection remain out of the staging release.
