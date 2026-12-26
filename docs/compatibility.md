# Bundle compatibility

How a PreStockIt preorder behaves when the product is a bundle, a bundle
component, or managed by a bundle app. Researched December 2026 from
Shopify's documentation. **No combination below has been tested on a
store.** "Documented" means Shopify's documentation describes the behaviour;
"Not tested" means we have neither documentation nor a test.

The app warns in the dashboard panel "Channels, wholesale and bundles"
(flag `FEATURE_CHANNELS`) when it detects any of these on a product.

## What Shopify documents

- A selling plan group must opt in with `preservesTransformations: true` on
  `SellingPlanGroupInput` for Shopify to expand or merge bundles sold with
  its plans. The field exists from Admin API **2027-01**. The default is
  false, and then "an expanded bundle parent stays in the cart as a single
  line without its components" and a merged bundle's components stay
  separate lines. Fixed bundles with selling plans are generally available;
  bundles from cart transform functions are in early access and need a
  function on API 2027-01 or later.
  Source: <https://shopify.dev/docs/apps/build/purchase-options/subscriptions/selling-plans/sell-bundles-with-selling-plans>
- Help Center: fixed and multipack bundles can carry purchase options; for
  pre-orders "you need to use a compatible third-party app that supports
  product bundles". Bundles cannot contain other bundles. "Draft orders
  might default to an older checkout version that doesn't support bundles."
  Source: <https://help.shopify.com/en/manual/products/bundles/eligibility-and-considerations>
- For merged bundles, `requiresSellingPlan` is checked on each component
  product, not on the bundle product (same developer page).

PreStockIt talks to Admin API **2026-10** (`version` in `shop.js`), so its
selling plan groups cannot opt in yet. Until they do, Shopify does not
expand a bundle that is sold as a PreStockIt preorder.

## Table

| Bundle type or app                                                                         | How it builds bundles                                                          | A PreStockIt preorder on the bundle product                                                                                                                                                                          | A preorder on a component product                                                                                   | Detected by the app                                                                              | Status                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| Shopify Bundles, fixed bundle or multipack                                                 | Shopify's native variant components (`requiresComponents`, `bundleComponents`) | Sold as one line, **not expanded** into components, because the plan group does not set `preservesTransformations`. Do not preorder a bundle product until the app opts in                                           | The bundle is sold without preorder terms. A component that requires a selling plan may make the bundle unavailable | Yes: `bundle_parent`, `bundle_component` (Shopify fields)                                        | Documented, not tested         |
| Shopify Bundles, customized bundle                                                         | Cart transform function                                                        | Early access at Shopify for selling plans. Treat as not supported                                                                                                                                                    | Same as above                                                                                                       | Only through the native fields, if the app sets them                                             | Documented as early access     |
| Any app that uses Shopify's native bundle fields (many "infinite options" and kit apps do) | Same as fixed bundles                                                          | Same as fixed bundles                                                                                                                                                                                                | Same as fixed bundles                                                                                               | Yes, same fields                                                                                 | Documented, not tested         |
| Simple Bundles & Kits                                                                      | Bundle product that the app breaks into component SKUs after the order         | The preorder is one line for the bundle SKU. Whether the app's order breakdown respects the selling plan is unknown                                                                                                  | Unknown                                                                                                             | Heuristic: name match on tags, product type or metafield namespace (`bundle_app`)                | Not tested                     |
| Bundler, Fast Bundle, Kaching Bundles, Wide Bundles, PickyStory, Rebuy, Bundles.app        | Mostly discounts, cart transforms or draft orders applied to ordinary products | A discount bundle of a plan-only product needs every buyer to pick the preorder plan. A cart-transform bundle falls under the Shopify rule above. A draft-order bundle cannot carry a pre-order plan (`channels.md`) | Same                                                                                                                | Heuristic name match only. Most of these leave no trace on the product that another app can read | Not tested                     |
| Bundle apps that create their own checkout or draft order                                  | Draft orders                                                                   | Not possible: draft orders do not accept pre-order selling plans                                                                                                                                                     | Not possible                                                                                                        | No                                                                                               | Documented (draft-order limit) |

## How detection works, and its limits

- **Native bundle (reliable).** `ProductVariant.requiresComponents`,
  `ProductVariant.productVariantComponents`,
  `Product.hasVariantsThatRequiresComponents`, `Product.bundleComponents`
  mark a bundle parent. `ProductVariant.productParents` lists bundles that
  contain the variant. These need only `read_products`.
- **Bundle app (heuristic).** `bundleSignatures` in
  `features/channels/assess.js` matches app names against the product's
  tags, product type and metafield namespaces. It is a name match and the
  warning says so. We did not confirm any of these signatures with the app
  vendors, and an app that keeps its data in its own reserved metafield
  namespace or outside Shopify is invisible to us.
- **Not detected.** Cart transform functions of other apps, discount-based
  bundles, and whether a bundle app is installed at all. Shopify does not
  expose another app's functions or the list of installed apps to us.

## What to tell a merchant

1. Do not put a preorder on a bundle product today. Put it on the component
   and sell the component on its own until it is back in stock.
2. If a preorder product is a component of a bundle, pause the bundle or
   remove the component from it while the offer is live.
3. If the warning names a bundle app, test one order on a development store
   before going live, and tell us the result so this table can say
   "Tested".

## To close the gap

- Move the Admin API version to 2027-01 and set
  `preservesTransformations: true` when creating the selling plan group
  (`publish` in `shop.js`). That is a change to a shared file and needs a
  store test: it is listed as an integrator task, not done here.
- Test each row on a development store and replace "Not tested".
