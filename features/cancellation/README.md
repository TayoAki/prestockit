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
otherwise the page follows `Accept-Language`. With `FEATURE_I18N=1` the page
knows all 24 languages of `features/i18n` (`./locales/<code>.json`, machine
translated) and `?lang=` accepts any of their codes. The page answers 404 while the
flag is off.

The merchant's own cancel and refund actions (`features/fulfillment/money.js`,
parity row 34) run this engine too, so there is one money path:

```js
import { cancelOrder } from "../cancellation/engine.js";
import { refundLine } from "../cancellation/refund.js";
// Inside the shop's lock, with the reader that should make the change.
await cancelOrder(ctx, shop, orderId, "merchant", g, { reason, expect });
await refundLine(ctx, shop, orderId, lineId, "merchant", g, { expect });
```

- `cancelOrder` with source `"merchant"` is the buyer's cancellation with the
  merchant's reason (`CUSTOMER`, `INVENTORY` or `OTHER`) and note. `expect`
  (`{ mode, amount }`) is what was confirmed on screen: when the fresh read
  decides anything else the answer is `ineligible` / `changed` and nothing is
  sent. The merchant notice is only mailed when the refund needs a check.
  `preorder.cancelled` is emitted with `source: "merchant"`.
- `refundLine` refunds the full amount of one preorder line and cancels
  nothing (`refundCreate` with `transactions` only). One request per order
  line in `cancellation_refunds`: key, exact input and the order's refund
  total are stored first, the request carries Shopify's `@idempotent` key,
  and it counts once a read shows the order's refund transactions grew by
  the amount. Only a request that certainly changed nothing can be replaced.
  While one is unsettled, a cancellation of that order answers `try_again`,
  and the other way round.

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
After `pending`, call `status` again. A completed edit with an unsettled credit
also returns `pending`. When a refund needs investigation, `cancel` adds
`reason: "refund_review"` and `status` adds `refundState: "review"`. The existing
account block keeps the success banner hidden. The buyer can open `manageUrl`
for details. Never resubmit a payment or a cancellation to check its status.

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
   order until it knows. Only a throttle, a denied scope or a 4xx counts as
   "not run"; a GraphQL-level error is as uncertain as a timeout. A refund
   that cannot be confirmed becomes `needs_review` and the merchant notice
   says so.
6. The mixed-order refund allows for other people changing the order between
   the reads. Refunds that appeared since the request was recorded are taken
   off the overpayment that existed before it, never off the buyer's refund.
   If the order total fell by more than the removed lines are worth, nothing
   is refunded and the request becomes `needs_review`.
7. The buyer is told "refunded" only with evidence. When a refund was
   expected but, after the edit, the order shows nothing overpaid and no new
   refund, the engine reads again for ten minutes and then sets
   `needs_review`, so the merchant checks instead of the buyer being misled.

## The race with fulfillment

Eligibility is read again when the buyer confirms, and Shopify itself refuses
`orderCancel` and an order edit for units that are already fulfilled, so a
cancellation never removes a shipped unit. One window remains: a warehouse
can fulfill in the seconds after Shopify accepted the cancellation. Shopify
then holds both facts (a cancelled or edited order and a shipment), exactly
as when staff cancel in the admin at that moment. The merchant notice is
sent for every buyer cancellation so the team can stop the parcel. Tell
merchants with automatic fulfillment to keep preorder lines on hold until
the ship date.

## Checked against Shopify's documentation (2026-12-26, API 2026-10)

- `orderCancel`: `refund` is deprecated, `refundMethod:
{originalPaymentMethodsRefund: true}` replaces it; errors are in
  `orderCancelUserErrors`; the work runs in a `Job`. A second cancel answers
  `INVALID` ("already been canceled") and changes nothing.
- `orderEditSetQuantity`: `lineItemId` is the `CalculatedLineItem` ID,
  `quantity` is the new total, `restock` is honoured when it falls.
- `orderEditCommit`: the page only says the customer "might need to ...
  receive a refund". It does not say the commit refunds. The engine reads
  the order after the commit and refunds only what is still overpaid.
- `refundCreate`: `@idempotent(key:)` is required from 2026-07, keys live 24
  hours, a repeat returns the first answer. `RefundInput.currency` "must be
  the presentment currency". `OrderTransactionInput.parentId` is optional
  and is always sent here.
- `Order.transactions` is a plain list. `Order.netPaymentSet` is "received
  minus refunded". `job(id:)` exists. `shopLocales` needs `read_locales` or
  `read_markets_home`.
- Webhooks: `orders/edited` carries `order_edit.order_id`, `refunds/create`
  carries `order_id`, `orders/cancelled` carries `id`.
- Session token: HS256 with the client secret, `aud` the client ID, `dest`
  the shop domain, `sub` the customer GID only for a signed-in customer and
  only with `read_customers`; tokens live five minutes.

What the documentation leaves open is listed, as tester steps, in
`docs/verification/cancellation.md`.

## Limits and scopes

Rate limits count only requests with a valid link or session token: per shop
600 reads and 120 cancellations a minute on each surface, per link 30 and 6,
per customer 30 and 12. Requests without a valid token are not limited here.
A per-address limit needs `trust proxy` in `server.js`, which the integrator
owns.

The merchant notice is written in the shop's primary language when the app
has `read_locales` (optional), otherwise in English. A failed notice lookup
is retried on the next worker pass and does not fail the pass.

Outside production only test orders can be cancelled.
