# Quantity caps and stock sources: design

Parity rows 18 (cap sales quantity) and 29 (presell from existing stock).
Flag: `FEATURE_QUANTITY_CAPS`, off by default.

## The short version

- **An exact limit needs Shopify's inventory to be the counter.** Shopify
  decrements inventory atomically when an order is created. Nothing an app
  runs can do that: every app-side counter learns about an order after it
  exists. So the exact mode is **presale from stock on hand**: the variant
  holds the units, denies overselling, and the preorder plan reserves
  inventory at sale. Shopify refuses the sale that would pass zero. There is
  no race window in this mode.
- **A cap on a sold-out variant (incoming stock) is enforced in three layers**
  and has one disclosed window. It can be exceeded by no more than the units
  Shopify has already sold but not yet reported to us. The stress test
  asserts exactly that bound.
- A merchant who needs the number to be exact for a sold-out variant is told,
  in the panel, to put the units into Shopify inventory and use the stock
  mode. A hold-back margin covers the rest.

## What Shopify gives an app

| Mechanism                                                                                | What it can do                                                                                                                        | Why it is not enough alone                                                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Variant `inventoryPolicy: DENY` with a plan whose `inventoryPolicy.reserve` is `ON_SALE` | Atomic. Shopify will not sell past available stock                                                                                    | Needs real stock on the variant. A sold-out variant sells with `CONTINUE`, which has no limit at all |
| Selling plan `reserve: ON_FULFILLMENT` (what the app used until now)                     | Leaves inventory alone until fulfillment                                                                                              | No limit                                                                                             |
| Cart and checkout validation Function (`cart.validations.generate.run`)                  | Runs inside Shopify on cart and checkout, blocks the purchase, can read variant metafields, line quantity and the line's selling plan | No state and no network. It sees the metafield value we last wrote, not the orders created since     |
| `orders/create`, `orders/cancelled`, `orders/edited`, `refunds/create` webhooks          | Tell us what happened                                                                                                                 | Arrive after the order exists, usually within seconds, sometimes late, twice, or never               |
| Reading orders with the Admin API                                                        | The truth about each order                                                                                                            | Also after the fact                                                                                  |
| Deleting the selling plan group of a plan-only product                                   | Stops every sale of that variant                                                                                                      | After the fact                                                                                       |

Checked against shopify.dev in December 2026 (API version 2026-10). What the
documentation confirmed, corrected and left open is listed under "What the
documentation says" near the end. One finding changes how much weight the
Function can carry: Shopify's reference for the Cart and Checkout Validation
Function API lists **"Pre-order and Try Before You Buy: Not supported"** under
"Compatibility with Shopify surfaces". Until a tester has seen the Function
refuse a preorder checkout on a real store, treat layer 1 below as absent.
The server already does: the panel warns until the owner declares otherwise.

There is no Shopify primitive for "sell at most N units through this selling
plan". Any design is therefore either the first row, or an after-the-fact
counter with a window. We ship both and say which is which.

## Design

### Stock source, per variant

`quantityCapsSave` stores a rule per variant with a `source`:

- `backorder` (default, today's behaviour): the variant is sold out, continues
  selling, and its plan reserves at fulfillment.
- `stock`: the variant is presold from stock on hand. It must be `DENY`, must
  hold stock to be published, and its plan is created with
  `inventoryPolicy.reserve: ON_SALE`.

The "fully sold out" checks are relaxed for a variant declared `stock`, and
for nothing else:

- `shop.js`: `publish`, `updateShipDate`, `protect`, and `family` (which marks
  declared rows).
- `campaigns.js`: `checkOffer` (the eligibility part of `guardOffer`),
  `finishOffer` (the read-back after the write, which would otherwise fail a
  successful publication) and `publicPlans` (the storefront status, which
  would otherwise hide the offer).

The switch is `registerStockSources(d, resolver)` in `shop.js`. The feature
calls it from its `routes` hook, which the registry runs only when the flag is
`1`. With the flag off no resolver exists, `fromStock` is always false, and
every check evaluates exactly as before, even if rule rows from an earlier run
are still in the database. `stock-source.test.mjs` covers both.

Mixed-stock products: a product whose variants are partly in stock can now run
preorders, provided each in-stock variant is declared `stock`. Sold-out
siblings keep the `backorder` terms beside it. The product is still plan-only
(`requiresSellingPlan`), so **every** variant of it is bought as a preorder.
In-stock variants that should keep selling as ordinary ship-now items on the
same product are not supported, and that is a decision, not a gap left open:
see "Ordinary siblings are refused" below and "Not built".

### The merchant's path (dashboard)

1. **Declare.** In the Preorder limits panel the merchant picks the variant
   (the list shows what each holds), chooses "Stock on hand" and optionally a
   limit. `quantityCapsSave` refuses a new declaration unless the variant
   denies overselling (`stock_policy`) and holds stock (`no_stock`), and
   refuses a limit that promises more than the stock holds
   (`cap_over_stock`: the limit less the units already counted must fit in
   the stock Shopify reports). An existing declaration can still be edited
   after the stock is gone; drift, not the form, deals with a changed variant.
2. **Draft, protect, publish.** The feature's `load` returns `presold`, the
   IDs of the declared variants (the same list the server checks use). The
   built-in dashboard reads it in one helper, `presold(i)` in `admin.html`,
   and treats a declared variant the way the server does: its stock does not
   make the product "in stock", it is ready to publish when it is `DENY` and
   holds stock (instead of `CONTINUE`), and a live one is neither "stock has
   returned" nor an unsafe family. Without the feature the load has no such
   list, the helper answers false for every variant and each check reads as
   it did before (`dashboard.test.mjs` asserts both).
3. The rule card says which step is open (`next`: `policy`, `empty`,
   `siblings`, `protect`, `publish`) and, when the product is ready, shows
   the variant in the catalog list (`window.psFindVariant`, set by the
   shell).

### Ordinary siblings are refused

A product with a presale is plan-only: Shopify's `requiresSellingPlan` is a
product setting, so no variant of it can be bought without a plan. An
in-stock sibling can therefore not keep selling as an ordinary item. Selling
it "as a preorder that ships now" silently would misdescribe the purchase to
the buyer, and lifting plan-only would undo the ownership proofs the rest of
the app relies on. So the case is refused, at three places that agree:

- the server: `protect`, `publish`, the family editor and the batch import
  refuse a product with an undeclared in-stock variant (`ineligible`), as
  before this feature;
- the panel: a declared variant whose product has such siblings shows
  `next: "siblings"` with their names, and says to declare each of them as
  stock on hand too (then the whole product is presold from stock) or to
  move them to a product of their own;
- the catalog list: the product is not a draft candidate, and every size
  says why.

A `stock` offer is only a hard limit while Shopify's settings hold. The worker
reads the variant's policy and the plan's reserve every ten minutes. If either
has changed, the offer is paused automatically (`drift`) and the panel says
why.

### The counter (`backorder` caps, and optional lower caps on `stock`)

1. **Webhook, provisional.** `orders/create` counts the payload's units for
   capped variants in SQLite before any network request. This is the fastest
   signal we can get. `orders/cancelled` releases units at once.
   `orders/edited` and `refunds/create` only mark the order for a read.
2. **Read, authoritative.** Each marked order is read from Shopify
   (`currentQuantity`, variant and selling plan per line). Only lines bought
   with one of this app's plans count. The read replaces the provisional
   number.
3. **Sweep.** Every ten minutes the worker walks orders by `updated_at` and
   counts them from the same read, so a webhook that never arrived is still
   counted, and so is its later cancellation.

The sweep query is sized for Shopify's limit of 1,000 requested cost points
for a single query: 25 orders of 10 lines with two objects per line request
about 850 points (50 by 50 would request about 7,650 and be refused every
time). An order with more than 10 lines is marked and counted from its own
read (about 300 points), whether or not the lines on the page were capped
ones. The walk keeps its place page by page, three pages per pass. A failed
attempt is recorded, so a failing sweep is tried again on the ten-minute
schedule and fails one worker pass in twenty, not every pass. The test double
calculates the requested cost of every query and refuses one above the limit.

Idempotency does not rely on an event log. An order is keyed once; only its
first event may insert it; every later event sets an absolute value or asks
for a read. Duplicates, replays and a cancellation that overtakes its own
create all converge.

**Release, exactly once.** Capacity is never "given back" by subtracting. The
units of an order are one absolute number per variant, so the same release
told five ways is still one release:

| What happened                          | Signal                                   | Effect                                                      |
| -------------------------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| Order cancelled                        | `orders/cancelled`                       | Units set to zero at once, then confirmed by a read         |
| Buyer cancels through the app, whole   | `preorder.cancelled` with `whole: true`  | The same                                                    |
| Buyer cancels through the app, in part | `preorder.cancelled` with `whole: false` | Marked for a read                                           |
| Line removed or reduced by an edit     | `orders/edited`                          | Marked for a read                                           |
| Quantity increased by an edit          | `orders/edited`                          | Marked for a read. Counted, and pauses the offer at the cap |
| Refund of units, with or without       | `refunds/create`                         | Marked for a read. Shopify's `currentQuantity` excludes     |
| restock                                |                                          | refunded units either way, so the units are free again      |
| Refund of money only                   | `refunds/create`                         | Marked for a read, which changes nothing                    |
| Any of these, webhook never delivered  | the sweep                                | The same read, at most ten minutes later                    |

A signal for an order we have no record of releases nothing (there is
nothing to release). A count is never negative: units are stored per order
with `CHECK(units>=0)`, and what the dashboard and the Function are told is
clamped at zero.

**A read cannot undo a newer event.** Webhooks are handled while a read of
Shopify is in flight, and an answer can be older than the event that arrived
during it. Every event stamps its order with the shop's event counter. A read
remembers the counter before it starts, and its answer is dropped for any
order stamped after that: the order stays marked and is read again. Without
this a sweep page produced just before an edit could clear the mark the edit
left, and hide the new quantity until the next sweep.

**A payload we cannot read** (a quantity outside the accepted range, more
lines than expected) still names an order. It is marked for a read.

### Enforcement, in order of speed

1. **Checkout validation Function** (`extensions/prestockit-cap-guard`).
   After every change to the count the server writes one JSON metafield on the
   variant, `$app:prestockit` / `cap`: `{ v, plan, left, max }`. The Function
   refuses a cart or checkout whose lines for that variant and plan exceed
   `left` or the per-order `max`. This is what stops **one** order from taking
   more than what is left; the counter alone cannot do that. Lines without the
   offer's plan are never limited, and unreadable data never blocks checkout
   (see "When the Function cannot read its rule").

   After an automatic pause the plan is gone, but a cart filled before the
   pause may still hold it. The metafield then stays `{ plan, left: 0 }` for
   the paused plan until a new offer is published or the limit is removed,
   so the Function keeps refusing that plan and nothing else.

   The Function does not run everywhere. Per Shopify's reference it is not
   supported for the Create Order API, order edits, POS, recurring
   subscription orders and, as listed, pre-order and try-before-you-buy
   checkouts. Orders from those paths are counted after the fact like any
   other. An order edit that raises a quantity is the plainest case: nothing
   in Shopify refuses it, it is counted from the read, and it pauses the
   offer if it reaches the cap.

2. **Automatic pause.** When `cap - holdBack - sold <= 0` the offer's selling
   plan group is deleted, the same operation as the merchant's Pause. On a
   plan-only product nothing can then be bought. Cancelled units return to
   the count, but a paused offer is never republished automatically.

   The delete cannot be undone, so it acts only on a **confirmed** count: the
   sum of orders read back from Shopify. A webhook payload does not say which
   selling plan a line was bought with, so an ordinary sale of the same
   variant (a draft order, point of sale, another channel) looks like a
   preorder until it is read. When the provisional count reaches the cap, the
   guard metafield moves first (reversible), the orders behind the count are
   read in the same pass, and the offer is paused only if the confirmed count
   still reaches the cap. If Shopify cannot be read, the guard stays at zero
   and the pause waits for the read.

   The decision is recorded once per offer (variant and plan). `cap.reached`
   is emitted when that row is first written and never again for the same
   offer, however many passes, duplicate webhooks or retries follow.

   A pause is retried for as long as it takes. A failed read or a refused
   delete returns it to `pending`: one immediate repeat, then at most one try
   every 20 seconds, so an outage during a burst of orders does not use it
   up. Only a plan group that is no longer exclusively ours ends it
   (`blocked`).

3. **Overage report.** Units sold past the cap are shown on the rule, and
   staff who may see orders can list the orders past the limit, oldest first.
4. **Merchant notice.** One email to the store's contact address
   (`shop.email`) for each automatic pause, sent by the worker once the pause
   has taken effect, or once it has been refused for good ("action needed":
   the offer is still selling). The mail key is `pause-<variant>-<plan>`:
   record IDs only. The cap, the count and the product title are frozen on
   the pause row when the message is first composed, so a retry carries the
   identical message. The contact address is kept sealed on that row only
   while a retry is still possible. The language is the one the panel was
   shown in when a limit was last saved. A pause from before this version is
   not announced.

### When the merchant un-pauses

- A paused offer is never republished automatically, even when cancelled
  units bring the count back under the cap.
- Publishing again creates a new plan, so a new offer. If the count is still
  at the cap, the first worker pass pauses it again and says so again
  (event and email, once for that offer). To sell more, raise the limit or
  start a new count first.
- **Start a new count** sets the start to now. Orders from before no longer
  count, and their later cancellations change nothing. Orders after it are
  counted from zero.
- Lowering a limit below what is already sold pauses a live offer on that
  save.

### When the Function cannot read its rule

It fails open, deliberately. A missing metafield, unreadable JSON, an unknown
version or a plan ID that is not a number means "no limit" for that line. If
only one of `left` and `max` is unreadable, the other still applies. The only
writer of the metafield is this server, so an unreadable value is our own
fault or a newer format, and refusing would stop every checkout holding the
variant for as long as the fault lasted, in a store that may not be watching.
The counter and the automatic pause still bound the offer. For the same
reason the validation should be activated without "block checkout if the rule
fails to run": a Function that errors or times out then lets checkout
continue, which is Shopify's default.

### Knowing whether the Function is on

`detectCheckout` lists the shop's validations every ten minutes and looks for
an enabled one whose Function handle is `prestockit-cap-guard`. That query
needs the `read_validations` scope, which the app does not request today
(see "Integrator requests"). Without it Shopify refuses the query, the state
is "unknown", and nothing else changes. The panel stops warning only when
both hold: the owner has declared the Function deployed and verified
(`QUANTITY_CAPS_CHECKOUT_RULE=1`), and this store is not known to lack an
enabled validation. When the declaration is set but the store has none, the
panel says where to switch it on.

Both writes follow the house rule. Intent is recorded first (`sync='sending'`
on the rule, a `quantity_caps_pauses` row). One request is sent. If the answer
is lost the state becomes `uncertain` and nothing is sent again: the next pass
reads Shopify (the metafield, or `checkGroup`). Only a read that proves the
write did not land allows one new attempt. A plan group that is no longer
exclusively ours is never deleted (`blocked`, shown to the merchant, and the
only state that is not retried).

Webhook handlers do not hold the shop lock, so they record the count and
start the Shopify work behind the response, inside the lock. At most one pass
runs per shop with one more owed, so a burst of orders does not queue one pass
per webhook. The worker's `tick` repeats everything if that attempt is lost.

## The residual race window

For a `backorder` cap, between the moment Shopify creates the order that
reaches the cap and the moment our metafield write or plan deletion lands,
other checkouts are validated against the old `left`. That interval is
webhook delivery (normally seconds; Shopify does not guarantee it) plus one
request from us.

**Bound.** At any checkout, the Function's `left` equals the cap minus what we
have counted. So total sales can exceed the cap by at most the units Shopify
has sold and not yet reported to us, and each of those orders is itself at
most `max` units. `stress.test.mjs` drives 200 checkouts against the real
Function and the real server with webhooks that are late by up to 20
checkouts, duplicated, and lost one time in ten, and asserts for every
interleaving: the count ends exact, the overshoot is never larger than the
units in flight, the offer is paused by exactly one delete, and every unit
past the cap is reported. With no delay the cap is exact.

A lost webhook widens the window until the next sweep (ten minutes), by that
order's units.

In numbers: `k` buyers who all finish checkout before the first of their
orders is reported can pass the cap by at most `(k - 1) x max` units.
`stress.test.mjs` shows six buyers of three units against a cap of ten: 18
sold, 8 over, each order past the cap listed. Under real concurrency
the same file measures, at every accepted checkout, how many sold units the
guard had not been told about, and asserts that the overshoot never exceeds
the widest such window.

**How it is closed or disclosed.**

- Closed: use the `stock` source. Shopify's own decrement is the limit.
  `stress.test.mjs` shows it holding with no webhooks and no Function.
- Closed in practice: a hold-back margin at least as large as the expected
  in-flight units keeps sales under the cap (tested), at the price of pausing
  early.
- Narrowed: a per-order limit bounds each in-flight order.
- Disclosed: the panel text says the limit can be passed by checkouts that
  finish in the same few seconds, and lists the orders past it. We do not
  cancel those orders automatically: that is a refund decision for the
  merchant.

Without the Function deployed and activated, or if it turns out not to run
for preorder checkouts, layer 1 is absent: one order can take any quantity,
the per-order limit is not enforced, and only the automatic pause protects
the cap (`stress.test.mjs` shows one order of fifty units against a cap of
ten: paused once, forty units reported over). The pause then also waits for the read of
the orders that reached the cap, one request per unread order, which adds to
the window. That is an owner task, not a default we can ship from here. The
panel says so on every load until the owner sets
`QUANTITY_CAPS_CHECKOUT_RULE=1` in the deployment. That variable is a
declaration by the owner for the whole deployment. With the
`read_validations` scope the server also checks each store (see "Knowing
whether the Function is on").

## Privacy

The feature stores, per order that contains a capped variant: a keyed digest
of the order ID (the lookup key), the order ID sealed with the vault (only to
show the merchant which orders are past a cap, access audited), the order's
creation time and units per variant. No customer ID, email, name or address.

- `erase.order`: the sealed ID and lines are removed, the units move into an
  anonymous per-rule total so the cap stays correct, and a digest-only
  tombstone stops a replayed webhook from counting the order twice. A
  cancellation that arrives after the erasure is ignored too, so those units
  stay counted: the count then errs towards selling less. "Start a new
  count" clears it.
- `expire`: records no current rule counts are deleted after 30 days. Any
  record older than 400 days is folded into the anonymous total and deleted,
  tombstones included. Events for orders older than that are ignored, so a
  folded order cannot be counted again.
- Uninstall and `shop/redact`: every table cascades from `stores`.
- `customers/data_request`: `features/_privacy/export.js` exports the order
  rows of this feature. No table was added since, so its inventory of tables
  is unchanged.
- The store's contact address is read from Shopify for the merchant notice.
  It is stored only sealed, on the pause row, and only until the message is
  settled.

## Not built

- **Ship-now siblings on a preorder product.** Refused with an explanation
  (see "Ordinary siblings are refused"). Supporting it needs the product to
  stop being plan-only, with the Function also requiring the plan on the preorder
  variants. The storefront block (`product.requires_selling_plan`), the
  ownership proofs (`protections`, `planonly`) and the reconciliation in
  `campaigns.js` all assume plan-only today.
- A storefront "N left" display. Buyers see the limit only as the Function's
  error.
- Counting orders from before the limit was saved. A cap counts from the
  moment it is saved or restarted.
- Nothing here was run against a real store. The tester steps are in
  `docs/verification/quantity-caps.md`.

## Limits of this version

- A shop can declare at most 10,000 variants as "stock on hand"
  (`maxStockSources`). `publicPlans` in `campaigns.js` binds the declared
  list three times in one SQLite statement, and SQLite accepts 32,766 bound
  values. The save action refuses the 10,001st with a reason the panel
  explains, and the resolver never hands over more, so the storefront
  statement cannot fail whatever the table holds. A declared variant that
  falls outside the list is treated as undeclared: not offered, never
  oversold.
- The drift check reads Shopify every ten minutes. A stock-source variant
  whose policy is changed to "continue selling", or whose inventory stops
  being tracked, can oversell until the next check. The check is brought
  forward to the next worker pass (30 seconds) when the app's own catalog
  sync has already seen the policy change.

## Integrator requests

`server.js`: the change this document used to ask for (`/proxy/status` lets
`publicPlans` decide for a declared stock variant with a live offer) has
landed, and its test in `stock-flows.test.mjs` runs without a `todo` mark.

Still open, all in shared files:

- `campaigns.js`, `publicPlans`: pass the declared stock IDs as one bound
  JSON value (`i.id IN (SELECT value FROM json_each(?))`, three times) in
  place of one bound value per ID. That removes the 10,000 limit above.
- `shopify.app.example.toml`: add `read_validations` to the scopes for
  `FEATURE_QUANTITY_CAPS`, so the server can tell a store without the
  checkout rule from one with it. `write_validations` only if the app is to
  activate the rule itself with `validationCreate`.
- `admin.html`: the server accepts a declared stock variant in the family
  editor (`saveFamilyDraft`), the batch import (`batchDrafts`) and timed
  launches (`launches.js`), but the dashboard's own candidate filter still
  offers only sold-out products, so those paths are reachable for a stock
  offer only once that filter also accepts a variant that has a `stock`
  rule. The same shell treats a live offer on a variant with stock as
  "inconsistent" (`family.safe` requires `stock<=0` and `policy==="CONTINUE"`).

`knownOffer` in `campaigns.js` (recovery of a publication whose
acknowledgment was lost) now accepts a declared stock variant
(`stock-flows.test.mjs`), so that earlier request is closed.

## Owner tasks

- Build, deploy and activate the validation Function (see
  `extensions/prestockit-cap-guard/README.md`), verify it on a preorder
  checkout, then set `QUANTITY_CAPS_CHECKOUT_RULE=1`.
- Mail must be configured (`RESEND_API_KEY`, `MAIL_FROM`) for the merchant
  notice. Without it the pause still happens and the panel still shows it.
- Subscribe the webhook topics `orders/create`, `orders/cancelled`,
  `orders/edited` and `refunds/create` if they are not already.

## What the documentation says

Read on shopify.dev in December 2026, API version 2026-10.

Confirmed, no change needed:

- `SellingPlanInventoryPolicy.reserve` is `ON_FULFILLMENT` or `ON_SALE`
  ("Reserve inventory at time of sale"). `SellingPlan.inventoryPolicy` is
  nullable; a missing policy is treated as drift.
- `ProductVariant.inventoryPolicy` is `DENY` ("Customers can't buy this
  product variant after it's out of stock") or `CONTINUE`.
- `SellingPlan`, `SellingPlanGroup` and `SellingPlanInventoryPolicy` are
  documented as needing `read_products`. The app holds that and
  `read_purchase_options`.
- The Function target is `cart.validations.generate.run`. The input offers
  `cart.lines[].quantity`, `sellingPlanAllocation.sellingPlan.id`,
  `merchandise { ... on ProductVariant { id title product { title }
metafield(namespace, key) { value } } }` and
  `localization.language.isoCode`. A reserved namespace is written as
  `"$app:..."` in the input query. The output is
  `{ operations: [{ validationAdd: { errors: [{ message, target }] } }] }`,
  and `$.cart` is the target for the cart as a whole. An empty `errors` list
  passes.
- A failed run lets checkout continue unless the validation was created with
  `blockOnFailure`.
- `shopify.extension.toml`: `api_version`, `[[extensions]]` with
  `type = "function"`, `name`, `handle`, optional `uid` (written by the CLI;
  an empty placeholder is an error), `[[extensions.targeting]]` with
  `target`, `input_query`, `export` (kebab-case for JavaScript),
  `[extensions.build]` with `command` (left out for JavaScript, which
  the CLI recognises by `src/index.js`) and `path` (default
  `dist/index.wasm`).
- A validation is switched on by the merchant under Settings, Checkout,
  Checkout rules, or by `validationCreate` (`functionHandle`, `enable`,
  `blockOnFailure`; scope `write_validations`). At most 25 can be active per
  store. `validations` lists them (`enabled`, `blockOnFailure`,
  `shopifyFunction { handle }`; scope `read_validations`).
- `orders/create` and `orders/cancelled` payloads carry `id`, `created_at`,
  `cancelled_at` and `line_items[]` with `variant_id` (may be null),
  `quantity` and `current_quantity`. `orders/edited` carries
  `order_edit.order_id` and line additions and removals by line ID only.
  `refunds/create` carries `order_id` and `refund_line_items[]` with
  `quantity`, `line_item_id` and `restock_type`.
- `LineItem.currentQuantity` is "the number of units ordered, excluding
  refunded and removed units". `LineItem.sellingPlan.sellingPlanId` and
  `LineItem.variant` are nullable, as the code assumes.
- `metafieldsSet` needs the access that mutating the owner needs
  (`write_products` for a variant).

Changed because of what was read:

- The fake Shopify now shapes its payloads as documented (line IDs,
  `current_quantity`, the `orders/edited` and `refunds/create` shapes),
  applies edits and refunds to `currentQuantity`, restocks reserved
  inventory, and answers `validations` and `shop { email }`.
- The drift check also reads `inventoryItem.tracked`.
- The extension's toml and README were corrected (no `uid` placeholder,
  where `command` and `path` come from, how activation works).
- The server detects an enabled validation by Function handle.

Not answered by the documentation:

- Whether a validation Function runs for a checkout holding a `PRE_ORDER`
  selling plan (listed as "Not supported").
- Whether `DENY` with `reserve: ON_SALE` is refused atomically under
  concurrent checkouts once stock is zero.
- Whether `ShopifyFunction.handle` equals the extension handle.

## Assumptions to verify on a dev store

The exact steps are in `docs/verification/quantity-caps.md`.

1. A validation Function runs for a checkout that holds a preorder selling
   plan, and can read the `$app:prestockit` variant metafield there.
2. A `DENY` variant with a `PRE_ORDER` plan whose `inventoryPolicy.reserve` is
   `ON_SALE` is refused at checkout once available stock is zero, under
   concurrent checkouts.
3. `metafieldsSet` accepts the `$app:prestockit` namespace on a variant with
   `write_products`.
4. `validations` returns this app's validation with
   `shopifyFunction.handle = "prestockit-cap-guard"` once the scope is held.
5. Typical `orders/create` delivery delay on the target plan, to size the
   default hold-back advice.
6. The requested cost of the sweep query, from `extensions.cost` in a real
   response. The figure here (about 850) is calculated from the documented
   rules, not measured.
7. Whether a cart that still holds a deleted selling plan can be checked out
   after an automatic pause.
