# PreStockIt MVP decision

**Serve apparel and made-to-order shops one sold-out size or color at a time.** When the merchant can fulfill every accepted order, offer full payment today with a clear estimated dispatch date. When supply or timing is uncertain, offer one restock email. A signup reserves nothing.

Keep merchant access closed. Use the [combined staging record](./combined-staging.md) for results on this build.

## The feature to lead with

**Check the actual storefront before accepting preorders.** Show the merchant whether the selected variant has one visible, connected block on its assigned template at desktop and mobile widths. If the block is missing, duplicated or hidden, explain the fix and require a fresh check before publication. A failed check holds new launches. Existing offers need a separate response. Verify checkout separately. See the [publication checks](../../campaigns.js) and [merchant guidance](../../admin.html).

In the December 2026 STOQ sample, 2,060 of 3,496 written reviews mentioned service and 583 mentioned themes or design. Another 1,197 had usage labels measured in minutes or hours. These groups overlap and include praise. The hypothesis is that merchants can resolve routine launch problems without waiting for support.

## What must work

| Journey | Acceptance test |
|---|---|
| Set up | Verify the shop, permissions, agreement and plan. Check every sibling variant, location and sales channel. Preview a dated draft before changing sales rules. |
| Take payment | Switch sizes while loading. Confirm the selected variant, Shopify selling plan, full charge and dispatch date through cart, checkout and scheduled fulfillment. |
| Honor the order | Preserve the original date, send one notice per confirmed delay and let buyers cancel directly. Verify one refund and preserve unrelated items in a mixed basket. |
| Notify once | Deduplicate requests, honor withdrawal and recheck sellable stock before sending. Link to the right variant. Distinguish provider acceptance from delivery. |
| Manage and recover | Separate outstanding units from waitlist demand. Pause, reject stale checkout attempts and restore ordinary sales without changing existing obligations. |

## Pilot decision

Start with one tracked, entirely sold-out product. Keep finite runs and mixed-stock products on alerts only. Defer deposits, automated splitting, SMS, paid tiers and advanced marketing.

Before enrollment, verify staff restrictions, both themes, physical devices, privacy and recovery. Stop for any cross-shop exposure, unauthorized charge, duplicate send or protected checkout bypass. After separate pilot approval, aim for four of five merchants to publish visibly within ten minutes without code edits and all five buyers to identify the charge and dispatch date before checkout.

**Discovery sources** · `Sprig-Preorders-Audited.zip` contains `preorders-prd.md` and the Topics and Cases sheets in `research/STOQ-case-study.xlsx`. The journey tests follow `prestockit/verification.md` in `PreStockIt-Feature-Plans.zip`.
