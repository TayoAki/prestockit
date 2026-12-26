# Channels: where a preorder can and cannot be sold

Workstream CHN, parity rows 25, 26 and 84. Flag `FEATURE_CHANNELS` (off by
default), code in `features/channels/` and `extensions/prestockit-pos/`.

Every quotation below was read on shopify.dev on 26 December 2026 (Admin
GraphQL and POS UI extensions reference version **2026-10**). Where
Shopify's documentation says nothing, this page says "not documented".
Nothing here was exercised on a store or a POS device: the tester steps are
in [`verification/channels.md`](verification/channels.md).

The Shopify Help Center (help.shopify.com) refused automated access during
that session, so no Help Center page is quoted here. Statements that earlier
versions of this page took from the Help Center were removed or are marked
"not re-read".

## Summary: what Shopify allows for a selling plan, per channel

| Channel                                 | Subscription plan (`SUBSCRIPTION`)                                                           | Pre-order plan (`PRE_ORDER`) | What PreStockIt does                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Online Store checkout                   | Yes                                                                                          | Yes                          | Unchanged. The only checkout that sells the preorder                                                                                      |
| Shopify POS                             | Yes, with limits. Not for plan-only products                                                 | **No**                       | Warns before go-live. POS extension: staff email the customer the link to preorder online, or register a restock alert. Never a cart line |
| B2B (companies, catalogs, B2B checkout) | **No**                                                                                       | **No**                       | Warns when the product is sold through a B2B catalog. Per product the merchant excludes wholesale buyers or takes wholesale draft orders  |
| Draft orders                            | Yes from Admin API 2027-01 (`sellingPlanId` on the line), recurring plans only. **Not B2B**  | **No**                       | The wholesale draft order carries the ship date as line attributes. No selling plan is attached and nothing says one is                   |
| Shop (channel and app)                  | Not documented on shopify.dev                                                                | Not documented               | Treated like every other channel: warns that the product leaves it while the offer is live                                                |
| Every other sales channel               | Not documented per channel. A plan-only product is unpublished from all but the online store | Same                         | Warns, naming each channel. A channel the app cannot identify is reported under its own name, never ignored                               |

## What Shopify documents, with the wording

### Selling plan categories

`SellingPlanCategory` has four values: `OTHER`, `PRE_ORDER`, `SUBSCRIPTION`,
`TRY_BEFORE_YOU_BUY`.
Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/enums/SellingPlanCategory>

### A plan-only product leaves every channel but the online store

`Product.requiresSellingPlan`: "Products that are sold on subscription
(`requiresSellingPlan: true`) can be updated only for online stores. If you
update a product to be subscription-only (`requiresSellingPlan: true`), then
the product is unpublished from all channels, except the online store."
Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Product>
(same sentence on `ProductUpdateInput.requiresSellingPlan`).

PreStockIt sets `requiresSellingPlan: true` (`protect` in `shop.js`) so that
the product cannot be bought without the preorder terms. Consequence: when an
offer goes live the product disappears from POS, Shop and every app channel.
The opposite failure also exists: a product that is _not_ plan-only stays on
a channel that ignores the plan and is sold there without terms. Both are
detected (`channel_loss` before go-live, `sold_without_terms` while live).

Not documented: whether "all channels" includes B2B company location
catalogs. See verification step 4.

### The limitation list for pre-orders

"About pre-order and Try Before You Buy", section Limitations:

- "Pre-orders and TBYB can't be used through Shopify POS. Subscriptions are
  supported on Shopify POS."
- "Subscriptions are supported on draft orders. Pre-orders and TBYB can't be
  used on draft orders."
- "Subscriptions, pre-orders and TBYB can't be used with B2B."
- "Customers can't use local payment methods for subscriptions, pre-orders
  and TBYB."
- "Pre-order and TBYB options don't support cart permalinks."
- "The Order Edits API only supports removing a product with a pre-orders or
  TBYB."

Source: <https://shopify.dev/docs/apps/build/purchase-options/deferred#limitations>

The page `https://shopify.dev/docs/apps/build/purchase-options/preorders`
does not exist (404); the pre-order guide is the `deferred` page above.

### POS

- "Subscriptions can be sold through online channels and Shopify POS."
  Source: <https://shopify.dev/docs/apps/build/purchase-options>
- Subscriptions on POS need "POS UI extensions API version `2025-10` or
  later and Shopify Payments enabled", and among the POS limitations:
  "Subscription-only products are not supported on POS."
  Source: <https://shopify.dev/docs/apps/build/purchase-options/subscriptions#pos-limitations>
- The POS tutorial: "Shopify POS currently only supports subscription
  selling plans, so you must filter your selling plans by
  `category === 'SUBSCRIPTION'`" and "Shopify POS currently doesn't support
  subscription-only products."
  Source: <https://shopify.dev/docs/apps/build/pos/tutorials/build-subscription-extension>
- `PRE_ORDER` and `TRY_BEFORE_YOU_BUY` on POS: excluded by the two
  statements above ("can't be used through Shopify POS", "only supports
  subscription selling plans").

**Conclusion.** A POS extension cannot attach a `PRE_ORDER` plan to a POS
cart line, and the plan-only product is not on POS at all. Charging a
"preorder" at the till as an ordinary sale would produce an order without
the selling plan: no ship date on the order, no delay notices, no buyer
self-cancellation and no preorder reporting. We do not do that: no source
file of the extension touches the Cart API (tested).

### B2B

- "B2B doesn't support purchase options, such as subscriptions, pre-orders,
  and try before you buy."
  Source: <https://shopify.dev/docs/apps/build/b2b#limitations>
- "B2B draft orders don't support selling plans."
  Source: <https://shopify.dev/docs/apps/build/purchase-options/subscriptions#draft-order-limitations>
- What a B2B buyer sees when a product with a selling plan reaches the B2B
  checkout (an error, a hidden product, a one-time purchase): not
  documented. An earlier version of this page quoted a community thread for
  the error text; it is not documentation and was not re-read.

### Draft orders

- "Draft orders support only recurring subscription selling plans.
  Fixed-billing selling plans, such as pre-order and try before you buy
  (TBYB) plans, aren't supported."
- Subscriptions on draft orders need "GraphQL Admin API version `2027-01` or
  later" and `write_draft_orders`; the plan is set with `sellingPlanId` on
  `DraftOrderLineItemInput`.
  Source for both: <https://shopify.dev/docs/apps/build/purchase-options/subscriptions#subscriptions-on-draft-orders>
- In **2026-10**, the version this app talks to, `DraftOrderLineItemInput`
  has no selling plan field. Its fields are `appliedDiscount`, `components`,
  `customAttributes`, `generatePriceOverride`,
  `originalUnitPriceWithCurrency`, `priceOverride`, `quantity`,
  `requiresShipping`, `sku`, `taxable`, `title`, `uuid`, `variantId`,
  `weight` (deprecated: `bundleComponents`, `grams`, `originalUnitPrice`).
  Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/DraftOrderLineItemInput>
- Whether Shopify accepts a draft order line for a variant whose product has
  `requiresSellingPlan: true`: not documented. See verification step 3.

**Conclusion.** "The offer applies to B2B catalogs" cannot mean a selling
plan in the B2B checkout, and "the draft order carries the selling plan" is
not possible: not for a pre-order plan on any draft order, and not for any
plan on a B2B draft order. What is possible is a draft order for the company
location whose line states the ship date as attributes.

### Shop

Not documented. None of the shopify.dev pages listed on this page says
whether the Shop channel or the Shop app displays or sells a product with a
pre-order selling plan, or a plan-only product. The only rule that applies
is the general one above: a plan-only product is "unpublished from all
channels, except the online store". An earlier version of this page cited a
Help Center page about subscriptions in Shop; it could not be re-read and
is no longer relied on. See verification step 6.

### Publications and catalogs (how the check reads channels)

- `Product.resourcePublicationsV2`: "By default, only publications to `APP`
  catalog types are returned. For `Product` and `ProductVariant`, use the
  `catalogType` argument to retrieve publications for other catalog types,
  such as `COMPANY_LOCATION` (B2B) or `MARKET`." Argument `onlyPublished`
  defaults to `true`; "If false, then also returns the resources that are
  scheduled or staged to be published." `CatalogType` is `APP`,
  `COMPANY_LOCATION`, `MARKET`, `NONE`.
  Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Product>
- `ResourcePublicationV2` has `isPublished`, `publication`, `publishable`,
  `publishDate`. `Publication.catalog` is a `Catalog`; `Publication.name`
  and `Publication.app` are **deprecated**.
  Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Publication>
- `Catalog` (interface): `id`, `title`, `status`, `publication`,
  `priceList`, `operations`, `createdAt`. `AppCatalog.apps` is an
  `AppConnection`; `App.handle` (nullable) and `App.title` exist. Shopify
  publishes no list of the handles of its own channels.
  Sources: <https://shopify.dev/docs/api/admin-graphql/2026-10/interfaces/Catalog>,
  <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/AppCatalog>,
  <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/App>
- `CompanyLocationCatalog`: "Company location catalogs can include an
  optional publication to control product visibility and a price list to
  customize pricing. When a publication isn't associated with the catalog,
  product availability is determined by the sales channel."
  Source: <https://shopify.dev/docs/api/admin-graphql/2026-10/objects/CompanyLocationCatalog>
- Scopes. `read_publications`: "Publication fields on `Product`,
  `Collection`, and `ProductVariant`". Catalogs: `read_products`, and "The
  user must have permission to view markets or customers or companies."
  `Company` and `CompanyLocation`: "`read_customers` access scope or
  `read_companies` access scope. Also: The shop must have access to B2B."
  `draftOrderCreate`: "`write_draft_orders` access scope or
  `write_quick_sale` access scope. Also: The user must have access to manage
  draft orders." `draftOrders`: `read_draft_orders`.
  Source: <https://shopify.dev/docs/api/usage/access-scopes> and the object
  pages above.

**What this corrected.** The check used to call `resourcePublicationsV2`
without `catalogType` and expected B2B catalogs in the answer. By the
documentation it could never have seen one. It now asks a second time with
`catalogType:COMPANY_LOCATION`, also reads the shop's company location
catalogs that have no publication, and no longer requests the deprecated
`Publication.name`.

### POS UI extensions

- Current version **2026-10**; `shopify.extension.toml` has a root
  `api_version`, `[[extensions]]` with `type`, `name` (translatable with
  `t:`), `handle`, `description`, optional `uid`, and
  `[[extensions.targeting]]` with `target` and `module`. "If the `uid` line
  is missing, then Shopify CLI generates a value from `handle` and writes it
  to `shopify.extension.toml` the next time `shopify app dev` or
  `shopify app deploy` loads your app".
  Source: <https://shopify.dev/docs/api/pos-ui-extensions#configuration>
- Targets used: `pos.home.tile.render`, `pos.home.modal.render`,
  `pos.product-details.action.menu-item.render`,
  `pos.product-details.action.render`.
  Sources: <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/targets/home-screen>,
  <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/targets/product-details>
- **QR code: no component, so an image.** The supported-component lists of
  the home modal and the product-details action modal (34 components each)
  contain no QR code component, and no QR code page exists under
  `web-components/` in 2026-10. The installed type definitions declare one
  for the receipt targets only. `Image` (`s-image`, "remote URL or local
  file resource") is in the standard component list of the installed types
  (`@shopify/ui-extensions` 2026.10.3, `StandardComponents`), so the QR
  code of the hand-off link is a PNG the app server draws
  (`features/channels/qr.js`) and the extension shows with `s-image`. That
  POS loads a remote image in these modals has not been seen on a device:
  verification step 14.
- Session API: `currentSession` has `shopId`, `userId`, `shopDomain`,
  `locationId`, `currency`, `posVersion`; `staffMember` is a signal with the
  staff member "currently pinned into POS" (`{ id }`), `undefined` when
  nobody is pinned in (installed types, `types/session.d.ts`,
  `api/session-api`). The extension sends `locationId` and the pinned staff
  member's `id` with a hand-off, for attribution only.
- Session token: `shopify.session.getSessionToken()` "Returns `undefined`
  when the authenticated user lacks proper app permissions. The token is a
  Shopify OpenID Connect ID Token that should be used in `Authorization`
  headers for backend API calls. This is based on the authenticated user,
  not the pinned staff member."
  Source: <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/target-apis/standard-apis/session-api>
- The POS pages do not list the token's claims. The server-communication
  page links to the general ID token page for authentication, which gives
  the checks: HS256 with the client secret; "`exp` … Must be in the future",
  "`nbf` … Must be in the past", "`aud` … Must match your app's client ID",
  "`iss` … Must be exactly the store's `https://` origin followed by
  `/admin`", "`dest` … Must be the store's `https://` origin"; `sub`, `sid`,
  `jti`, `iat` are carried and "You don't validate these". "Never verify a
  request with a missing or empty client secret."
  Source: <https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens>
  That a POS token carries exactly these claims is implied by the link, not
  stated: verification step 1.
- CORS: "Requests originating from an extension come from the
  `https://cdn.shopify.com` and `https://extensions.shopifycdn.com`
  origins." "A CORS preflight `OPTIONS` request carries no session token and
  isn't a verified request. Respond with a `204` status … Don't … extract a
  shop or user, or run handler logic." "Shopify POS will refuse to fetch any
  non-HTTPS requests."
  Source: <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/server-communication>
- Product search: `searchProducts(ProductSearchParams)` returns a
  `PaginatedResult` (`items`, `hasNextPage`, `lastCursor`), "up to 50
  products per page"; the next page is requested with `afterCursor`.
  Source: <https://shopify.dev/docs/api/pos-ui-extensions/2026-10/target-apis/standard-apis/product-search-api>

## What is built

### 1. Channel detection and warnings

`channelsCheck` reads, with the signed-in staff member's token:

1. `ChannelsInspect`: bundle fields of the variant and product
   (`read_products`);
2. `ChannelsPublications`: `resourcePublicationsV2(first:50,
onlyPublished:false)`, the sales channels (`read_publications`);
3. `ChannelsB2b`: `resourcePublicationsV2(first:100, onlyPublished:false,
catalogType:COMPANY_LOCATION)` and `catalogs(first:50,
type:COMPANY_LOCATION)`. An **active** company location catalog without a
   publication counts as a B2B catalog that sells the product.

`assess.js` turns the answers into warnings. The worker runs the same check
with the offline token, a few variants per pass and every six hours per
variant, for live offers and for saved drafts that are not live yet.

| Code                                              | Severity | When                                                                                                           |
| ------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| `channel_loss`                                    | warning  | Not live yet, and the product is on POS, Shop, another app channel, or a channel the app cannot identify       |
| `sold_without_terms`                              | critical | Live, the product is no longer plan-only, and it is on any of those or in a B2B catalog (whatever was decided) |
| `pos_handoff`                                     | info     | The product is on POS                                                                                          |
| `b2b_undecided`                                   | warning  | The product is sold through a B2B catalog and no wholesale decision is recorded                                |
| `b2b_excluded`, `b2b_draft`                       | info     | Same, with the decision recorded                                                                               |
| `publications_unknown`                            | warning  | The sales channels could not be read (no `read_publications`)                                                  |
| `b2b_unknown`                                     | warning  | The B2B catalogs could not be read (the staff member may not view companies, or Shopify refused the query)     |
| `publications_truncated`                          | warning  | More channels or catalogs than one page. Some were not checked                                                 |
| `bundle_parent`, `bundle_component`, `bundle_app` | warning  | See `compatibility.md`                                                                                         |

Rules that keep the check honest:

- **Unknown is never good news.** The three "could not read" codes need the
  merchant's acknowledgement like any other warning.
- **An unidentified channel is a channel.** A publication without a catalog,
  an app without a title, a catalog type this code does not know: each is
  reported as a channel that loses the product. Only a publication whose app
  has the handle `online_store` or the title "Online Store" is silent. The
  handle values (`online_store`, `pos`, `shop`) are unverified
  (verification step 5); a wrong guess produces an extra warning, never a
  missing one.
- **"Nothing found" is not "safe".** The text shown for a clean check says
  that bundle apps working through discounts or cart functions cannot be
  detected.

The merchant acknowledges exactly the warnings shown (`channelsAcknowledge`
binds to a digest of them).

#### The go-live gate: `clearance()`

`features/channels/index.js` exports

```js
clearanceState(d, shop, variant, now?, maxAge?) // -> { ok, reason }
clearance(d, shop, variant, now?, maxAge?)      // -> boolean
```

`ok` is true only when a check of that variant exists, found the variant in
Shopify, was made before go-live, is at most 24 hours old, and either found
nothing that needs attention or was acknowledged. Reasons: `unchecked`,
`missing`, `live`, `stale`, `attention`. It reads the database only.

**It is not wired into publishing.** The publish action lives in
`server.js`, which a feature may not edit. Today the warning is shown on the
dashboard only. The exact edit for the integrator is in
`verification/channels.md`, "Shared edit".

### 2. B2B and wholesale

Per product the merchant records one of:

- **Excluded.** Wholesale buyers cannot preorder. The theme block
  "Wholesale preorder notice" (`extensions/preorder/blocks/wholesale-notice.liquid`,
  Liquid only) tells a signed-in B2B customer so on the product page. We do
  not unpublish the product from the B2B catalog ourselves.
- **Draft orders.** For a live offer, `channelsDraftCreate` creates one draft
  order for a company location: `purchasingEntity.purchasingCompany`
  (`companyId`, `companyContactId` = the company's `mainContact`,
  `companyLocationId`, all three required by `PurchasingCompanyInput`), tags
  `prestockit-preorder` and a unique `psk-…` tag, a note, and the line
  attributes `Preorder: Ships on or after <date>` and `_prestockit_offer`
  (the offer's ID, for the merchant's own tools). The merchant reviews,
  prices and sends the invoice from Shopify.

**No selling plan is attached to that draft order, and none can be.** The
panel says so next to the form in all three languages. What the plan would
have given the buyer is done by the app instead (`wholesale.js`):

- **Tracked.** Each draft is one row of `channels_wholesale`, written with
  the draft order intent and before the mutation: variant, quantity, the
  ship date promised, the state (`pending`, `draft`, `ordered`,
  `fulfilled`, `cancelled`, `deleted`), the company and location names
  sealed with the vault, and a keyed digest of the contact's customer ID.
  The worker reads each open draft (every ten minutes in its first week,
  then hourly) and each order (every six hours, and after
  `orders/cancelled`, `orders/edited` and `orders/create`), so a draft the
  buyer completed becomes `ordered` with its order and line IDs, a changed
  quantity is recounted, and a deleted draft or cancelled order ends it.
- **Eligible buyers only.** One read (`ChannelsLocation`) returns the
  contacts with a role at the company location
  (`CompanyLocation.roleAssignments`), the location's catalogs
  (`CompanyLocation.catalogs`: "The list of catalogs associated with the
  company location") and the product's publications to company location
  catalogs. The draft is created for the main contact when it has a role
  there, otherwise for a contact that has, and only when an **active**
  catalog of that location sells the product: a catalog without a
  publication sells what the channel sells, any other only what is
  published to it. No such catalog: refused (`catalog`). More catalogs than
  one page, or an unreadable answer: refused (`eligibility`).
- **Quantity cap.** With `FEATURE_QUANTITY_CAPS=1` the units of every
  wholesale preorder that exists or may exist count against the variant's
  cap (`wholesaleUnits`, used by `sold()` in `features/quantity-caps`), and
  a draft that would pass the cap is refused before anything is sent.
- **Reports.** The channels panel lists wholesale preorders with a
  "Wholesale" marker (company, quantity, ship date, state), and puts the
  same totals, marked, beside the dashboard's order figures. Company names
  are shown only to staff with order access, and the access is audited.
  They are **not** in the detailed order report or its CSV export
  (`reports.js` reads orders by selling plan).
- **Delay notices.** When the ship date of the live offer differs from the
  date a wholesale buyer was told, the worker records the new date and one
  notice (old date, new date) and sends it to the draft's or the order's
  email address, in the draft's or the buyer's language. The draft order in
  Shopify keeps the old date on its line: the app does not rewrite a draft.
- **Confirmation and cancellation.** Once the draft became an order the
  buyer gets the same preorder confirmation as every other buyer, with the
  "Manage or cancel your preorder" link. `features/cancellation` treats the
  recorded lines of that order as preorder lines (`wholesaleLines`), so the
  link, and the customer account block, cancel through the existing engine:
  the whole order, or only the wholesale line of a mixed order. Before the
  buyer completed the draft, the merchant cancels from the panel, which
  deletes the draft order (`draftOrderDelete`: intent first, one mutation,
  confirmed by reading; "Draft order cannot be deleted while a checkout is
  in progress" is reported and changes nothing).

Shopify still does not hold the fulfillment of such an order until the ship
date, because no plan says so.

Safety (README rule 3, the `pending_plans` pattern), each point tested:

- the intent row with its unique tag is written before the mutation is sent;
- the mutation is sent once (`graphql()` in `shop.js` retries queries only);
- the result is confirmed by reading the draft back;
- a lost answer is resolved by searching for the tag (`draftOrders(query:
"tag:…")`, on the next click and in the worker) and never by sending
  again. Fifteen minutes without a match settle the request as "never
  created";
- `userErrors` settle it as "rejected"; a scope or permission refusal
  removes the intent, because Shopify ran nothing;
- while a request for a variant is unanswered, no other request for that
  variant is sent, whatever key it carries;
- the draft intent row (`channels_drafts`) stores no company, contact or
  buyer value; the sealed company label is on the wholesale preorder row.

Roles: `channelsCheck` is open to any staff member with app access (it only
reads). Every other action needs product and purchase-option write access,
and the draft order is created with the staff member's own token, so
Shopify also applies their draft order permission.

### 3. POS extension (`extensions/prestockit-pos`)

Backend `/f/channels/pos/*`. Every request must carry the POS session token
and is checked as Shopify lists (above): strict compact JWS, HS256 with the
app secret, `aud` = API key, `exp`, `nbf`, exact `iss` and `dest`; then the
shop must be permitted, installed (a `stores` row) and have accepted the
merchant agreement. The shop comes from `dest` only; a body field cannot
name it. Requests are limited to 60 a minute per shop.

- **Live preorder → hand-off.** Staff choose the quantity (1 to 99) and
  hand the customer a link, either by email (staff confirm the customer
  asked for it; one plain-text email) or on screen as a QR code and as text
  (`/pos/link`: no address, nothing about the customer stored). The link is
  `APP_URL/f/channels/h/<code>` with a random 16-character code. It opens a
  page with the product, the quantity and the ship date, in the customer's
  language, whose button posts `id`, `quantity`, `selling_plan` and the line
  property `_prestockit_pos=<code>` to the shop's own `/cart/add` (the
  theme product form's contract), so the customer lands in the shop's cart
  with the preorder already chosen. A link works for 30 days and only while
  the offer is live; afterwards the page points to the product.
- **Attribution.** The hand-off records the POS location and the pinned
  staff member the device reported, and the signed-in account from the
  token. When `orders/create` delivers an order whose line carries the
  code, the order (as a keyed digest), its units, the location and the
  staff member are recorded in `channels_pos_orders`. The channels panel
  shows links handed over, links opened, orders and units per location and
  staff member for the last 30 days. Nothing is authorized from the
  reported location or staff member.
- **Sold out → restock alert (row 84).** The address is registered through
  the built-in alert store (`alerts.js`), so sending, the removal link,
  retention, erasure and the data export already cover it.

Limits on the emailed link, each tested: staff consent is required in the
request; one email per idempotency key; one per address and variant per
day; five per address per day per shop; 200 per shop per day; outside
production only the QA inbox; the mail key is the request's UUID (no buyer
data); the address is sealed while a retry is possible and deleted once the
provider accepts it; a retry carries the identical sealed message.

The home tile's search shows ten products per page with a "More results"
button (`afterCursor` / `lastCursor`), and up to 20 variants per product.

### 4. Bundles

See `compatibility.md`.

## Not verified

Everything in [`verification/channels.md`](verification/channels.md). In
short: the POS token's claims on a device, the extension bundled and run in
POS, the B2B catalog read on a store with B2B, a draft order line for a
plan-only product, whether a plan-only product stays in B2B catalogs, the
handles of Shopify's own channels, the Shop channel, the whole wholesale
preorder life cycle (steps 10 to 13) and the POS hand-off link, QR image
and order attribution on a device (step 14).
