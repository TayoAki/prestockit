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

| Topic                         | Payload                                                                    | Wired here                                                               |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `restock_signup_created`      | `productId, variantId, variantTitle, waiting`                              | Yes, from the `alerts` table                                             |
| `restock_alert_sent`          | `productId, variantId, variantTitle`                                       | Yes, for emailed alerts. Other channels (SMS, Klaviyo) must emit         |
| `restock_alert_delivery`      | the above plus `email, productUrl, removeUrl, language`                    | Yes. Internal to Flow delivery, do not emit it                           |
| `preorder_placed`             | `orderId, units`                                                           | Yes, from `orders/create` or `orders/paid`, for orders under 28 days old |
| `preorder_cancelled_by_buyer` | `orderId, units, wholeOrder`                                               | Whole-order cancellations only. The cancellation feature must emit       |
| `preorder_ship_date_changed`  | `productId, variantId, variantTitle, previousDate, newDate` (`YYYY-MM-DD`) | Yes, from `items.eta`                                                    |
| `preorder_cap_reached`        | `productId, variantId, variantTitle, cap, units`                           | No. The cap feature must emit                                            |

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

"Preorder placed" fires once per order, at the first of `orders/create` and
`orders/paid` that arrives while a workflow uses the trigger. The records
that keep it single last 30 days, so an order older than 28 days never
starts it: the `orders/paid` of a deposit preorder whose balance is collected
months later is ignored. The owner should subscribe `orders/create` so the
trigger fires at checkout. With only `orders/paid`, a deposit preorder paid
in full after 28 days does not fire it at all.

Nothing is queued for a trigger until Shopify's lifecycle callback
(`POST /f/flow/lifecycle`) says the store has an enabled workflow using it.

## Actions

`POST /f/flow/action`, signed by Shopify (`x-shopify-hmac-sha256`, client
secret). Idempotent on `action_run_id` (`flow_runs`, kept 7 days).
200 done, 422 with a `message` for a refusal, 202 while a lost Shopify answer
is being settled by reading, 5xx when nothing happened and Flow should retry.

**Before turning the flag on (integrator).** Shopify signs the exact bytes it
sends. `server.js` parses JSON before feature routes run and keeps the raw
bytes only for `/hooks`, so this feature can only check the signature against
`JSON.stringify(req.body)`. A genuine request spelled any other way
(whitespace, `\u0040`-style escapes, `1.0`) gets 401, and a 401 on
`/f/flow/lifecycle` means no workflow can be enabled. The fix is one line in
`server.js`: `express.json({ limit: "4kb", verify: (req, _res, buf) => {
req.rawBody = buf; } })`. `signedBy` already prefers `req.rawBody`, and the
`todo` test "a genuine request is accepted whatever its JSON spelling" passes
with that line (checked locally, not committed). Then confirm one lifecycle
callback and one action request from a dev store.

## Flow delivery (row 76)

Per-shop setting (`flowSave`). While it is `flow` and a workflow uses
"Restock alert ready to deliver", each alert whose variant is back and
confirmed by Shopify is queued for Flow once (`flow_outbox.alert` links the
event to the alert), and waiting alerts are kept out of the built-in email
sender by moving their `alerts.retry` time ahead on every pass. If no
workflow is active, or the flag or mode is switched off, email resumes
within ten minutes.

The alert stays open, with its address, until the hand-over has an outcome:

| Outcome of `flowTriggerReceive`                                     | Event       | Alert                                              |
| ------------------------------------------------------------------- | ----------- | -------------------------------------------------- |
| Accepted                                                            | `sent`      | Closed, address dropped                            |
| Refused, or turned away on all 8 attempts (throttled, unauthorized) | `failed`    | Released to the built-in email within ten minutes  |
| Workflow disabled, mode changed, alert gone or already with email   | `failed`    | Left to email (or nothing, if the signup is gone)  |
| Timeout, dropped connection, 5xx, interrupted process               | `uncertain` | Held. Nobody is alerted until the merchant decides |

An `uncertain` delivery is never resolved by the worker, because either
automatic choice could alert a buyer twice. It is kept, payload included,
for as long as the alert is open (not 7 days). The panel opens by itself,
shows the number of held alerts (`load` returns `undelivered`) and offers
"Send all to Flow again" and "Email them instead" (`flowDecide`). `load`
also returns `emailed`, the number of alerts that went back to email in the
last 7 days. The panel is the only place this is shown: the integrator
should add `features.flow.undelivered` to the home screen's attention list.

## Data

Outbox payloads are sealed and dropped on send, or after 7 days. Rows go
after 30 days. The one exception is an undecided Flow delivery (above),
which lasts as long as its alert. A delivery still queued after 7 days is
deleted and its open alert is handed over again. `customers/redact` removes a buyer's queued deliveries and the
listed orders. Every table cascades from `stores`.
