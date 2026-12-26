# PreStockIt public API

A small HTTP API for a merchant's own developers. Read the state PreStockIt holds for a store (live preorder offers, ship dates, waitlist counts) and add or withdraw restock signups from a custom storefront.

- Version: `v1`. Status: behind the `FEATURE_PUBLIC_API` flag, off by default.
- Server to server only. There are no CORS headers, so a browser cannot call it. Never put a key in browser code.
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

- A key is shown once, when it is created. PreStockIt stores only a SHA-256 digest, so a lost key cannot be recovered. Create a new one.
- **Read only** keys can call every `GET` endpoint. **Read and restock signup** keys can also call the `POST` endpoints.
- A store can hold 10 active keys. Revoking takes effect on the next request. A revoked key stays in the admin list for 30 days and is then deleted.
- The admin shows when a key was last used (to the hour).

## Versioning

The version is part of the path. Within `v1` we only add: new endpoints, new optional parameters and new response fields. Ignore fields you do not know. A change that removes or renames anything ships as `v2` beside `v1`.

## Rate limits

| Limit                                | Scope                                  |
| ------------------------------------ | -------------------------------------- |
| 300 requests per minute              | Per key, `GET` endpoints               |
| 60 requests per minute               | Per store, `POST` endpoints            |
| 30 failed authentications per minute | Per presented key identifier           |
| 500 new signups per hour             | Per store, shared with the theme block |

Over a limit the answer is `429 {"error":"rate_limited"}` with `Retry-After` and `RateLimit` headers.

## Errors

Every error is JSON: `{"error":"<code>"}`.

| Status | Code                 | Meaning                                                            |
| ------ | -------------------- | ------------------------------------------------------------------ |
| 400    | `invalid_request`    | A parameter or body field is missing, unknown or malformed         |
| 401    | `unauthorized`       | Missing, malformed, unknown or revoked key                         |
| 403    | `read_only_key`      | A `POST` endpoint was called with a read only key                  |
| 403    | `agreement_required` | The merchant has not accepted the current PreStockIt terms         |
| 403    | `qa_inbox_only`      | Outside production, only the configured QA inbox can be enrolled   |
| 404    | `not_found`          | Unknown path or product                                            |
| 409    | `alert_unavailable`  | The variant is in stock, unknown, or its waitlist is off           |
| 429    | `rate_limited`       | See rate limits                                                    |
| 503    | `catalog_syncing`    | The catalog is being synced. Retry after the `Retry-After` seconds |
| 503    | `mail_unavailable`   | Email delivery is not configured, so signups are closed            |
| 500    | `internal`           | Unexpected failure                                                 |

## IDs and times

Variant IDs are accepted as decimal strings (`"43"`) or GIDs (`"gid://shopify/ProductVariant/43"`). Product IDs in a path are decimal. Responses give both `id` and `gid`. `serverNow` is epoch milliseconds. Ship dates are ISO calendar dates. `endsAt` is an ISO timestamp.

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
| `waitlist.enabled` | The merchant allows signups for this variant and email delivery is configured                                                                                                                                                                                                                |
| `waitlist.open`    | A signup would be accepted now, because the variant is sold out                                                                                                                                                                                                                              |
| `waitlist.count`   | Buyers currently waiting. A number only, never who                                                                                                                                                                                                                                           |

These are display values. Shopify checkout decides what can be bought. An offer can end between your read and the buyer's click, so do not cache variant state for more than 30 seconds.

## Endpoints

### `GET /v1`

Checks a key. Returns `{ "api": "prestockit", "version": "v1", "shop": "<store>.myshopify.com", "scope": "read" | "write", "serverNow": 0 }`.

### `GET /v1/variants?ids=42,43`

State of up to 50 variants, in the order asked. Duplicate IDs are refused. Unknown IDs come back as `unmanaged`.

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

One product with all its variants (up to 250).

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
    "variants": []
  }
}
```

`404 not_found` when PreStockIt has no variant for that product.

### `GET /v1/offers?limit=50&after=<cursor>`

Every live preorder offer of the store, as variant states, ordered by variant ID. `limit` is 1 to 100 (default 50). When `next` is not `null`, pass it as `after` for the next page. A page can hold fewer rows than `limit`, or none, while `next` is still set: keep going until `next` is `null`.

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
  "previousReceipt": "<optional, 43 characters>"
}
```

| Field             |                                                                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variantId`       | Required                                                                                                                                                                |
| `email`           | Required, at most 254 characters                                                                                                                                        |
| `locale`          | `en`, `fr` or `es`. Default `en`. Language of the alert email                                                                                                           |
| `confirmed`       | Required, must be `true`. Your statement that this buyer submitted your signup form for this variant. Do not enrol addresses from a list, an import or a pre-ticked box |
| `previousReceipt` | A receipt the same buyer already holds for the same variant and address, so it stays valid                                                                              |

Answer: `202`

```json
{ "accepted": true, "receipt": "…43 characters…" }
```

- The receipt is the buyer's withdrawal code. Show it to the buyer once and do not log or store it against the buyer.
- The answer is the same for a new request, a duplicate and an address that cannot be enrolled (for example after a hard bounce). The API never tells you whether an address is already known. Do not tell the buyer either.
- **Retries are safe.** One address has at most one pending request per variant, so repeating a request whose answer you lost adds nothing.
- The address is used for this one alert only. It is stored encrypted, is not added to any marketing list, and is deleted under the same retention and erasure rules as a signup from the theme block. The buyer can also withdraw from the link in the alert email.

### `POST /v1/restock-signups/withdraw`

```json
{ "receipt": "…43 characters…" }
```

Answer: `202 {"accepted":true}`, also for an unknown or already used receipt. A receipt only works for the store whose key is used.

## What the API does not do

- It does not create orders, carts or checkouts. Add a preorder to the cart with the Storefront API and the `sellingPlanId` from the variant state.
- It does not return buyer data. There is no endpoint that lists subscribers.
- It does not send webhooks. Poll `GET /v1/offers` instead. In a theme, Liquid can read the product and variant [metafields](metafields.md).
