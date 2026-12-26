# Open items reported by team sms

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was verified against real Twilio or a Shopify dev store. API shapes come from memory of the public docs, not a fresh read.
- Unsure Shopify detail: the confirmation query uses Customer.defaultPhoneNumber { phoneNumber marketingState } and Order.customerLocale on API 2026-10. If the field names differ, confirmations fail in the worker tick; restock texts are unaffected.
- Unsure Twilio details: that status callbacks carry NumSegments (if absent, our own segment estimate is billed); that the message list returns the original body (if redaction is on, an uncertain text is never re-sent and ends as failed); the OptOutType parameter name; the error-code mapping other than 21610.
- Unsure Shopify detail: that the app proxy passes a 302 through to the buyer. The storefront-domain link mode depends on it. It also assumes the default proxy path /apps/stock-options; a merchant who changed the proxy prefix would get broken links in that mode.
- Twilio has no idempotency key on message creation. A text is re-sent only after its list shows the message absent at least 2 minutes after the attempt; if that list lags longer, a duplicate text is possible.
- Billing is recorded only: no Shopify usage charge is created and no plan tier gates SMS. Usage rows cascade away on uninstall.
- Quiet hours are coarse for multi-zone countries: US texts go out only when it is 09:00 to 20:00 in both New York and Los Angeles (about 12:00 to 20:00 Eastern), Alaska and Hawaii by area code. There are no per-state rules or Sunday and holiday rules.
- Only US and CA are priced, so only those can be texted. About 20 other countries have calling codes and time zones but no price.
- customers/redact can only erase restock signups when Shopify includes the customer's phone in the payload; signups are anonymous and not linked to a customer ID. Otherwise they go at the 90-day retention limit.
- No opt-in confirmation text, no double opt-in, no "send me a test text" step, and no per-market sender or alphanumeric sender ID.
- The compiled extensions/preorder/assets/sms.js is not committed (per the rules), so the block is untested inside a real theme; it is tested in JSDOM only. Themes that change variant without a URL, form field or section re-render may leave the block showing the wrong state.
- The full suite was run once under heavy load with three extra failures that pass in isolation; I did not get a clean full run.
