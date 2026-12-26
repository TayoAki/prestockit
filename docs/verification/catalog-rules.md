# Catalog-scale drafts (`features/catalog-rules`): verification

Flag: `FEATURE_CATALOG_RULES` (needs `CAMPAIGN_TOOLS=1`). Parity rows 30 to 33.

[The December 26 staging checks](blue-activation.md) read the live catalog and wrote drafts only in memory. Both targeting paths also passed the isolated single-product live selection and recheck cases. After cleanup, the deployed scan query read 13 products. An ID range starting after product three returned all ten remaining records in order, including two inactive products. A cursor after product five returned the last eight in order. All variant counts were available. The largest product had two variants. Large-store performance and restart recovery still require separate checks.

The feature sends **queries only**. A draft is a row in the local
`draft_history` table. No selling plan, metafield or product is written, so
rule 3 of `features/README.md` (record intent before a Shopify write) has
nothing to apply to. The test fake refuses anything that is not a query.

## 1. Tester steps (most important first)

For a transient gap in product search, run `node --test catalog-sibling-repair.test.mjs`. The separate synchronization query inspected both live QA Duo variants in one read. The deliberately incomplete search response is tested with fixtures. Recheck on another new publication before claiming that all indexing races have been exercised.

Use a development store with at least 30 products of one vendor, the app
installed, the product sync finished, and `FEATURE_CATALOG_RULES=1`,
`CAMPAIGN_TOOLS=1`. "GraphiQL" below is the Shopify GraphiQL app or any
client that calls `POST /admin/api/2026-10/graphql.json` with the app's
token. Record the answer of every step.

### Step 1. Requested cost of each query (never measured)

The cost figures in section 3 are an estimate from the documented rules. The
documentation gives no formula for a connection, so the real figure must be
read once.

1. In GraphiQL run this and note `extensions.cost.requestedQueryCost`:

   ```graphql
   query CatalogRulesScan($first: Int!, $after: String, $query: String) {
     shop {
       currencyCode
     }
     products(first: $first, sortKey: ID, after: $after, query: $query) {
       pageInfo {
         hasNextPage
         endCursor
       }
       nodes {
         id
         title
         status
         handle
         templateSuffix
         publishedAt
         onlineStoreUrl
         variantsCount {
           count
         }
         requiresSellingPlan
         tags
         vendor
         productType
       }
     }
   }
   ```

   Variables: `{ "first": 250 }`.

2. Run the collection form with a real collection ID and `"first": 250`:

   ```graphql
   query CatalogRulesCollection($id: ID!, $first: Int!, $after: String) {
     shop {
       currencyCode
     }
     collection(id: $id) {
       id
       title
       products(first: $first, sortKey: ID, after: $after) {
         pageInfo {
           hasNextPage
           endCursor
         }
         nodes {
           id
           title
           status
           handle
           templateSuffix
           publishedAt
           onlineStoreUrl
           variantsCount {
             count
           }
           requiresSellingPlan
         }
       }
     }
   }
   ```

3. Run the variant read with 100 variant IDs of the store (fewer is fine:
   multiply the requested cost by 100 / the number of IDs sent):

   ```graphql
   query TargetVariants($ids: [ID!]!) {
     nodes(ids: $ids) {
       ... on ProductVariant {
         id
         sku
         price
         displayName
         selectedOptions {
           name
           value
         }
         inventoryPolicy
         sellableOnlineQuantity
         inventoryItem {
           tracked
         }
         product {
           id
         }
         sellingPlanGroups(first: 1) {
           nodes {
             id
           }
         }
       }
     }
   }
   ```

4. Run the apply-time recheck with 50 product IDs and one collection ID:

   ```graphql
   query CatalogRulesMembers($ids: [ID!]!, $collection: ID!) {
     shop {
       currencyCode
     }
     nodes(ids: $ids) {
       ... on Product {
         id
         title
         status
         handle
         templateSuffix
         publishedAt
         onlineStoreUrl
         variantsCount {
           count
         }
         requiresSellingPlan
         inCollection(id: $collection)
       }
     }
   }
   ```

Expected: every `requestedQueryCost` is at most the estimate (scan 504,
collection 505, 100 variants 700, recheck 101) and in any case under 1,000.
No `errors`. `inCollection` is `true` or `false` for every product.

If a cost is above 1,000 or the query is refused with a cost error: lower
the matching number in `limits` in `features/catalog-rules/engine.js`
(`page` for the two scans, `variantsPerRead` for the variant read,
`productsPerStep` for the recheck), update the pinned figures in the test
"every query stays under the single-query cost limit", and report the
measured figure. If a cost is far below the estimate, report it too: the
page sizes can stay.

### Step 2. A vendor job from start to drafts

1. Dashboard, "Catalog-scale drafts". Source "Vendor", the exact vendor
   name, a draft name, a dispatch date in the future. Start.
2. Wait for "Ready for review". Expected: "Matched products" equals the
   number of products of that vendor in Shopify admin. Every product that is
   in stock, unpublished, or already has a purchase option is listed under
   "Excluded" with a reason. Nothing appears in the draft list of the app yet.
3. Exclude one product with its button. Tick the acknowledgement, save.
4. Expected: "Finished", "Drafts saved" equals "Variants to draft" of the
   review. The drafts appear in the app's draft list with the name and date.
   The excluded product has none. In Shopify admin no product gained a
   purchase option and no storefront shows a preorder.

If the matched count differs: note which products are missing or extra and
their status (active, draft, archived), then see step 7.

### Step 3. A collection job, and membership at apply time

1. Start a job with source "Collection" and the collection's ID. Wait for
   the review. Expected: matched products equal the collection's product
   count, for a manual collection and for a smart (automated) one.
2. Before confirming, remove one included product from the collection in
   Shopify admin. Confirm.
3. Expected: that product's variants are counted under "Skipped because
   they changed after the review" and have no draft.

If the scan fails ("Stopped", "Shopify could not be read"): run the
collection query of step 1 with `"first": 5` and page through it with
`after`. Check that product IDs ascend across pages. If Shopify refuses
`sortKey: ID` on `Collection.products`, report the error text.

### Step 4. A stale review cannot be confirmed

1. Start a vendor job, wait for the review, open the dashboard in a second
   browser tab (same staff account) so both show the review.
2. In tab A exclude a product. In tab B (not reloaded) tick the
   acknowledgement and press save.
3. Expected in tab B: "The review changed. Check it again before
   confirming." and no draft is written.
4. Sign in as a second staff member with edit access. Expected: the job is
   shown with "Another staff member started this job", without a save
   button. "Cancel job" works. After the cancellation the first staff
   member's save answers "The review changed".

### Step 5. Interruption

1. Start a whole-catalog job on a store with a few thousand variants.
   Close the browser tab while it reads. Wait two minutes, open the
   dashboard. Expected: progress went on (the worker continues the job
   every 30 seconds) or the review is ready.
2. Start another one, and restart the app process (redeploy or restart the
   container) while it says "Checking variants". Expected: after the
   restart the job continues from the count it had, reaches the review, and
   after the confirmation every included variant has exactly one draft
   revision.

### Step 6. Duration on a real plan (never measured)

Time a whole-catalog job on the largest store available and note the plan
(Standard, Advanced, Plus), the number of products and of sold-out
variants, minutes to the review and minutes from the confirmation to the
end. Section 4 has the estimate to compare with. Watch the server log for
`ShopifyThrottled`: an occasional one is expected and harmless, a job that
never advances is not.

### Step 7. The ID range filter used behind 25,000 products

A store with more than 24,750 products is needed to see this in a job. On
any store, check the filter itself in GraphiQL with the scan query of step 1:

1. Variables `{ "first": 5 }`. Note the numeric ID `N` of the third product.
2. Variables `{ "first": 250, "query": "id:>N" }` (the number in place of N).
3. Expected: the first product returned is the fourth of the first run, IDs
   ascend, and draft and archived products with a larger ID are still
   returned.

If draft or archived products are missing in the filtered run only: the job
is still safe (they could never be drafted) but "Matched products" will be
lower behind the 25,000th product. Report it. If the filter is ignored (IDs
at or below N come back) the job stops with "Shopify could not be read":
report it, the restart must then use another mechanism.

If a store with more than 25,000 products is available: run a whole-catalog
job. Expected: it passes 25,000 products read without stopping.

### Step 8. A product with hundreds of variants

Create a product with at least 300 variants (three options, for example
10 x 10 x 3), all tracked, at zero stock, "continue selling" off. Sync
products. Run a vendor job for it. Expected: review and save finish, every
variant has one draft. Note the time. Up to 2,048 variants per product are
possible in Shopify. The local check of such a product takes about half a
minute of processor time in total (section 5), spread over short steps.

### Step 9. `variantsCount`

In the step 1 scan answer, check that `variantsCount` is never `null` and
that `count` equals the real number of variants for the largest product.
The documentation types the field as nullable, with a precision. A `null`
makes the shared parser (`targetProduct` in `targeting.js`) refuse the whole
page, and the job would stop with "Shopify could not be read". Report any
`null`.

### Step 10. CSV in and out

1. Upload a CSV saved by Excel as "CSV UTF-8" (it starts with a byte order
   mark and uses Windows line ends) with the header `variant,sku,dispatch`,
   30 valid rows, one row with a wrong SKU and one repeated variant.
   Expected: review with 30 rows to draft, 1 excluded, "Duplicate CSV rows
   ignored: 1".
2. In a review with exclusions press "Download the exclusion list (CSV)".
   Open the file in Excel and in Google Sheets. Expected: accents are
   readable, one line per excluded product or variant, and a title or SKU
   that begins with `=`, `+`, `-` or `@` is shown as text with a leading
   apostrophe, not calculated.
3. If the download does not start inside the Shopify admin iframe: report
   the browser. The panel uses the same blob download as the existing
   campaign CSV export.

### Step 11. Language

Open the app from Shopify admin with the staff account's language set to
French, then Spanish. Expected: the "Catalog-scale drafts" panel is in that
language. The panel reads the `locale` parameter of the page URL and falls
back to the browser language. Whether the admin shell keeps that parameter
on every navigation was not checked: if the panel shows English for a
French account, note the page URL (without tokens).

### Step 12. Plan gate

With `FEATURE_PLANS=1` on a Free plan store: the form shows the plan note
for "Collection" and "Entire catalog". Starting one is refused and vendor,
type, tag and CSV jobs start. On Lite or higher all start.

### Step 13. Full suite on a quiet machine

`npm test` once with nothing else running. Expected: the only failure is
"delivery rehearsal only accepts the fixed shop...". The handoff reported
three more failures under load. The timing-dependent parts of this
feature's tests were made independent of the machine (section 6). If one
of this feature's tests still fails, report its name.

## 2. Documentation read (2026-12-26)

All `admin-graphql` pages were read at version `2026-10`, the version in
`shop.js`.

| Page                                                                               | What it settles                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits                 | Cost by field type, single query limit of 1,000 points on the requested cost, bucket and restore rate per plan, input arrays of at most 250, a page within the limit can still fail during execution |
| https://shopify.dev/docs/api/usage/limits                                          | Input arrays 250, paging depth 25,000 objects                                                                                                                                                        |
| https://shopify.dev/docs/api/usage/pagination-graphql                              | A cursor is a position in the sort order. Read a complete list with `sortKey: ID`. Paging depth of 25,000. Up to 250 per page                                                                        |
| https://shopify.dev/docs/api/admin-graphql/2026-10/queries/products                | Arguments `first`, `after`, `query`, `sortKey` (default `ID`). `id` is a range filter (`id:>=1234`)                                                                                                  |
| https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Collection              | `products(first, after, sortKey)`, default sort `COLLECTION_DEFAULT`, no `query` argument                                                                                                            |
| https://shopify.dev/docs/api/admin-graphql/2026-10/enums/ProductCollectionSortKeys | `ID` is a valid sort key of `Collection.products`                                                                                                                                                    |
| https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Product                 | `inCollection(id: ID!): Boolean!`. `variantsCount: Count` (nullable). The other selected fields and their nullability                                                                                |
| https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Count                   | `count: Int!`, `precision`                                                                                                                                                                           |
| https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant          | The fields of the variant read: `sku` nullable, the rest non-null, `sellingPlanGroups` a connection                                                                                                  |
| https://shopify.dev/docs/api/admin-graphql/2026-10/queries/nodes                   | `nodes(ids:)` answers in the order of the IDs, `null` for a missing one                                                                                                                              |
| https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries     | Bulk query rules (section 4)                                                                                                                                                                         |
| https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/bulkOperationRunQuery | The mutation that starts a bulk query                                                                                                                                                                |

### What was wrong and is corrected

1. **`Collection.products` was paged in the collection's display order.**
   The default sort key is `COLLECTION_DEFAULT` (best selling, manual
   order and so on). The pagination guide says a node whose sort value
   changes while you page is received twice or not at all, and to read a
   complete list with `sortKey: ID`. A best-selling order changes with
   every sale. The query now names `sortKey: ID`. (`products` already did.)
2. **Paging depth.** The guide limits pagination of a list to 25,000
   objects. The engine allowed 100,000 products per job on one cursor
   chain. A scan (`products`) now starts a new list behind the last
   product it read, with the documented filter `id:>N`, before the next
   page would pass 25,000 objects. `Collection.products` has no filter
   argument, so a collection of more than 25,000 products is refused with
   its own message instead of being read in part. The documentation does
   not say what happens at the limit (error or short list), so the engine
   never gets there.
3. **Page size after a failure.** The rate-limit page says a page within
   the cost limit can still fail with a server error when its objects have
   many related records (it names totals, which `variantsCount` is), and
   says to request fewer objects per page. After a failed read the next
   attempt asks for half (250, 125, 62, 31, 25 products. 100, 50, 25
   variants) and returns to the full size after a success.
4. **Scan order is checked.** Each scan page must ascend by ID behind
   everything read before. Otherwise the page counts as a failed read and
   nothing of it is stored.

### Confirmed as written

- `Product.inCollection(id:)` exists with a required `ID!` and returns
  `Boolean!`. The engine already refuses a non-boolean.
- `nodes(ids:)` with 100 and 50 IDs is within the input array limit of 250.
- `variantsCount { count }`, `sortKey: ID` on `products`.

### Where the documentation is silent

- The cost of a connection is "sized by `first` and `last`" without a
  formula, and nothing states the cost of `nodes(ids:)` or of a list of
  objects. See section 3 and step 1.
- Behaviour at the 25,000 paging depth.
- Whether `products` returns draft and archived products without a
  `query`. The filter list marks `status: active` as "Default". The
  engine reports a draft or archived product as excluded when it is
  returned and never matches it when it is not, so both readings are safe.
  Step 2 and step 7 show which one holds.
- Whether a search-backed filter (`id:>N`) can lag behind the catalog. A
  product missing from an answer is simply not in the job.

## 3. Requested cost of each query

Rules from the rate-limit page: scalar and enum 0, object 1, connection
sized by `first`, at most 1,000 points requested by one query. The test
"every query stays under the single-query cost limit at its largest page
size" computes the cost from the query text and the largest page size the
engine sends, taking the expensive reading wherever the page gives no
formula: a connection costs 2 + first x (1 + the node's fields) + 1 for
`pageInfo`, `nodes(ids:)` costs one object and its fields per ID, a list of
objects costs one object.

| Query (engine constant)           | Largest request | Estimate | Derivation                                                                                             |
| --------------------------------- | --------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `scanProducts`                    | `first: 250`    | 504      | shop 1 + 2 + 250 x (product 1 + variantsCount 1) + pageInfo 1                                          |
| `scanCollection`                  | `first: 250`    | 505      | the same + collection 1                                                                                |
| `readVariants` (`TargetVariants`) | 100 IDs         | 700      | 100 x (variant 1 + selectedOptions 1 + inventoryItem 1 + product 1 + sellingPlanGroups(first:1) 2 + 1) |
| `recheckProducts`                 | 50 IDs          | 101      | shop 1 + 50 x (product 1 + variantsCount 1)                                                            |
| `recheckMembers`                  | 50 IDs          | 101      | the same, `inCollection` is a scalar                                                                   |

All are under 1,000, so no page size was lowered. An ordinary step (one
recheck and one variant read, 801 points) fits the smallest bucket (2,000
points, Standard plan) at once.

## 4. Throughput, and when bulk operations would be better

From the documented restore rates (Standard 100 points a second, Advanced
200, Plus 1,000) and the estimates above, assuming the actual cost is close
to the requested one and the app sends nothing else to the store:

- Reading the source: about 5 seconds of restore per 250 products on
  Standard, so about 3,000 products a minute.
- Reading variants: about 7 seconds per 100 variants on Standard, about
  850 variants a minute, once for the review and once before saving.
- A whole-catalog job with 50,000 sold-out variants on Standard: about an
  hour to the review and about an hour to save. A tenth of that on Plus.
  Products that already fail a local check (in stock, unpublished, with a
  purchase option) are never read variant by variant, so a typical catalog
  is much faster than its size suggests.

These are estimates. Step 6 measures them.

**Bulk operations** (`bulkOperationRunQuery`) are not used. What the
documentation says about them, and what follows:

- They have no single-query cost limit and no rate limit, and are the
  recommended way to read large amounts of data. They are not bound by the
  25,000 paging depth.
- The app must enable "Bulk queries" in the Dev Dashboard (Settings, Access
  requests), and must enable it again when it started none for 31 days. The
  result is a JSONL file at a signed URL that the server downloads. The app
  learns of the end by polling or by the `bulk_operations/finish` webhook
  (a new topic). Five bulk queries can run per shop from API version
  2026-01.
- A bulk query takes one top-level connection, at most five connections,
  two levels of nesting, and **cannot use `node` or `nodes`**.

So a bulk query can replace the two scans and nothing else: the apply-time
recheck reads products and variants by ID, which bulk queries cannot do. It
would be the better path for the scan of a catalog of several tens of
thousands of products on a Standard plan, where the paginated scan takes
minutes and needs the restart of section 2. It would not shorten the variant
reads, which dominate the duration, unless the review itself were built from
a bulk export of `productVariants` and then rechecked by ID before saving.
That is a redesign with an owner action (Dev Dashboard, a webhook topic, a
download host) and was not done.

## 5. What the tests prove

Run: `node --test "features/catalog-rules/*.test.mjs"` (28 tests). Note:
`node --test features/catalog-rules/` with a directory does not run the
test file on Node 22.

### Resuming

- A fault is injected at every single request of a whole job, once as a
  request that is never answered and once as a throttled one (32 runs). In
  every run the job ends with the same drafts as an undisturbed run, each
  with one revision, every page of the source answered exactly once, no
  variant read more often, no counter off.
- A new process over the same database file continues a job while it reads
  the source, between two check steps, inside one step that needs several
  requests, while the review waits (the stamp the merchant saw still
  confirms), and while drafts are saved.
- Six failed reads in a row stop the job. Only the editor who started it
  can retry it, from the stored position. Throttling is never counted.
- The worker continues a job with no panel open and never confirms one.

The unit of work is a step: one page of the source, one batch of products
(about 100 variants), or one part of a large product. A step commits its
rows and its position in one transaction. An interrupted step is repeated,
and it only reads. A step that needs several requests (a product with more
than 100 variants) stores every answered request with its product (columns
`live` and `live_read` of `catalog_rules_products`) until the step commits, so it continues behind the last answer after a
failure, throttling or a restart. Stored answers older than five minutes
are read again.

### Large products

- 2,000 variants are read in 20 requests of 100. The unanswered 19th
  request does not repeat the 18 before it. A step hands the shop lock
  back between requests once its time is used up.
- Checking one variant compares it with all its siblings (`batchFact` in
  `campaigns.js`), so a product costs its variant count squared: about
  half a minute of processor time for 2,000 variants. Measured in the
  test: 20 seconds in one piece before this change, with the whole process
  blocked. The engine now checks and saves such a product in parts of
  about a quarter of a second (`limits.factWork`). The job with 600
  variants runs in every test run. The whole job with 2,000 variants
  passes too and takes 50 seconds, so it runs on request only:
  `CATALOG_RULES_LARGE=1 node --test "features/catalog-rules/*.test.mjs"`.

### Never a draft for a variant that fails a check

The test "no draft is written for a variant that fails any safety check
when the job saves" breaks each check for one product **after the review
and before the save** and asserts that product gets no draft while every
untouched product gets exactly one per variant. The checks, as the engine
has them (shared with the small-store review):

- Membership: vendor, product type or tag no longer matches. Product
  deleted. Removed from the collection (`inCollection`). Collection deleted.
- Product: not active (draft, archived). Not on the online store. Variant
  count changed. Selling-plan-only. Handle, template or title changed.
- Each variant, live from Shopify: not sold out any more. Overselling
  enabled. Inventory not tracked. Price, SKU, name or option changed.
  Already in a selling plan group (another offer). Deleted. Moved to
  another product. Shop currency changed.
- Each variant, in the synced catalog: restocked. Stock unknown. Has this
  app's offer. An offer is being created. Another app's selling plan
  group. Selling plan state unknown. Selling-plan-only. Overselling
  enabled. Unpublished. Left the catalog. SKU, price or variant count
  changed by a sync. A draft saved elsewhere.
- Excluded by the merchant in the review.
- The dispatch date has passed (at confirmation and again at each row).

A CSV job has no source to leave. Its rows are checked again at save time
with the shared batch check (`batchFact`), exactly as the 25-row CSV does.
One difference to a rule job is by design of that shared check and is
pinned by a test: when one variant of a product has an offer being created
or a draft saved elsewhere, its sibling in the same file is still drafted.

### Never a stale review

A confirmation names the job (a random UUID) and the review stamp. The
stamp moves when a review is built and with every exclusion change. The
engine refuses a confirmation when: the stamp is not the current one, the
job is not waiting for its review (still running, cancelled, failed), the
job belongs to another editor, the app was reinstalled since (new in this
pass: the job ends), the review is older than a day, the date has passed,
or nothing is included. A repeated confirmation with the current stamp is
answered and writes nothing twice. A stopped save can be retried only while
its review could still be confirmed (new). A new scan is a new job: one
unfinished job per shop, so the old one must be cancelled first and then
cannot be confirmed.

### Inputs, roles, flag, privacy

- Every action body is a `z.strictObject`. The shop and the editor come
  from the session, never from the body.
- Every action needs product and purchase-option write access. Tested
  without a session, with a forged one and with a read-only staff member.
  Only the editor who started a job can upload rows, exclude, confirm or
  retry. Any editor of the shop can follow, export or cancel.
- Flag off: no action, no panel, no worker step. Retention and the shop
  purge still run. Without `CAMPAIGN_TOOLS` the actions answer 404.
- The tables hold product titles, SKUs and IDs only. No buyer or order
  data, so there is no customer or order erase hook and nothing for
  `privacy-export.mjs`. The editor column is a keyed hash. `erase.shop` and
  `expire` cover all three tables.
- CSV upload: file under 4 MiB and 50,000 rows checked in the panel before
  any request, rows validated again on the server (numeric ID without
  sign or leading zero, SKU up to 120 characters, real date, 60 rows a
  request, 50,000 rows a job). A formula-looking SKU is plain text that is
  only compared. An ID from another shop matches nothing. A repeated
  variant counts as a duplicate and its first line wins.
- CSV export: every cell quoted, control characters removed, a leading
  `=`, `+`, `-`, `@` (also full-width, also behind spaces or invisible
  characters) prefixed with an apostrophe.

## 6. Handoff items

| Handoff item                                                                                                 | Now                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bulk operations not used, duration unknown                                                                   | Unchanged by decision. Section 4 states when they would help. Step 6 measures                                                                                                                                                                                                         |
| Nothing verified against the real API: `inCollection`, query cost, cursor stability of `collection.products` | Read in the documentation (section 2). `inCollection` confirmed. Cost estimated and asserted (section 3), real figure in step 1. Cursor stability fixed with `sortKey: ID`. Steps 1 and 3 remain                                                                                      |
| Three more tests failed under load                                                                           | The waits of the two panel tests no longer have a deadline a busy machine can miss (they wait for the condition, up to a minute) and the panel's own pauses do not run in real time. The worker test no longer assumes how much one pass does within its time budget. Step 13 remains |
| No plan-tier gating                                                                                          | Closed since the handoff in `features/plans/gates.js` (collection and whole catalog need Lite). The panel now says so where plans are enforced. Step 12                                                                                                                               |
| Membership is not read atomically                                                                            | By design, and what the pagination guide describes. A product that joins during the scan may be missed. One that leaves is skipped at save time (tested)                                                                                                                              |
| The pre-screen trusts the last product sync                                                                  | Unchanged. It can only exclude wrongly, never include                                                                                                                                                                                                                                 |
| No per-row exclude for CSV, per product for rules                                                            | Unchanged                                                                                                                                                                                                                                                                             |
| No CSV export of the exclusion list                                                                          | Added: `catalogRulesExport` and the download button. Step 10                                                                                                                                                                                                                          |
| Two English-only pointer sentences in shared files                                                           | Not editable here. Reported to the coordinator with the French and Spanish text                                                                                                                                                                                                       |
| Panel locale depends on the `locale` URL parameter                                                           | Not checked. Step 11                                                                                                                                                                                                                                                                  |
| A product with about 2,000 variants was not tested                                                           | Tested. It exposed and fixed two problems (section 5, "Large products"). Step 8                                                                                                                                                                                                       |
