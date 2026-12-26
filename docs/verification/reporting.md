# Reporting: what still needs a real store or the owner

Area: `features/digests/`, `features/attribution/`, `features/waitlist-import/`, `features/subscribers/`.
Flags: `FEATURE_DIGESTS`, `FEATURE_ATTRIBUTION`, `FEATURE_WAITLIST_IMPORT`, `FEATURE_SUBSCRIBERS`.
Nothing was run against a real store or mail provider. Most important first.

## Tester steps on a development store

1. **Import with double opt-in.** With `FEATURE_SIGNUP=1` and confirmation "EU buyers" or "Everyone", import a three-row CSV with real inboxes.
   - Expect the summary to say 0 imported, 3 awaiting confirmation, each inbox to get one confirmation email, and no restock request until a buyer confirms.
   - Import the same file again: no second email, rows reported as "imported before".
   - Set confirmation to "Off" and import a new file: rows enrol directly, and no row appears in the signup panel's marketing-consent list.
2. **Import respects withdrawals.** Sign up on the storefront, withdraw through the email link, then import a CSV row for the same buyer and variant with an older opt-in date: rejected as "imported before and since removed". With a later opt-in date: enrolled.
3. **Attribution on a real order.** Send a restock alert, then place a paid order for that variant with the same email inside the window.
   - The order appears in the report with the line price minus discounts, in shop currency. Compare with the order in Shopify admin for: no discount, a discount code, an automatic discount, a multi-currency (presentment) checkout.
   - Cancel the order: it leaves the report.
   - Refund one of two units without cancelling: the report **still counts the order in full**. Refund handling is written and tested but not merged, because it needs two shared edits (SHARED-EDITS-session-3.md, item 3). After those, repeat: units and amount drop by the refunded line, and a full refund removes the row.
   - A test order (Bogus gateway) is never counted.
4. **Webhook payload shape.** Capture one real `orders/paid` and one `refunds/create` payload and confirm the fields used: `id`, `email`, `contact_email`, `customer.email`, `currency`, `created_at`, `test`, `line_items[].variant_id/quantity/price/total_discount/discount_allocations[].amount`; `order_id`, `refund_line_items[].quantity/subtotal/line_item.variant_id`. The webhook reference lists all of them; `variant_id` is null for custom line items, which are skipped.
5. **Digest email.** Enable weekly and monthly summaries as the store owner. On the Monday after, one weekly email arrives at the owner's own address, in the chosen language, with totals and item titles only. Check that the preorder totals match the Orders report for the same UTC week.
6. **Subscribers.** As the owner, sort and filter the list, move a waiting request to another sold-out variant, change quantity and language. As staff who are not the owner, the panel shows no addresses.
7. **Panels in the embedded admin**, in English, French and Spanish browsers. They were tested in JSDOM only and are unstyled.

## Owner decisions

- **Re-import after an erasure.** After `customers/redact` the import's keyed memory of that buyer is deleted, as the redaction requires. Importing the same file again could then enrol (or, with double opt-in, re-confirm) the buyer if the opt-in is still inside 90 days. The alternative, keeping a keyed suppression hash after an erasure, needs a legal decision.
- **Plan limit and imports.** An import is not stopped at a plan's alert limit (storefront signups are). Decide whether it should be.

## Known limits

- Attribution: a refunded order that is not cancelled still counts in full until the refund patch is merged; order-level taxes and shipping are not allocated; one alert is credited with the first paid order only; the window cannot exceed 30 days;
- Digests use UTC days, weeks and months, and say so. Signup counts come from a daily rollup that back-fills at most 28 days. Preorder counting stops after 20 Shopify requests and then reports "at least N". There are no extra recipients and no send-a-test button.
- Import: fixed CSV column names only; imported rows do not appear in the built-in signup notices queue.
- Subscribers: the owner cannot change a subscriber's email address; paging is by offset.
