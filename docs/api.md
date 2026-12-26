# PreStockIt public API

A small HTTP API for a merchant's own developers. Read the state PreStockIt holds for a store (live preorder offers, ship dates, waitlist counts) and add or withdraw restock signups from a custom storefront.

- Version: `v1`. Status: behind the `FEATURE_PUBLIC_API` flag, off by default.
- Server to server only. The API sends no CORS headers on any answer and fails every preflight request, so a browser on another origin can neither send a key nor read an answer. Never put a key in browser code.
- For a Hydrogen or other JavaScript server, use the client in [`storefront-sdk/signup.js`](../storefront-sdk/signup.md) instead of writing requests by hand.

## Base URL

```
https://<app host>/f/public-api/v1
```

The exact URL is shown above the key list in the PreStockIt admin under **Developer API keys**.

## Authentication

The store owner creates and revokes keys in the PreStockIt admin. Staff accounts cannot. A key belongs to one store, and the store is always taken from the key. No request accepts a shop parameter.

```
Authorization: Bearer psk_<16 characters>.<43 characters>
```

- The key is accepted in the `Authorization` header only, exactly in this form. A key in the URL, in a cookie or in another header is ignored and the request is answered `401`. Keep keys out of URLs: URLs end up in logs.
- A key is shown once, when it is created. PreStockIt stores only a SHA-256 digest of the 256-bit random secret, compares digests in constant time, and cannot show or recover a key. Create a new one.
- PreStockIt never writes a key, an email address, a receipt or any request content to its logs. An unexpected failure is logged as the name of the error class only.
- **Read only** keys can call every `GET` endpoint. **Read and restock signup** keys can also call the `POST` endpoints.
- A store can hold 10 active keys. Revoking takes effect on the next request: every request looks the key up, nothing is cached. A revoked key stays in the admin list for 30 days and is then deleted.
- When the app is uninstalled from the store, its keys are deleted with the store's other data and stop working at once.
- The admin shows when a key was last used (to the hour).

## Versioning

The version is part of the path. Within `v1` we only add: new endpoints, new optional parameters and new response fields. Ignore fields you do not know. A change that removes or renames anything ships as `v2` beside `v1`.

## Rate limits

| Limit                                | Scope                                                   |
| ------------------------------------ | ------------------------------------------------------- |
| 300 requests per minute              | Per key, `GET` endpoints                                |
| 60 requests per minute               | Per store (all its keys together), `POST` endpoints     |
| 30 failed authentications per minute | Per presented key identifier                            |
| 30 failed authentications per minute | Per caller address                                      |
| 500 new signups per hour             | Per store, shared with the theme block (a rolling hour) |

Over a limit the answer is `429 {"error":"rate_limited"}` with a `Retry-After` header (seconds). Every answer that was counted against a per-minute limit carries `RateLimit` and `RateLimit-Policy` headers (IETF draft 7) for that limit. `403 read_only_key` and `403 agreement_required` are not counted. The hourly signup quota answers `429` with `Retry-After: 60` and counts every address alike.

Failed authentications:

- A request with a valid key never counts as a failure and never uses up a failure budget.
- Guessing the secret of a key does not lock that key out: only further failures for that key identifier are refused.
- The caller address is the one the deployment's proxy configuration (`trust proxy` in Express) resolves. `X-Forwarded-For`, `Forwarded` and `X-Real-IP` sent by a client are not believed beyond that configuration. Where the deployment has configured its trusted proxy, an address over its budget is refused with `429` on **every** request, valid key or not, until the minute has passed. Where it has not (the current default), all callers share one address, so only further failures are refused and valid keys keep working.

The counters live in the memory of the app process: a restart clears them.

## Errors

Every error of the API is JSON: `{"error":"<code>"}`. The code is fixed text. Nothing you sent is repeated in an error.

| Status | Code                 | Meaning                                                                                             |
| ------ | -------------------- | --------------------------------------------------------------------------------------------------- |
| 400    | `invalid_request`    | A parameter or body field is missing, unknown or malformed                                          |
| 401    | `unauthorized`       | Missing, malformed, unknown or revoked key                                                          |
| 403    | `read_only_key`      | A `POST` endpoint was called with a read only key                                                   |
| 403    | `agreement_required` | The merchant has not accepted the current PreStockIt terms                                          |
| 403    | `qa_inbox_only`      | Outside production, only the configured QA inbox can be enrolled                                    |
| 404    | `not_found`          | Unknown path or product                                                                             |
| 409    | `alert_unavailable`  | The variant is in stock, unknown, its waitlist is off, or the store is at its plan limit for alerts |
| 429    | `rate_limited`       | See rate limits                                                                                     |
| 503    | `catalog_syncing`    | The catalog is being synced. Retry after the `Retry-After` seconds                                  |
| 503    | `mail_unavailable`   | Email delivery is not configured, so signups are closed                                             |
| 500    | `internal`           | Unexpected failure                                                                                  |

Two refusals come from the app's request parser, before the API and before the key is checked, and have no JSON body:

| Status | Body          | Meaning                                                                                                              |
| ------ | ------------- | -------------------------------------------------------------------------------------------------------------------- |
| 400    | `Bad Request` | The body is not valid JSON                                                                                           |
| 413    | empty         | The body is larger than 4 kB. Nothing was stored. (Earlier builds answered `502`. Treat both as "request too large") |

A `POST` body must be a JSON object sent with `Content-Type: application/json`. Any other content type is read as an empty body and answered `400 invalid_request`. Unknown fields and unknown query parameters are refused, not ignored (`GET /v1` alone ignores its query string).

## IDs and times

Variant IDs are accepted as decimal strings (`"43"`) or GIDs (`"gid://shopify/ProductVariant/43"`). Product IDs in a path are decimal only (a GID there is `404 not_found`). Paging cursors (`after`) are decimal variant IDs. Responses give both `id` and `gid`. `serverNow` is epoch milliseconds. Ship dates are ISO calendar dates. `endsAt` is an ISO timestamp.

## Variant state

Shared by several endpoints:

```json
{
  "id": "42",
  "gid": "gid://shopify/ProductVariant/42",
  "productId": "77",
  "mode": "preorder",
  "offer": {
    "sellingPlanId": "gid://shopify/SellingPlan/123",
    "expectedShipDate": "2027-03-01",
    "endsAt": null
  },
  "waitlist": { "enabled": true, "open": true, "count": 12 }
}
```

| Field              | Meaning                                                                                                                                                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`             | `preorder`: a live offer. `alert`: sold out, signup open. `native`: the normal purchase flow applies. `blocked`: an offer exists but cannot be bought now (being changed, ended, or the product does not qualify). `unmanaged`: PreStockIt does not manage this variant, or does not know it |
| `offer`            | Present only when `mode` is `preorder`. Add the variant to the cart with this selling plan. `endsAt` is a scheduled cutoff, or `null`                                                                                                                                                        |
| `waitlist.enabled` | The merchant allows signups for this variant, email delivery is configured and the store is within its plan limit for alerts                                                                                                                                                                 |
| `waitlist.open`    | A signup would be accepted now, because the variant is sold out                                                                                                                                                                                                                              |
| `waitlist.count`   | Buyers currently waiting. A number only, never who                                                                                                                                                                                                                                           |

These are display values. Shopify checkout decides what can be bought. An offer can end between your read and the buyer's click, so do not cache variant state for more than 30 seconds.

## Endpoints

### `GET /v1`

Checks a key. Returns `{ "api": "prestockit", "version": "v1", "shop": "<store>.myshopify.com", "scope": "read" | "write", "serverNow": 0 }`.

### `GET /v1/variants?ids=42,43`

State of up to 50 variants, in the order asked. `ids` is required, at most 4,000 characters. Duplicate IDs are refused. Unknown IDs come back as `unmanaged`. `503 catalog_syncing` while the catalog is being synced.

```sh
curl -H "Authorization: Bearer $PRESTOCKIT_API_KEY" \
  "$PRESTOCKIT_API_URL/variants?ids=42,43"
```

```json
{
  "serverNow": 1798761600000,
  "variants": [
    { "id": "42", "...": "..." },
    { "id": "43", "...": "..." }
  ]
}
```

### `GET /v1/products/{productId}`

Returns up to 250 variants per page. The preorder status, earliest ship date, waitlist status and subscriber count cover the entire product on every page. Use those totals once.

Start with `GET /v1/products/77`. If `product.next` contains a cursor, request `GET /v1/products/77?after=<cursor>` to read the next page. Keep the cursor as an opaque string, including when it looks like a number. Stop when `product.next` is `null`. An invalid cursor returns `400 invalid_request`.

```json
{
  "serverNow": 1798761600000,
  "product": {
    "id": "77",
    "gid": "gid://shopify/Product/77",
    "preorderActive": true,
    "earliestShipDate": "2027-03-01",
    "waitlistEnabled": true,
    "waitlistCount": 12,
    "variants": [{ "id": "42", "...": "..." }],
    "next": null
  }
}
```

`404 not_found` when PreStockIt has no variant for that product. `503 catalog_syncing` while the catalog is being synced.

### `GET /v1/offers?limit=50&after=<cursor>`

Every live preorder offer of the store, as variant states, ordered by variant ID. `limit` is 1 to 100 (default 50). When `next` is not `null`, pass it as `after` for the next page. A page can hold fewer rows than `limit`, or none, while `next` is still set: keep going until `next` is `null`. `503 catalog_syncing` while the catalog is being synced.

```json
{ "serverNow": 1798761600000, "offers": [], "next": null }
```

### `GET /v1/waitlist?limit=50&after=<cursor>`

Waitlist counts for every variant with at least one buyer waiting. Same paging.

```json
{
  "serverNow": 1798761600000,
  "variants": [
    {
      "id": "43",
      "gid": "gid://shopify/ProductVariant/43",
      "productId": "78",
      "count": 12
    }
  ],
  "next": null
}
```

This endpoint does not need a fresh catalog and never answers `catalog_syncing`.

### `POST /v1/restock-signups`

Subscribes one buyer to one restock email for one variant. Needs a **Read and restock signup** key.

```json
{
  "variantId": "43",
  "email": "buyer@example.com",
  "locale": "en",
  "confirmed": true,
  "country": "<optional, two letters>",
  "previousReceipt": "<optional, 43 characters>"
}
```

| Field             |                                                                                                                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variantId`       | Required                                                                                                                                                                                      |
| `email`           | Required, at most 254 characters                                                                                                                                                              |
| `locale`          | The buyer's language tag, for example `en`, `de` or `pt-BR`. Default `en`. The alert email uses it when the shop has that language, otherwise the shop's default                              |
| `confirmed`       | Required, must be `true`. Your statement that this buyer submitted your signup form for this variant. Do not enrol addresses from a list, an import or a pre-ticked box                       |
| `country`         | The buyer's country as your server knows it: ISO 3166-1 alpha-2, upper case, for example `CA`. Optional. Only a store that limits restock signups by market reads it (see the refusals below) |
| `previousReceipt` | A receipt the same buyer already holds for the same variant and address, so it stays valid                                                                                                    |

Unknown fields are refused. In particular the theme block's `requestedUnits` is not part of this API.

Answer: `202`

```json
{ "accepted": true, "receipt": "…43 characters…" }
```

When the store uses double opt-in for signups (the signup options feature with confirmation set to **Always**, or to **EU** which is its default: the API carries no buyer country, so an EU-only setting holds every API signup), the answer also has `"confirm": true`: PreStockIt sends the buyer a confirmation email, nothing is stored as a request until the buyer opens its link, and the receipt in this answer withdraws nothing. Tell the buyer to check their inbox instead of showing the receipt. `confirm` depends on the store's setting only, never on the address.

Refusals: `400 invalid_request`, `403 read_only_key`, `403 qa_inbox_only`, `409 alert_unavailable`, `409 market_closed`, `409 market_unknown`, `429 rate_limited`, `503 mail_unavailable`.

When the store limits restock signups by market (the Markets feature), `country` decides: `409 market_closed` means the market of that country takes no signups, and `409 market_unknown` means the request carried no `country`, which such a store refuses. Both depend on the country and the store's settings only, never on the address. A store without such a limit ignores the field.

- The receipt is the buyer's withdrawal code. Show it to the buyer once and do not log or store it against the buyer.
- The answer is the same for a new request, a duplicate, an address that withdrew earlier and an address that cannot be enrolled (for example after a hard bounce): the same status, the same headers and a body of the same shape and length, with a receipt that is new every time. The API never tells you whether an address is already known. Do not tell the buyer either.
- Both `POST` endpoints answer after at least 50 ms, whatever they did, so the response time does not show whether something was stored.
- A receipt you pass as `previousReceipt` is returned unchanged only when it really belongs to this address and variant. That tells the holder of the receipt nothing new.
- **Retries are safe.** One address has at most one pending request per variant, so repeating a request whose answer you lost adds nothing.
- The address is used for this one alert only. It is stored encrypted, is not added to any marketing list, and is deleted under the same retention and erasure rules as a signup from the theme block. The buyer can also withdraw from the link in the alert email.

### `POST /v1/restock-signups/withdraw`

```json
{ "receipt": "…43 characters…" }
```

Answer: `202 {"accepted":true}`, also for an unknown or already used receipt, with identical headers. A receipt only works for the store whose key is used. Refusals: `400 invalid_request`, `403 read_only_key`, `429 rate_limited`.

## What the API does not do

- It does not create orders, carts or checkouts. Add a preorder to the cart with the Storefront API and the `sellingPlanId` from the variant state.
- It does not return buyer data. There is no endpoint and no key scope that lists, searches or returns subscribers, addresses or receipts. The two scopes are `read` (the `GET` endpoints) and `write` (`read` plus the two `POST` endpoints).
- It does not send webhooks. Poll `GET /v1/offers` instead. In a theme, Liquid can read the product and variant [metafields](metafields.md).
