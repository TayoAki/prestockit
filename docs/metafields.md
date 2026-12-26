# Product and variant metafields

PreStockIt can mirror its state into app-owned metafields on every product and variant, so the store's theme can read it in Liquid without calling PreStockIt.

- Status: behind the `FEATURE_METAFIELDS` flag, off by default. With the flag on, the store owner switches it on per store in the PreStockIt admin under **Product and variant metafields**. No value and no definition is written before that.
- Switching it off in the admin deletes the six definitions and every value from the store.
- With the flag on, the worker makes one read per store that has not switched the feature on, once, to check that an earlier installation left nothing behind (see [After an uninstall](#after-an-uninstall)). If it finds PreStockIt definitions it deletes them with their values.

## Fields

Namespace `$app:prestockit`. Shopify resolves the `$app:` prefix to the calling app and stores the namespace as `app--<app id>--prestockit`. The admin panel shows the resolved namespace as Shopify reported it. Only PreStockIt can write these fields. The merchant can read them in the Shopify admin (`access.admin: MERCHANT_READ`), and the store's theme can read them in Liquid.

| Key                | Type      | On a variant                                                        | On a product                          |
| ------------------ | --------- | ------------------------------------------------------------------- | ------------------------------------- |
| `preorder_active`  | `boolean` | A preorder offer is live for this variant                           | At least one variant has a live offer |
| `ship_date`        | `date`    | Estimated ship date of the live offer. Absent when no offer is live | Earliest ship date among live offers  |
| `waitlist_enabled` | `boolean` | Shoppers can ask for a restock email once this variant is sold out  | True for at least one variant         |

`waitlist_enabled` is the merchant's setting. It does not say that the variant is sold out now: combine it with the variant's own availability.

The values are the same ones the storefront blocks show. When the store is at a plan limit (`FEATURE_PLANS`), new preorders or signups are not offered and the fields say so too.

The values are booleans and calendar dates. No buyer or order data is stored or written by this feature.

## Who can read them

| Reader                                             | Supported                                   |
| -------------------------------------------------- | ------------------------------------------- |
| Liquid in the store's theme                        | Yes                                         |
| The merchant, in the Shopify admin                 | Yes, read only                              |
| Another app, through the Admin API                 | No                                          |
| Another app or a custom storefront, Storefront API | Not supported. Use the [public API](api.md) |

The fields live in PreStockIt's reserved app namespace. That is what stops anyone else from changing them, and it is also why other apps cannot read them: with `MERCHANT_READ` "the merchant has read-only access. No other apps have access", and Shopify removed the public access levels for app-owned metafields in May 2025 for every API version.

The definitions are created with `access.storefront: PUBLIC_READ`. Shopify documents that setting as what exposes a metafield to the Storefront API, and documents that it "doesn't affect Liquid templates - metafields are always accessible in Liquid regardless of this setting". Shopify's documentation does not say whether a Storefront API client that belongs to someone else can address another app's reserved namespace by its resolved name. We therefore do not support it, and a query like that may return `null` at any time.

A Hydrogen or other custom storefront, and any other app, should read the same state from the [public API](api.md) (`GET /v1/variants`, or `variantStates` in the [server client](../storefront-sdk/signup.md)).

## Reading them in Liquid

In a theme, address the namespace in its resolved form. Copy it from the admin panel (it looks like `app--1234567--prestockit`). The hyphens make bracket notation necessary:

```liquid
{% assign ps = product.metafields['app--APP_ID--prestockit'] %}
{% if ps.preorder_active.value %}
  <span class="badge">Preorder · ships {{ ps.ship_date.value | date: format: 'abbreviated_date' }}</span>
{% endif %}
```

For a variant use `variant.metafields['app--APP_ID--prestockit']` (for example `product.selected_or_first_available_variant.metafields[...]`).

How sure this is: Shopify documents the resolved form (`app--<app id>--<name>`) for the Admin API, and documents `resource.metafields.namespace.key` for Liquid. It documents the `$app:` shorthand in Liquid only inside a theme app extension (`product.metafields["$app:custom"].my_key.value`), which a merchant's own theme file is not. That a theme file reads the resolved namespace with the snippet above is the expected behaviour and is **step 1 of [the verification list](verification/metafields.md)**. It has not been run on a store yet.

## How current they are

The worker compares each product with the state PreStockIt holds and writes only what differs.

- A change (an offer starts or ends, a ship date moves, a waitlist is switched) reaches the metafields when the worker next visits that product. The worker walks 100 products per pass (every 30 seconds) and writes up to 40 products or variants per pass, 8 per request. A change on a small catalog shows within a minute. The first fill of a large catalog takes about one hour per 4,800 products and variants.
- After the owner switches the feature on, the first pass creates the six definitions, confirms them by reading, and starts writing values in the same pass.
- Values are not written while the catalog is being synced, so a sync never flips offers to "not active".
- Once a day PreStockIt reads back what it wrote, 25 products or variants per quiet pass, and writes again whatever Shopify no longer holds as written.

### When they go stale

The values are written by the worker. They stop following PreStockIt's state, and keep their last value in the store, in these cases:

| Case                                                                    | What happens                                                                                                      | What ends it                                                                                                         |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| The catalog is being synced, or its last sync is older than ten minutes | No value is written. The panel says the values may be out of date after 15 minutes                                | The next completed catalog sync                                                                                      |
| The merchant has not accepted the current PreStockIt terms              | The worker does not run for the store. Values keep their last state. The dashboard is behind the agreement screen | The owner accepts the terms                                                                                          |
| `FEATURE_METAFIELDS` is switched off for the whole app                  | Nothing runs: no updates, and no cleanup. Values and definitions stay in every store that had it on               | Switch the flag back on. Before switching it off for good, have each store switch the feature off in the panel first |
| Shopify refuses a definition (for example a definition limit)           | The store is tried again once an hour. Nothing is written meanwhile                                               | The cause is removed. Saving the setting again retries at once                                                       |
| A request fails or its answer is lost                                   | The store rests for two minutes, then the worker reads Shopify and settles before anything is sent again          | Automatic                                                                                                            |
| The app is uninstalled                                                  | See below                                                                                                         |                                                                                                                      |

The admin panel shows when the values were last compared with the catalog, and a warning when no comparison completed in the last 15 minutes. While the feature is being switched off it shows that the definitions are still being removed.

Treat the fields as **display hints**. A badge or a ship date may come from a metafield. Whether a preorder can be bought is decided by the selling plan at checkout, and the Preorder block re-reads the offer before every purchase. Do not build an add-to-cart path from the metafields alone: use the Preorder block, the browser SDK or the [public API](api.md).

### After an uninstall

PreStockIt cannot call Shopify once the app is uninstalled, so it cannot remove the fields at that moment. Shopify documents that app-owned definitions created through the Admin API "can remain, along with their metafields" after an uninstall, and does not guarantee how long. A theme snippet that reads the fields can therefore keep showing the last values after the app is gone. Remove the snippet from the theme when uninstalling, or switch the feature off in the panel and wait until the panel no longer says that the definitions are being removed before uninstalling.

If the app is installed again, the first worker pass with the flag on finds what was left and deletes it, unless the owner switches the feature on, in which case the definitions are reused and the values are brought up to date.

Shopify deletes the values of a deleted definition asynchronously. Whether values written right after switching off and on again can be caught by that deletion is not documented. The daily read-back above repairs it if it happens.

## Safety of writes

Each write follows the app's rule for Shopify changes: record the intent, send once, confirm by reading Shopify.

- **Values.** The products and variants of a batch are marked as pending before `metafieldsSet` is sent. After the answer, PreStockIt reads the fields back and only then records them as written. When an answer is lost (a timeout, a network error, a 5xx, a throttled request), nothing is sent for those products and variants until a later pass has read them: found as written, they are settled, and found unchanged, they wait ten minutes and are then written once more.
- **Batches.** `metafieldsSet` takes at most 25 metafields per call and is atomic. PreStockIt sends at most 24 (8 products or variants with 3 fields). When Shopify refuses an input, nothing of that call is stored: the product or variant Shopify names (`elementIndex` of the error) waits ten minutes (an hour when it no longer exists), and the others are sent again on the next pass, after the read showed they did not land.
- **Removed values.** A field that no longer applies (`ship_date` when the offer ends) is removed with `metafieldsDelete`, under the same pending record and read-back.
- **Definitions.** The worker reads the six definitions first, creates only those the read shows as absent, and reads again to confirm. A create whose answer was lost is never repeated without that read. Deleting follows the same order, and names only the six identifiers in PreStockIt's namespace.
- `compareDigest` (compare-and-set) is not used: the namespace is writable by PreStockIt only, and the worker holds a per-store lock, so there is no concurrent writer to guard against.

A restart at any point resumes from the stored records: the first thing the next pass does for unsettled products and variants is read them.

## Scopes

Writing product and variant metafields and their definitions needs `write_products`, which PreStockIt already has. No new scope and no new webhook.

## Shopify documentation this was checked against

Read in December 2026, Admin GraphQL API version `2026-10` (the `.md` pages name `2026-10` as `latest`):

| What                                                                                                                                            | Source                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `$app` namespaces, ownership, `access.admin` and `access.storefront` values, Liquid is not affected by storefront access                        | https://shopify.dev/docs/apps/build/metafields                                                                 |
| Sub-namespace `$app:<name>` is stored as `app--{id}--<name>`; definitions and values after an uninstall; `TAKEN` on reinstall                   | https://shopify.dev/docs/apps/build/metafields/definitions                                                     |
| Lookup of one definition by owner type, namespace and key, with `$app` resolved and the stored namespace returned                               | https://shopify.dev/docs/api/admin-graphql/2026-10/queries/metafieldDefinition                                 |
| `metafieldDefinitionCreate`, `MetafieldDefinitionInput`, `MetafieldAccessInput`                                                                 | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldDefinitionCreate                         |
| `MERCHANT_READ`, `MERCHANT_READ_WRITE` (the only admin values)                                                                                  | https://shopify.dev/docs/api/admin-graphql/2026-10/enums/MetafieldAdminAccessInput                             |
| `NONE`, `PUBLIC_READ` (the only storefront values)                                                                                              | https://shopify.dev/docs/api/admin-graphql/2026-10/enums/MetafieldStorefrontAccessInput                        |
| Create error codes, including `TAKEN`                                                                                                           | https://shopify.dev/docs/api/admin-graphql/2026-10/enums/MetafieldDefinitionCreateUserErrorCode                |
| `metafieldDefinitionDelete(identifier:, deleteAllAssociatedMetafields:)`: must be `true` in a reserved namespace, deletes values asynchronously | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldDefinitionDelete                         |
| Delete error codes, including `NOT_FOUND`                                                                                                       | https://shopify.dev/docs/api/admin-graphql/2026-10/enums/MetafieldDefinitionDeleteUserErrorCode                |
| `metafieldsSet`: 25 per call, atomic, `compareDigest`, access needed                                                                            | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldsSet                                     |
| `MetafieldsSetInput` fields, `MetafieldsSetUserErrorCode`, `MetafieldsSetUserError.elementIndex`                                                | https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/MetafieldsSetInput                            |
| `metafieldsDelete`, `MetafieldIdentifierInput`, `null` for a metafield that does not exist, `$app` resolved                                     | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldsDelete                                  |
| `metafield(namespace:, key:)` on a product or variant                                                                                           | https://shopify.dev/docs/api/admin-graphql/2026-10/interfaces/HasMetafields                                    |
| Storefront API exposure through `access.storefront`                                                                                             | https://shopify.dev/docs/storefronts/headless/building-with-the-storefront-api/products-collections/metafields |
| `$app:` shorthand in theme app extension Liquid                                                                                                 | https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration                            |
| Liquid `resource.metafields.namespace.key`                                                                                                      | https://shopify.dev/docs/api/liquid/objects/metafield                                                          |
| Public access to app-owned metafields removed (May 2025)                                                                                        | https://shopify.dev/changelog/public-access-for-app-owned-metafields-and-metaobjects-is-now-disabled           |

Where the documentation is silent, this page says so and the point is on the [verification list](verification/metafields.md): the Liquid form in a merchant's theme file, what Shopify answers for a `metafieldsSet` whose owner no longer exists, reading the resolved namespace from another Storefront API client, and how long values survive a deleted definition or an uninstall.
