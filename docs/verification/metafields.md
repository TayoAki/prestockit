# Verification: product and variant metafields

What the automated tests cannot show, because it needs a real Shopify store. Run on a development store with the staging app installed, `FEATURE_METAFIELDS=1`, the terms accepted, and at least one product with a live preorder offer (variant A), one sold-out product with the waitlist on (variant B) and one ordinary product. Most important first. Feature documentation: [../metafields.md](../metafields.md).

You need: the PreStockIt admin as the store owner, the Shopify admin, the theme editor's code view, and a way to run Admin GraphQL as the app. The Shopify GraphiQL app runs as a different app and cannot see these fields: use the offline token of the staging app with `curl`, or `shopify app dev` and its GraphiQL (press `g`).

## 1. A theme file reads the fields in Liquid

This is the point of the feature and the one thing Shopify's documentation does not state for a merchant's theme file.

1. PreStockIt admin → **Product and variant metafields** → tick **Keep metafields in step**. Wait one minute and reload.
2. Expected: "Definitions ready: 6 of 6", "Products and variants in step" equals products plus variants in the catalog (it may take several passes on a large catalog), "Waiting for confirmation: 0", and a line "Last compared with your catalog: <a time in the last minute>". Note the namespace shown in the panel, for example `app--1234567--prestockit`.
3. Online Store → Themes → Edit code → `sections/main-product.liquid` (any product template section). Add, with the namespace from step 2:

   ```liquid
   {% assign ps = product.metafields['app--1234567--prestockit'] %}
   <p id="ps-check">
     active={{ ps.preorder_active.value }} ship={{ ps.ship_date.value }}
     waitlist={{ ps.waitlist_enabled.value }}
     variant-active={{ product.selected_or_first_available_variant.metafields['app--1234567--prestockit'].preorder_active.value }}
   </p>
   ```

4. Open the product with the live offer. Expected: `active=true ship=<the offer's ship date> waitlist=… variant-active=true`.
5. Open the ordinary product. Expected: `active=false ship= waitlist=true` (or `false` when its waitlist is off).

If the line is empty for every product: the resolved namespace is wrong or Liquid does not expose it. Run query 2a and compare the `namespace` it returns with the one in the snippet. If they are equal and Liquid still prints nothing, the feature does not work as documented: keep the flag off and report it. Also try `product.metafields['$app:prestockit']` and note whether that works in a theme file (it is documented for theme app extensions only).

## 2. The Admin API shapes

Run as the staging app.

a. Definitions exist, with the access we asked for:

```graphql
query {
  metafieldDefinition(
    identifier: {
      ownerType: PRODUCT
      namespace: "$app:prestockit"
      key: "ship_date"
    }
  ) {
    id
    namespace
    key
    type {
      name
    }
    access {
      admin
      storefront
    }
    metafieldsCount
  }
}
```

Expected: `namespace` is `app--<app id>--prestockit` and equals the panel, `type.name` is `date`, `access` is `{ admin: MERCHANT_READ, storefront: PUBLIC_READ }`. Repeat with `ownerType: PRODUCTVARIANT` and with the keys `preorder_active` and `waitlist_enabled` (`boolean`). If `metafieldDefinition` returns `null` while the panel says 6 of 6, the `$app:` prefix is not resolved by this query: report it, the feature would create duplicates-refused-as-`TAKEN` forever.

b. Values:

```graphql
query {
  product(id: "gid://shopify/Product/<id of the preorder product>") {
    active: metafield(namespace: "$app:prestockit", key: "preorder_active") {
      value
      type
    }
    ship: metafield(namespace: "$app:prestockit", key: "ship_date") {
      value
      type
    }
  }
}
```

Expected: `true`/`boolean` and the ship date/`date`.

c. In the Shopify admin open the preorder product → **Metafields** (or Settings → Custom data → Products). Expected: the three PreStockIt fields are visible and cannot be edited.

## 3. Values follow a change

1. End the preorder offer of variant A in PreStockIt (or move its ship date).
2. Wait one minute. Reload the storefront product page with the snippet from step 1.
3. Expected: `active=false ship=` (or the new date). In query 2b `ship` is `null` after an offer ended: the field was deleted, not set to an empty value.

If the old date stays for more than ten minutes, read the app log for `Feature tick failed metafields` and report the error class shown.

## 4. Switching off removes everything, and only ours

1. Before switching off, create a merchant metafield definition by hand: Settings → Custom data → Products → Add definition, namespace and key `custom.ship_date`, type Date, and give one product a value.
2. PreStockIt admin → untick **Keep metafields in step**. Expected at once: "Removing the definitions and their values from your store."
3. Wait one minute, reload. Expected: "Off. …" and no removing line.
4. Run query 2a for all six identifiers. Expected: `null` each time.
5. Run query 2b. Expected: both `null`. Shopify deletes values asynchronously: if they are still there, repeat after 5 and after 30 minutes and note how long it took.
6. The `custom.ship_date` definition and its value from step 1 are untouched.
7. Reload the storefront page: the snippet prints empty values.

## 5. Off and on again

Shopify documents that the values of a deleted definition are deleted asynchronously, and not whether a value written right afterwards can be caught by that deletion.

1. Switch the feature off, wait until the panel shows "Off", and switch it on again within a minute.
2. After two minutes run query 2b. Expected: the values are present.
3. Run it again after one hour. Expected: still present. If they disappeared, note it: PreStockIt repairs it only at its daily read-back, so a store that toggles would show no badge for up to a day. Report it so the read-back can run sooner after a switch-on.

## 6. A refused or impossible write

1. Delete one variant in the Shopify admin and, before the catalog sync runs (within a minute), change something PreStockIt tracks on its product (switch its waitlist).
2. Expected: no error for the merchant. In the log at most one `Feature tick failed metafields` line. The other products keep updating (repeat step 3 on another product).

What to record: whether Shopify answers `metafieldsSet` for a deleted owner with a `userErrors` entry that has `elementIndex` set, or with a top-level GraphQL error. Either is handled (the second rests the store for two minutes), but note which.

## 7. Uninstall and reinstall

1. With the feature on and values present, uninstall the app from the store.
2. Reload the storefront page with the snippet. Record whether the values are still printed, and for how long (check after 1 hour and 1 day). Shopify documents that they "can remain".
3. Install the app again, accept the terms, do **not** switch the feature on. Wait two minutes.
4. Expected: query 2a returns `null` for all six, and the snippet prints empty values (allow for the asynchronous deletion). The panel shows the feature off.

If the values stay after step 3 for more than an hour, report it: the cleanup on first sight did not run or was refused.

## 8. Another reader

Optional, to replace "not supported" in the documentation by a fact. With a Storefront API token of the store (Headless channel), run:

```graphql
{
  product(id: "gid://shopify/Product/<id>") {
    metafield(namespace: "app--<app id>--prestockit", key: "preorder_active") {
      value
    }
  }
}
```

Record whether it returns the value or `null`. Either way nothing changes in the code. If it returns the value and that is unwanted, the definitions can be created with `storefront: NONE` instead (one line in `features/metafields/index.js`), because Liquid does not depend on it according to Shopify's documentation. Decide after step 1 confirmed Liquid.

## 9. Owner decisions

- **Turning the flag off.** With `FEATURE_METAFIELDS` off nothing runs, including cleanup. Before turning it off for good, each store that has the feature on must switch it off in the panel while the flag is still on. To list them: `SELECT shop FROM metafields_settings WHERE enabled=1` on the app database.
- **Definitions in the app configuration.** Shopify deletes definitions declared in `shopify.app.toml` when the app is uninstalled, which would close the uninstall case in step 7. Such definitions exist in every store, cannot be created or deleted through the API, and the per-store switch would then only control the values. That is a design change, not made here.
