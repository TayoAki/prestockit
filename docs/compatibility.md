# Bundle compatibility

How a PreStockIt preorder behaves when the product is a bundle, a bundle
component, or managed by a bundle app. The Shopify statements below were
read on shopify.dev on 26 December 2026. **No combination below has been
tested on a store.** In the Status column, "Documented" means Shopify's
documentation describes the behaviour (source given), and "Not tested"
means we have neither documentation nor a test. No row says "Tested".

The app warns in the dashboard panel "Channels, wholesale and bundles"
(flag `FEATURE_CHANNELS`) when it detects any of these on a product. A
product without such a warning is **not** thereby compatible: see "How
detection works, and its limits".

## What Shopify documents

Source for every quotation in this section:
<https://shopify.dev/docs/apps/build/purchase-options/subscriptions/selling-plans/sell-bundles-with-selling-plans>

- "The `preservesTransformations` field on selling plan groups is available
  in version `2027-01` and later of the GraphQL Admin API." Checked:
  `SellingPlanGroupInput` has no such field in 2026-10 and has it in 2027-01
  (<https://shopify.dev/docs/api/admin-graphql/2027-01/input-objects/SellingPlanGroupInput>).
- "Shopify applies an expand or merge operation … to a line with a selling
  plan only when the selling plan group opts in. A group opts in when its
  `preservesTransformations` field is `true`. The default is `false`".
- "If a group doesn't opt in, then Shopify doesn't expand or merge bundles
  that are sold with its selling plans … For an expanded bundle, the bundle
  parent stays in the cart as a single line without its components. If the
  bundle parent variant has `requiresComponents` set to `true`, then Shopify
  removes it from the cart and checkout, and the customer can't buy it. For
  a merged bundle, the components stay in the cart as separate lines at
  their own prices, without the bundle price."
- "Fixed bundles are generally available with selling plans. Bundles from
  cart transform functions, both expand and merge, are in early access."
  A cart transform function "must target API version `2027-01` or later".
- "For a merged bundle, Shopify checks each component product, not the
  bundle product. Set `requiresSellingPlan` to `true` on each component
  product that must have a selling plan."
- `ProductVariant.requiresComponents`: "If `true`, then the product variant
  can only be purchased as a parent bundle with components and it will be
  omitted from channels that don't support bundles."
  (<https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant>)

The page speaks of selling plans in general and its examples are
subscriptions. Whether a `PRE_ORDER` plan may opt in is not documented.

Not re-read: an earlier version of this page quoted the Help Center
("Eligibility and considerations" for bundles) on pre-orders needing a
compatible third-party bundle app and on draft orders. The Help Center
refused automated access in this session, so those statements are removed.

PreStockIt talks to Admin API **2026-10** (`version` in `shop.js`), so its
selling plan groups cannot opt in. **Corrected against the documentation:**
this page used to say a native bundle is then "sold as one line, not
expanded". That is only true when the bundle variant does not require
components. A fixed bundle or multipack variant has `requiresComponents:
true`, and Shopify then removes it from the cart: a preorder on such a
bundle product cannot be bought at all. The warning text was changed to say
so. Separately, the built-in publish path already refuses a product that is
a bundle or a bundle component (`requireStandaloneProduct` in
`campaigns.js`).

## Table

| Bundle type or app                                                                         | How it builds bundles                                                          | A PreStockIt preorder on the bundle product                                                                                                                                             | A preorder on a component product                                                                                   | Detected by the app                                                                              | Status                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| Shopify Bundles, fixed bundle or multipack                                                 | Shopify's native variant components (`requiresComponents`, `bundleComponents`) | **Cannot be bought.** The plan group does not set `preservesTransformations`, so Shopify does not expand the bundle and removes a parent variant that requires components from the cart | The bundle is sold without preorder terms. A component that requires a selling plan may make the bundle unavailable | Yes: `bundle_parent`, `bundle_component` (Shopify fields)                                        | Documented, not tested         |
| Shopify Bundles, customized bundle                                                         | Cart transform function                                                        | Early access at Shopify for selling plans. Treat as not supported                                                                                                                       | Same as above                                                                                                       | Only through the native fields, if the app sets them                                             | Documented as early access     |
| Any app that uses Shopify's native bundle fields (many "infinite options" and kit apps do) | Same as fixed bundles                                                          | Same as fixed bundles. If the parent variant does not require components, it stays one line without its components                                                                      | Same as fixed bundles                                                                                               | Yes, same fields                                                                                 | Documented, not tested         |
| Simple Bundles & Kits                                                                      | Bundle product that the app breaks into component SKUs after the order         | The preorder is one line for the bundle SKU. Whether the app's order breakdown respects the selling plan is unknown                                                                     | Unknown                                                                                                             | Heuristic: name match on tags, product type or metafield namespace (`bundle_app`)                | Not tested                     |
| Bundler, Fast Bundle, Kaching Bundles, Wide Bundles, PickyStory, Rebuy, Bundles.app        | Mostly discounts, cart transforms or draft orders applied to ordinary products | Not known for any of these apps. In general: a cart-transform bundle falls under the Shopify rule above, and a draft-order bundle cannot carry a pre-order plan (`channels.md`)         | Not known                                                                                                           | Heuristic name match only. Most of these leave no trace on the product that another app can read | Not tested                     |
| Bundle apps that create their own checkout or draft order                                  | Draft orders                                                                   | Not possible: draft orders do not accept pre-order selling plans                                                                                                                        | Not possible                                                                                                        | No                                                                                               | Documented (draft-order limit) |

The column "How it builds bundles" for the third-party apps is our
understanding of those apps, not a statement by Shopify or the vendors, and
was not checked in this session. Treat it as unverified.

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
- **The heuristic can only add a warning.** No match never clears anything:
  the text shown for a clean check says that bundle apps working through
  discounts or cart functions cannot be detected, and `clearance()` is
  refused by any bundle warning until the merchant acknowledges it
  (tested in `features/channels/channels.test.mjs`, "bundles: the name
  heuristic can only add a warning").

## What to tell a merchant

1. Do not put a preorder on a bundle product. With a native bundle the
   customer cannot buy it. Put it on the component and sell the component on
   its own until it is back in stock.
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
- Test each row on a development store and replace "Not tested": steps 8
  and 9 of `verification/channels.md`.
