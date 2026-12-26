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
same product are not supported: see "Not built".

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

### Enforcement, in order of speed

1. **Checkout validation Function** (`extensions/prestockit-cap-guard`).
   After every change to the count the server writes one JSON metafield on the
   variant, `$app:prestockit` / `cap`: `{ v, plan, left, max }`. The Function
   refuses a cart or checkout whose lines for that variant and plan exceed
   `left` or the per-order `max`. This is what stops **one** order from taking
   more than what is left; the counter alone cannot do that. Lines without the
   offer's plan are never limited, and unreadable data never blocks checkout.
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

   A pause is retried for as long as it takes. A failed read or a refused
   delete returns it to `pending`: one immediate repeat, then at most one try
   every 20 seconds, so an outage during a burst of orders does not use it
   up. Only a plan group that is no longer exclusively ours ends it
   (`blocked`).

3. **Overage report.** Units sold past the cap are shown on the rule, and
   staff who may see orders can list the orders past the limit, oldest first.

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

Without the Function deployed and activated, layer 1 is absent: one order can
take any quantity, the per-order limit is not enforced, and only the
automatic pause protects the cap. The pause then also waits for the read of
the orders that reached the cap, one request per unread order, which adds to
the window. That is an owner task, not a default we can ship from here. The
panel says so on every load until the owner sets
`QUANTITY_CAPS_CHECKOUT_RULE=1` in the deployment. That variable is a
declaration by the owner for the whole deployment. The server does not check
each store.

## Privacy

The feature stores, per order that contains a capped variant: a keyed digest
of the order ID (the lookup key), the order ID sealed with the vault (only to
show the merchant which orders are past a cap, access audited), the order's
creation time and units per variant. No customer ID, email, name or address.

- `erase.order`: the sealed ID and lines are removed, the units move into an
  anonymous per-rule total so the cap stays correct, and a digest-only
  tombstone stops a replayed webhook from counting the order twice.
- `expire`: records no current rule counts are deleted after 30 days. Any
  record older than 400 days is folded into the anonymous total and deleted,
  tombstones included. Events for orders older than that are ignored, so a
  folded order cannot be counted again.
- Uninstall and `shop/redact`: every table cascades from `stores`.
- `customers/data_request`: the export in `privacy-export.mjs` does not
  include these rows. The integrator has been told.

## Not built

- **Ship-now siblings on a preorder product.** That needs the product to stop
  being plan-only, with the Function also requiring the plan on the preorder
  variants. The storefront block (`product.requires_selling_plan`), the
  ownership proofs (`protections`, `planonly`) and the reconciliation in
  `campaigns.js` all assume plan-only today.
- Detecting from the server whether the validation Function is active on the
  shop.
- A notice to the merchant by email when an offer pauses itself.
- Nothing here was run against a real store. See the open questions below.

## Integrator requests

`server.js` is a shared file. One change in it was required before a presale
from stock could be bought on the product page. **It was applied at
integration**, and the test named below no longer carries its `todo` mark.
The description is kept for the record.

`POST /proxy/status` answers `{ mode: "blocked" }` for every managed variant
with stock, before it consults `publicPlans`. The theme block then disables
the buy button. `/proxy/cart` is not affected. The change, tried locally and
then reverted:

```diff
@@ import { ... } from "./shop.js";
   pause,
+  fromStock,
 } from "./shop.js";
@@ app.post("/proxy/status", ...
-    if (item.stock > 0)
+    // A live presale from stock (features/quantity-caps) holds stock by
+    // design. publicPlans below decides. fromStock is false without the flag.
+    if (
+      item.stock > 0 &&
+      !(item.plan && fromStock(d, req.query.shop, req.body.id))
+    )
       return res.json(
```

The `item.plan` condition matters: without it a declared variant with stock
and no live offer would fall through to the back-in-stock branch.
`stock-flows.test.mjs` holds the test, "the product status offers a live
presale from stock", marked `todo` until this lands. With the change it
passes. Remove the mark then. The same file already asserts that the route
keeps answering `blocked` with the flag off and once a declared variant has
run out.

`admin.html` is shared too. The server now accepts a declared stock variant
in the family editor (`saveFamilyDraft`), the batch import (`batchDrafts`) and
timed launches (`launches.js`), but the dashboard's own candidate filter still
offers only sold-out products, so those paths are reachable for a stock offer
only once that filter also accepts a variant that has a `stock` rule.

`customers/data_request`: see Privacy.

## Owner tasks

- Build, deploy and activate the validation Function (see
  `extensions/prestockit-cap-guard/README.md`), then set
  `QUANTITY_CAPS_CHECKOUT_RULE=1`.
- Subscribe the webhook topics `orders/create`, `orders/cancelled`,
  `orders/edited` and `refunds/create` if they are not already.

## Assumptions to verify on a dev store

1. A `DENY` variant with a `PRE_ORDER` plan whose `inventoryPolicy.reserve` is
   `ON_SALE` is refused at checkout once available stock is zero, under
   concurrent checkouts.
2. The `orders/create` payload carries `line_items[].variant_id` and
   `quantity` (used only as the provisional signal).
3. A Function can read an app-owned variant metafield through the
   `$app:prestockit` namespace, and `metafieldsSet` accepts that namespace
   with `write_products`.
4. `SellingPlan.inventoryPolicy.reserve` is readable with
   `read_purchase_options`.
5. Typical `orders/create` delivery delay on the target plan, to size the
   default hold-back advice.
6. The requested cost of the sweep query, from `extensions.cost` in a real
   response. The figure here (about 850) is calculated from the documented
   rules, not measured.
