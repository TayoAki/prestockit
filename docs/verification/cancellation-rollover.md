# Servicing preorders across agreement updates

An installed store must accept the current documents before new activity. By default the app checks the order against the current grant or a verified continuing grant. This keeps previously authorized purchases eligible for buyer cancellation while the merchant renews. Confirm coverage of every open order before changing terms. The alternate mode requires an explicit setting of `CANCELLATION_REQUIRE_GRANT=0` and is disabled in this release. [Shopify self-review guidance, 5.4.8](https://shopify.dev/docs/apps/launch/app-store-review/app-store-ai-self-review-requirements)

## Release checklist

1. Build with the approved public contact before calculating the actual receipt hash. A QA receipt never authorizes a production order. Confirm the deployed support contact in each build. Do not authorize a placeholder document.
2. Inventory unfulfilled orders, open cancellation jobs and pending refunds before changing terms. Verify which signed versions explicitly delegated cancellation and refunds, whether the delegation survives this change, the date it stopped covering new purchases and any revocations. Have counsel confirm the applicable scope. A past acceptance by itself is insufficient. The earlier merchant-managed terms do not contain the required delegation.
3. For each previously reviewed version that still covers purchases, configure `CONTINUING_CANCELLATION_REVISIONS` on the intended service. Supply a JSON object mapping each approved 64-character lowercase receipt hash to its exclusive UTC cutoff in ISO 8601 with Z suffix. Default `{}` grants no historical authority. Only a verified receipt with identical cancellation and refund language qualifies. Do not add unsupported versions. Resolve any coverage gaps before releasing or taking orders.
4. Set the new production agreement hash separately. Do not copy test hashes to production. Test that updating the agreement stops new offers, ordinary mail and new collection attempts until acceptance. Check an older buyer's link, account status, a cancellation in progress and a delayed order confirmation. Check that a stale checkout placed after the cutoff does not acquire old authority.
5. Compare Shopify's original and edited totals with the sum of successful transactions. Pending credits reserve funds but cannot establish settlement. Reconcile uncertain amounts before any further action. Never replay an old refund after a partial credit or issue a fresh payment on changed terms.
6. Confirm that removing a historical authorization stops subsequent processing for that revision. Escalate any unresolved obligations. Shopify alone determines final review compliance.

## Evidence and lifecycle

At first verified access or confirmation, the app records a shop-scoped order ID and seals the installation generation, order creation time, receipt timestamp, revision and QA boundary with the existing vault. The buyer cannot supply these fields. Every financial path checks the underlying grant. Uninstall cascades the bindings, order erasure removes each affected row, and the retention worker expires coverage records on the 400-day cancellation schedule. The export discloses order and timestamp information and excludes private agreement evidence.

The restricted worker processes qualifying cancellation and confirmation jobs and can read the status of authorized charges already in flight. It cannot start another collection. Legacy pending requests missing a binding are recovered from a fresh Shopify read in bounded batches.

Run `node --test features/_wiring/cancellation-*.test.mjs features/cancellation/*.test.mjs features/order-mail/*.test.mjs features/deposits/rollover.test.mjs features/_privacy/privacy.test.mjs`. Follow with the [test payment checklist](cancellation.md).
