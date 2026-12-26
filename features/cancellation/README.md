# cancellation

Buyer self-cancellation of preorders with no merchant step (App Store
requirement 5.4.8, `docs/finish-plan.md` section 3.1). Flag:
`FEATURE_CANCELLATION=1`.

## For other features

```js
import { manageLink } from "../cancellation/link.js";
const url = manageLink(ctx, shop, orderId); // orderId: numeric ID as a string
```

Returns an absolute https URL (`APP_URL/f/cancellation/m/<nonce>.<signature>`).
It is synchronous, needs only `ctx.d` and `ctx.env`, and returns the same link
every time for one order. Add `?lang=fr` or `?lang=es` to force a language;
otherwise the page follows `Accept-Language`. The page answers 404 while the
flag is off.

## Customer account extension contract

Both are `POST` with `Authorization: Bearer <customer account session token>`
and the JSON body `{"orderId":"gid://shopify/Order/<n>"}`. CORS allows any
origin. `OPTIONS` answers 204.

| Endpoint                         | 200 body                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/f/cancellation/account/status` | `{ eligible, reason?, lines: [{ title, quantity, shipDate }], refund: { amount, currencyCode }, manageUrl }` |
| `/f/cancellation/account/cancel` | `{ state: "cancelled" \| "already_cancelled" \| "ineligible" \| "pending", reason? }`                        |

`reason` is one of `cancelled`, `pending`, `fulfilled`, `no_preorder`,
`unavailable`, `refused`, `try_again`. `shipDate` is `YYYY-MM-DD` or `null`.
`amount` is a decimal string in the buyer's currency.

Errors: `400 {"error":"invalid"}` (body), `401 {"error":"unauthorized"}`
(token), `403 {"error":"customer_required"}` (token without `sub`),
`404 {"error":"not_found"}` (order missing or not this customer's),
`429` (rate limit), `503 {"error":"unavailable"}` (Shopify unreachable).
After `pending`, call `status` again.

## How a cancellation runs

1. Fresh read of the order. Rule D1: a line on a selling plan this app created
   can be cancelled until any unit on that line is fulfilled.
2. A `cancellation_requests` row records the intent. One row per order.
3. Only our preorder lines on the order, nothing fulfilled: `orderCancel`
   (`CUSTOMER`, restock, refund to the original payment methods, notify), then
   the job is polled and the order is read.
4. Otherwise: `orderEditBegin`, `orderEditSetQuantity` 0 with restock,
   `orderEditCommit`, then a read. If the buyer has paid more than the new
   total, `refundCreate` returns exactly that difference to the original
   transactions with Shopify's `@idempotent` key, then a read verifies it.
5. A lost answer is never followed by the same mutation. The worker reads the
   order until it knows. A refund that cannot be confirmed becomes
   `needs_review` and the merchant notice says so.

Outside production only test orders can be cancelled.
