# Shopify Flow (`FEATURE_FLOW`)

Parity rows 76 and 96. Off unless `FEATURE_FLOW=1`.

## For other features: `emit`

```js
import { emit } from "../flow/index.js";

const status = emit(ctx, shop, "preorder_cap_reached", payload, { key });
```

- `ctx` is any registry context (it needs `d`, `v`, `env`). `shop` must come
  from your own authorization (session, signed proxy query, signed webhook).
- It is synchronous, never throws and never calls Shopify. It writes one row
  to `flow_outbox`. The worker sends it. Safe inside `d.atomic`.
- It returns `"queued"`, `"duplicate"`, `"unused"` (no enabled workflow in
  this store starts from that trigger, nothing stored), `"off"` (flag off),
  `"invalid"` or `"error"`. Do not fail your own work on any of them.
- `key` identifies one occurrence: a record ID or a webhook event ID, never
  buyer data. A repeated key within 30 days is a duplicate. Without a key the
  payload is the identity, so pass a key whenever the same payload can
  legitimately happen twice.
- IDs are numeric Shopify IDs as strings. Unknown fields are refused.

| Topic                         | Payload                                                                    | Wired here                                                         |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `restock_signup_created`      | `productId, variantId, variantTitle, waiting`                              | Yes, from the `alerts` table                                       |
| `restock_alert_sent`          | `productId, variantId, variantTitle`                                       | Yes, for emailed alerts. Other channels (SMS, Klaviyo) must emit   |
| `restock_alert_delivery`      | the above plus `email, productUrl, removeUrl, language`                    | Yes. Internal to Flow delivery, do not emit it                     |
| `preorder_placed`             | `orderId, units`                                                           | Yes, from `orders/create` or `orders/paid`                         |
| `preorder_cancelled_by_buyer` | `orderId, units, wholeOrder`                                               | Whole-order cancellations only. The cancellation feature must emit |
| `preorder_ship_date_changed`  | `productId, variantId, variantTitle, previousDate, newDate` (`YYYY-MM-DD`) | Yes, from `items.eta`                                              |
| `preorder_cap_reached`        | `productId, variantId, variantTitle, cap, units`                           | No. The cap feature must emit                                      |

The schemas are in `definitions.js`. Only `restock_alert_delivery` may carry
a buyer address.

## How events leave

`flow_outbox` row (payload sealed) → `tick` marks it `sending` → one
`flowTriggerReceive` call → `sent` (payload dropped), `failed` (Shopify
refused it) or `retry` (throttled or unauthorized, so it provably did not
run). A timeout, dropped connection or server error ends in `uncertain` and
is **not** sent again by the worker: Shopify offers no idempotency key for
this mutation and no way to read a receipt back. The merchant sees those in
the dashboard panel and can send one again.

Nothing is queued for a trigger until Shopify's lifecycle callback
(`POST /f/flow/lifecycle`) says the store has an enabled workflow using it.

## Actions

`POST /f/flow/action`, signed by Shopify (`x-shopify-hmac-sha256`, client
secret). Idempotent on `action_run_id` (`flow_runs`, kept 7 days).
200 done, 422 with a `message` for a refusal, 202 while a lost Shopify answer
is being settled by reading, 5xx when nothing happened and Flow should retry.

## Flow delivery (row 76)

Per-shop setting (`flowSave`). While it is `flow` and a workflow uses
"Restock alert ready to deliver", each alert whose variant is back and
confirmed by Shopify is closed and queued for Flow in one transaction, and
waiting alerts are kept out of the built-in email sender by moving their
`alerts.retry` time ahead on every pass. If no workflow is active, or the
flag or mode is switched off, email resumes within ten minutes.

## Data

Outbox payloads are sealed and dropped on send, or after 7 days. Rows go
after 30 days. `customers/redact` removes a buyer's queued deliveries and the
listed orders. Every table cascades from `stores`.
