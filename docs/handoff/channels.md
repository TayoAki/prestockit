# Open items reported by team channels

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- POS cannot take a preorder payment. Shopify states POS supports only SUBSCRIPTION selling plans and not plan-only products, and that pre-orders cannot be processed through POS. The extension emails or shows a link instead; it never adds a preorder to the POS cart.
- A draft order cannot carry a pre-order selling plan (DraftOrderLineItemInput has no selling plan field; Shopify says pre-orders cannot be used on draft orders). The B2B draft carries the ship date as line attributes and tags only. Those orders are outside preorder reports, delay notices, buyer self-cancellation and Shopify's fulfillment hold.
- An offer cannot 'apply to B2B catalogs' as a selling plan: B2B checkout accepts one-time purchases only. The 'excluded' mode records the decision and shows a storefront notice; it does not unpublish the product from the B2B catalog.
- The warning does not block go-live. The publish action lives in server.js/shop.js, which I may not edit; `clearance()` is exported for the integrator.
- Nothing was verified on a Shopify store or POS device. GraphQL shapes come from the 2026-10 reference and the installed type definitions.
- Unverified API details: that resourcePublicationsV2 returns CompanyLocationCatalog publications for a product and which scope that needs; the argument `onlyPublished:false`; `AppCatalog.apps{handle title}`; `ProductVariant.productParents`; `Company.mainContact`.
- Unverified: the app handles used to recognise Shopify's own channels (online_store, pos, shop). Titles are matched as a fallback and unknown channels are still reported by title.
- Unverified: that a POS session token has the same claims as an App Bridge session token (iss, dest, aud, sub, exp). Shopify only calls it an OpenID Connect ID token. If the claims differ, the POS routes answer 401.
- Unverified: whether Shopify accepts a draft-order line for a product with requiresSellingPlan=true. If not, channelsDraftCreate reports 'rejected' and creates nothing.
- Unverified: whether a plan-only product is also removed from B2B catalog publications or stays listed and fails at checkout.
- Shop channel: I found no Shopify statement on whether Shop sells or displays a pre-order selling plan (only subscriptions are documented). It is treated like any other channel that loses the product.
- Bundle-app detection beyond Shopify's native bundle fields is a name heuristic on tags, product type and metafield namespaces. No signature was confirmed with a vendor; discount-based and cart-transform bundle apps, and whether a bundle app is installed at all, cannot be detected.
- No row of docs/compatibility.md was tested; each is marked 'documented' or 'not tested'.
- The POS extension was type-checked but not bundled with the Shopify CLI or run in POS. It has no uid yet. A QR code for the preorder link was dropped because s-qr-code is not available to these targets in the installed types; the link is shown as text.
- The POS home-tile search lists up to 10 products and 20 variants each, with no pagination.
- The first full-suite log was overwritten by another team in the shared scratchpad, so I ran the full suite a second time to a private file. The reported result is from that second run.
