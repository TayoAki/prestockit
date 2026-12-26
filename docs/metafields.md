# Product and variant metafields

PreStockIt can mirror its state into app-owned metafields on every product and variant, so the store's theme can read it in Liquid without calling PreStockIt.

- Status: behind the `FEATURE_METAFIELDS` flag, off by default. With the flag on, the store owner switches it on per store in the PreStockIt admin under **Product and variant metafields**. Nothing is written before that.
- Switching it off in the admin deletes the six definitions and every value from the store.

## Fields

Namespace `$app:prestockit`, which Shopify stores as `app--<app id>--prestockit`. The admin panel shows the resolved namespace. Only PreStockIt can write these fields. The merchant can read them in the Shopify admin, and the store's theme can read them in Liquid.

| Key                | Type      | On a variant                                                        | On a product                          |
| ------------------ | --------- | ------------------------------------------------------------------- | ------------------------------------- |
| `preorder_active`  | `boolean` | A preorder offer is live for this variant                           | At least one variant has a live offer |
| `ship_date`        | `date`    | Estimated ship date of the live offer. Absent when no offer is live | Earliest ship date among live offers  |
| `waitlist_enabled` | `boolean` | Shoppers can ask for a restock email once this variant is sold out  | True for at least one variant         |

`waitlist_enabled` is the merchant's setting. It does not say that the variant is sold out now: combine it with the variant's own availability.

## Who can read them

| Reader                                             | Supported                                   |
| -------------------------------------------------- | ------------------------------------------- |
| Liquid in the store's theme                        | Yes                                         |
| The merchant, in the Shopify admin                 | Yes, read only                              |
| Another app, through the Admin API                 | No                                          |
| Another app or a custom storefront, Storefront API | Not supported. Use the [public API](api.md) |

The fields live in PreStockIt's reserved app namespace. That is what stops anyone else from changing them, and it is also why other apps cannot read them: Shopify removed public access to app-owned metafields for every API version in 2025, so product read access does not give another app these fields. Shopify does not support reading a reserved namespace from someone else's Storefront API client either, even though the definitions are marked readable on the storefront. A query like that may return `null` at any time.

A Hydrogen or other custom storefront, and any other app, should read the same state from the [public API](api.md) (`GET /v1/variants`, or `variantStates` in the [server client](../storefront-sdk/signup.md)).

## Reading them in Liquid

In a theme:

```liquid
{% assign ps = product.metafields['app--APP_ID--prestockit'] %}
{% if ps.preorder_active.value %}
  <span class="badge">Preorder · ships {{ ps.ship_date.value | date: format: 'abbreviated_date' }}</span>
{% endif %}
```

## How current they are

The worker compares each product with the state PreStockIt holds and writes only what differs.

- A change (an offer starts or ends, a ship date moves, a waitlist is switched) reaches the metafields when the worker next visits that product. The worker walks 100 products per pass (every 30 seconds) and writes up to 40 products or variants per pass. A change on a small catalog shows within a minute or two. The first fill of a large catalog takes about one hour per 4,800 products and variants.
- Values are not written while the catalog is being synced, so a sync never flips offers to "not active".
- If PreStockIt is paused for the store (the merchant has not accepted current terms, or the feature flag is switched off for the whole app) the values stop updating and can become stale.

Treat them as **display hints**. A badge or a ship date may come from a metafield. Whether a preorder can be bought is decided by the selling plan at checkout, and the Preorder block re-reads the offer before every purchase. Do not build an add-to-cart path from the metafields alone: use the Preorder block, the browser SDK or the [public API](api.md).

## Safety of writes

Each write follows the app's rule for Shopify changes: record the intent, send once, confirm by reading Shopify. When an answer is lost, the next pass reads the fields and settles the record. It never sends the same write again without that read. A write Shopify refuses waits ten minutes (an hour when the product or variant no longer exists) before it is tried again.

Definitions are created the same way: the worker reads the existing definitions first and creates only the missing ones.

No buyer or order data is stored or written by this feature.
