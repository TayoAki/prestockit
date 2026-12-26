# Cancellation and collection boundaries

Shopify signs the order events. The server applies the shop restriction, verifies identity, dispatches handlers and serializes work per shop. Customer-account endpoints verify the buyer and order owner. The email route verifies an order-specific signed link. Both require valid order coverage and read current line eligibility before acting.

The encrypted coverage record binds Shopify creation time, installation, shop, order and qualified agreement. Store erasure cascades to order coverage. A request to erase an order deletes its binding. Exports include buyer-related dates and omit merchant evidence. [Agreement rollover](docs/verification/cancellation-rollover.md) defines recovery and limits.

The refund worker checks transaction evidence separately from the amount available to refund. Payments awaiting a response and unknown outcomes reserve the affected amount until a definitive status arrives. A zero-value refund record is insufficient. The account block stays pending during a review and the signed portal explains the outstanding check.

The deposit worker checks outstanding payment terms before a retry. During renewal it can reconcile a charge already in progress without submitting a charge. Usage consent is evaluated separately for each meter.

Both quick-order surfaces read current product terms before submitting. Signup routes use the host quantity policy. The storefront keeps pending confirmation distinct from an active, withdrawable alert.
