# Cancellation and collection boundaries

## Feature activation and delivery

Railway feature flags, effective Shopify grants, per-shop settings and the installed extension version each control different behavior. For example, a released Flow trigger stays idle until the shop enables a workflow. The quick product block checks its own selected product immediately, while product cards defer work until visible. Both use the same signup confirmation policy.

The initial publication and any-variant alert receipts live in `feature_mail`. Standard restock receipts live in `mail_jobs`. When plan metering is enabled, each has its own replay-safe cursor. Confirmation emails and reminders are excluded from initial alert usage. Re-enabling metering excludes earlier waitlist attempts. See [the staging verification](docs/verification/blue-activation.md).

## Order safeguards

Shopify signs the order events. The server applies the shop restriction, verifies identity, dispatches handlers and serializes work per shop. Customer-account endpoints verify the buyer and order owner. The email route verifies an order-specific signed link. Both require valid order coverage and read current line eligibility before acting.

The encrypted coverage record binds Shopify creation time, installation, shop, order and qualified agreement. Store erasure cascades to order coverage. A request to erase an order deletes its binding. Exports include buyer-related dates and omit merchant evidence. [Agreement rollover](docs/verification/cancellation-rollover.md) defines recovery and limits.

The refund worker checks transaction evidence separately from the amount available to refund. Payments awaiting a response and unknown outcomes reserve the affected amount until a definitive status arrives. A zero-value refund record is insufficient. The account block stays pending during a review and the signed portal explains the outstanding check.

The deposit worker checks outstanding payment terms before a retry. During renewal it can reconcile a charge already in progress without submitting a charge. Usage consent is evaluated separately for each meter.

Both quick-order surfaces read current product terms before submitting. Signup routes use the host quantity policy. The storefront keeps pending confirmation distinct from an active, withdrawable alert.
