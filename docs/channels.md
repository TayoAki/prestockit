# Channels: where a preorder can and cannot be sold

Workstream CHN, parity rows 25, 26 and 84. Researched December 2026 against
Shopify's public documentation. Every claim below links to its source.
Nothing here was exercised on a store or a POS device: see
[Not verified](#not-verified).

## Summary

| Channel                                                                        | Can it sell a `PRE_ORDER` selling plan?                                  | What PreStockIt does (flag `FEATURE_CHANNELS`)                                                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Online Store                                                                   | Yes                                                                      | Unchanged. This is the only checkout that sells the preorder                                                                                      |
| Shopify POS                                                                    | **No.** POS supports subscription plans only, and not plan-only products | Warns before go-live. POS extension: staff email the customer a link to preorder online, or register a restock alert                              |
| B2B (companies, catalogs, B2B checkout)                                        | **No.** B2B checkout accepts one-time purchases only                     | Warns when a product is in a B2B catalog. The merchant chooses per product: exclude wholesale buyers, or take wholesale preorders as draft orders |
| Draft orders                                                                   | **No.** Draft orders accept recurring subscription plans only            | The wholesale draft order carries the ship date as line attributes, not a selling plan                                                            |
| Shop                                                                           | Not documented for preorders. Subscriptions are supported                | Warns that the product leaves Shop while the offer is live                                                                                        |
| Every other sales channel (Facebook & Instagram, Google, TikTok, marketplaces) | No, while the product is plan-only                                       | Warns, naming each channel                                                                                                                        |

## What Shopify documents

### A plan-only product is unpublished everywhere but the Online Store

PreStockIt sets `requiresSellingPlan: true` on the product (`protect` in
`shop.js`) so that it cannot be bought without the preorder terms.
Shopify's description of that field on `ProductUpdateInput` says that if you
make a product subscription-only, "then the product is unpublished from all
channels except the online store."
Source: <https://shopify.dev/docs/api/admin-graphql/latest/input-objects/ProductUpdateInput>

Consequence: the moment an offer goes live, the product disappears from POS,
Shop and every app channel. STOQ's merchants complain about the opposite
failure too ("sales from another channel arrive without preorder details"):
that happens when the product is _not_ plan-only and stays published on a
channel that ignores the selling plan. Both cases are detected
(`channel_loss` before go-live, `sold_without_terms` while live).

### Pre-order selling plans: the official limitation list

Shopify's "About pre-order and Try Before You Buy" page lists, under
limitations:

- Pre-orders and TBYB **can't be processed through Shopify POS**.
  Subscriptions can, with their own limits.
- Pre-orders and TBYB **can't be used on draft orders**. Subscriptions can.
- Subscriptions, pre-orders and TBYB **can't be used with B2B**.
- Cart permalinks do not support pre-order and TBYB options.
- The Order Edits API only supports removing a pre-order product.
- "Customers can't use local payment methods for subscriptions, pre-orders
  and TBYB."

Source: <https://shopify.dev/docs/apps/build/purchase-options/deferred>

### POS

- POS UI extensions gained selling-plan support in API version 2025-10:
  `cart.addLineItemSellingPlan({ lineItemUuid, sellingPlanId, sellingPlanName })`
  and `cart.removeLineItemSellingPlan(uuid)`, with `LineItem.sellingPlan`,
  `requiresSellingPlan` and `hasSellingPlanGroups`.
  Source: <https://shopify.dev/docs/api/pos-ui-extensions/latest/target-apis/contextual-apis/cart-api>
  and <https://shopify.dev/changelog/subscription-selling-plan-support-with-pos-ui-extensions>
- The tutorial for it states: "Shopify POS currently only supports
  subscription selling plans" (filter by `category === 'SUBSCRIPTION'`) and
  "Shopify POS currently doesn't support subscription-only products."
  Source: <https://shopify.dev/docs/apps/build/pos/tutorials/build-subscription-extension>
- An extension calls its own backend with a session token:
  `shopify.session.getSessionToken()` returns a Shopify OpenID Connect ID
  token for the authenticated account, or `undefined` when that account has
  no permission for the app. The server must allow CORS from
  `https://cdn.shopify.com` and `https://extensions.shopifycdn.com` and
  answer the preflight with 204. POS refuses non-HTTPS requests.
  Source: <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/server-communication>
  and <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/target-apis/standard-apis/session-api>

**Conclusion.** A POS extension cannot attach a `PRE_ORDER` plan to a POS
cart line, and the plan-only product is not on POS at all. Charging a
"preorder" at the till as an ordinary sale would produce an order without
the selling plan: no ship date on the order, no delay notices, no buyer
self-cancellation (App Store requirement 5.4.8) and no preorder reporting.
We do not do that.

### B2B

- Help Center, "Requirements and considerations for using B2B", lists
  **Subscriptions** among the features that "aren't compatible with B2B",
  together with accelerated checkouts, local delivery, pickup points and
  tipping.
  Source: <https://help.shopify.com/en/manual/b2b/getting-started/considerations>
- The developer page above says the same for pre-orders and TBYB.
- Developers report the checkout error "Only one-time purchase is available
  for B2B orders" when a selling plan reaches a company's cart, and a
  Shopify staff reply calling it a known limitation without a timeline.
  This is a community thread, not documentation.
  Source: <https://community.shopify.dev/t/one-time-purchase-selling-plans-are-not-compatible-with-b2b-context/20763>
- `DraftOrderLineItemInput` has no selling plan field. Its fields are
  `appliedDiscount`, `components`, `customAttributes`,
  `generatePriceOverride`, `originalUnitPriceWithCurrency`, `priceOverride`,
  `quantity`, `requiresShipping`, `sku`, `taxable`, `title`, `uuid`,
  `variantId`, `weight`.
  Source: <https://shopify.dev/docs/api/admin-graphql/latest/input-objects/DraftOrderLineItemInput>
- B2B catalogs are publications: a product is sold to a company location
  when it is published to the publication of that location's
  `CompanyLocationCatalog`. `Publication.catalog` returns the catalog.
  Source: <https://shopify.dev/docs/api/admin-graphql/latest/objects/Publication>

**Conclusion.** "The offer applies to B2B catalogs" cannot mean a selling
plan in the B2B checkout, and "the draft order carries the selling plan" is
not possible for a pre-order plan. What is possible is a draft order for the
company location whose line states the preorder terms as attributes.

### Shop

- Shop shows subscription options from subscription apps, and the merchant
  can turn that off (Sales channels > Shop > Settings > Subscriptions).
  The page does not mention pre-orders.
  Source: <https://help.shopify.com/en/manual/online-sales-channels/shop/manage-shop-store/products-and-collections>
- A plan-only product is unpublished from Shop by the rule above.

**Conclusion.** We found no statement that Shop sells a pre-order selling
plan. We treat Shop like any other channel: it loses the product while the
offer is live.

## What is built

All of it is behind `FEATURE_CHANNELS` (off by default), in
`features/channels/`.

### 1. Channel detection and warnings

`channelsCheck` reads `Product.resourcePublicationsV2` and the bundle fields
with the signed-in staff member's token and turns them into warnings
(`assess.js`). The worker runs the same check with the offline token, a few
variants per pass and every six hours per variant, for live offers and for
saved drafts that are not live yet (latest `draft_history` revision with a
name, no plan). The stored result therefore shows on the dashboard without
anyone pressing Check. A result from the other phase (a draft that went
live, a paused offer) is replaced on the next pass.

| Code                                              | Severity | When                                                                                                                                                  |
| ------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channel_loss`                                    | warning  | Not live yet, and the product is published on POS, Shop or an app channel                                                                             |
| `sold_without_terms`                              | critical | Live, the product is no longer plan-only, and it is published on POS, Shop, an app channel or a B2B catalog (whatever wholesale decision is recorded) |
| `pos_handoff`                                     | info     | The product is on POS                                                                                                                                 |
| `b2b_undecided`                                   | warning  | The product is in a B2B catalog and no wholesale decision is recorded                                                                                 |
| `b2b_excluded`, `b2b_draft`                       | info     | Same, with the decision recorded                                                                                                                      |
| `publications_unknown`                            | info     | The app lacks `read_publications`                                                                                                                     |
| `publications_truncated`                          | info     | More than 50 publications                                                                                                                             |
| `bundle_parent`, `bundle_component`, `bundle_app` | warning  | See `compatibility.md`                                                                                                                                |

The merchant acknowledges exactly the warnings shown (`channelsAcknowledge`
binds to a digest of them). `clearance(d, shop, variant)` exported from
`features/channels/index.js` is true when a check from the last 24 hours is
clean or acknowledged.

**Limit.** The feature cannot stop the built-in publish action: that code is
in `server.js` and `shop.js`, which a feature may not edit. Today the
warning is shown in the dashboard panel, from the worker's check or the
merchant's own.
To make it a hard gate, the integrator calls `clearance()` in the publish
path (listed under shared edits in the hand-over).

### 2. B2B and wholesale

Per product the merchant records one of:

- **Excluded.** Wholesale buyers cannot preorder. The theme block
  "Wholesale preorder notice" (`extensions/preorder/blocks/wholesale-notice.liquid`,
  Liquid only) tells a signed-in B2B customer so on the product page, in
  English, French or Spanish, instead of letting them reach a checkout error.
  We do not unpublish the product from the B2B catalog ourselves.
- **Draft orders.** For a live offer, `channelsDraftCreate` creates one draft
  order for a company location: `purchasingEntity.purchasingCompany` from
  the company's main contact, tags `prestockit-preorder` and a unique
  `psk-…` tag, a note, and the line attributes `Preorder: Ships on or after
<date>` and `_prestockit_plan`. The merchant reviews, prices and sends the
  invoice from Shopify.

Safety, following `pending_plans` in `shop.js`: the intent row is written
first with the unique tag; the mutation is sent once; the result is confirmed
by reading the draft; a lost answer is resolved by searching for the tag
(on the next click and in the worker) and never by sending again. A row
stores no company, contact or buyer value.

While a request for a variant is unanswered, no other request for that
variant is sent, whatever idempotency key it carries (a reloaded page has a
new key): the open request is reconciled by reading and returned instead
(`pending`, or `earlier` once it is settled). The same key with another
quantity answers `changed` and stays open. The panel keeps the form values
and the key across redraws, and lists the last ten requests (unanswered
ones first) with their state, so a pending or created draft is still visible
after a reload.

**What a draft-order preorder is not.** The resulting order has no selling
plan. It does not appear in PreStockIt's preorder reports, gets no delay
notice and no buyer self-cancellation link, and Shopify does not hold its
fulfillment until the ship date. The panel says so next to the form.

### 3. POS extension (`extensions/prestockit-pos`)

Targets: `pos.home.tile.render`, `pos.home.modal.render`,
`pos.product-details.action.menu-item.render`,
`pos.product-details.action.render`. Backend: `/f/channels/pos/*`,
authorized by the POS session token (HS256 with the client secret, audience,
expiry, matching `iss` and `dest`, installed and permitted shop, merchant
agreement). The shop is never read from the body.

- **Live preorder → hand-off.** Staff enter the customer's email and confirm
  the customer asked for it. The customer receives one email with the product
  link and completes the preorder online, with the real terms and their own
  payment method. The link is also shown on screen. One email per key and per
  customer, variant and day; a throttled send is retried by the worker with
  the identical message; the address is sealed while a retry is possible and
  deleted once the provider accepts it.
- **Sold out → restock alert (row 84).** The address is registered through
  the built-in alert store (`alerts.js`), so sending, the removal link,
  retention, erasure and the data export already cover it.

### 4. Bundles

See `compatibility.md`.

## Not verified

- Nothing was run against a Shopify store or a POS device. GraphQL shapes
  come from the 2026-10 reference and the type definitions of
  `@shopify/ui-extensions` 2026.10.
- That `resourcePublicationsV2` returns B2B catalog publications for a
  product, and which scope besides `read_publications` that needs.
- The app handles used to recognise Shopify's own channels (`online_store`,
  `pos`, `shop`). Titles are matched as a fallback, and an unrecognised
  channel is still reported under its own title.
- Whether a plan-only product is also removed from B2B catalog publications,
  or stays listed and fails at checkout. Either way the B2B buyer cannot
  preorder it.
- Whether Shopify accepts a draft order line for a product with
  `requiresSellingPlan: true`. If it refuses, `channelsDraftCreate` reports
  "rejected" and creates nothing.
- That a POS session token carries the same claims as an App Bridge session
  token (`iss`, `dest`, `aud`, `sub`, `exp`). The documentation only calls it
  a Shopify OpenID Connect ID token.
- Whether the Shop channel shows a non-plan-only product with a pre-order
  selling plan, and with which terms.
