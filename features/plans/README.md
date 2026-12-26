# plans (FEATURE_PLANS)

Plan tiers, monthly metering, limit warnings and optional overage.

- `tiers.js`: `TIERS`, `tierAllows(entitlement, minTier)`, `CAPABILITIES`,
  `capabilityTier(key)`, `tiersFor(env)` (applies the `PLAN_TIERS` override).
- `../../billing.js`: `entitlement()` reads the tier from the merchant's
  active subscription (Partner API `activeSubscription`). Fail-closed.
- `meter.js`: usage rows, the limit gate, the overage ledger, privacy hooks.
- `events.js`: Shopify App Events API transport for usage charges.
- `index.js`: the feature (webhooks, worker tick, admin actions, load, proxy).
- `panel.html`: the dashboard usage card, in English, French and Spanish.

## Gating another feature on a tier

```js
import { tierAllows, capabilityTier } from "../plans/tiers.js";
if (!tierAllows(await ctx.entitlement(), capabilityTier("deposits")))
  return { ok: false, reason: "plan" };
```

Add the capability to `CAPABILITIES` so the dashboard table lists it with its
minimum plan and monthly cost.

## Pausing at a limit

`planGate(d, env, shop, "orders" | "alerts")` from `meter.js` is synchronous
and local. It answers `{ allowed, reason }`. It must be called where NEW
activity starts, and nowhere else. Orders already placed, balances already
owed, subscribers already stored and alerts already queued never consult it
(`hardening.test.mjs` checks that only `server.js` and the registry's tier
gate know it, and that this feature writes to its own four tables only).

`server.js` consults it through its `withinPlan` helper (applied; the patch
that recorded the edit is gone, and `storefront.test.mjs` now fails, instead
of being skipped, if a call is removed):

- `/proxy/status` and `/proxy/cart`: at the order limit the preorder is not
  offered (the variant reads as `blocked`); at the alert limit `mail` is
  false and the variant is not in `alert` mode;
- `/proxy/subscribe`: at the alert limit a new signup gets 409.

`meter.js` reads once at startup whether `server.js` contains a `planGate(`
call (`wiring.enforced`). If it ever does not, the dashboard card, the
summary (`paused` is false, `atLimit` says the gate is closed) and the
warning email say that pausing is not switched on and that
extra units are not billed. They never say "paused" while nothing pauses.
`storefront.test.mjs` drives the three routes at the limit in pause mode and
in overage mode.

## Fail-open for pausing, fail-closed for charging

Decided deliberately, and tested in `plans.test.mjs` ("a billing outage or an
unknown subscription shape never pauses a store and never bills it"):

| Situation                                                                    | New activity                  | Billing                       |
| ---------------------------------------------------------------------------- | ----------------------------- | ----------------------------- |
| Flag off, or no plan ever verified                                           | allowed (`off`, `unverified`) | nothing                       |
| Shopify answers with a subscription `billing.js` cannot verify               | allowed (`unverified`)        | nothing                       |
| Partner API unreachable, last check under 24 hours old                       | last verified plan applies    | last verified plan applies    |
| Partner API unreachable for 24 hours or more (`FRESH`)                       | allowed (`stale`)             | nothing                       |
| Billing cycle ended and not read again yet                                   | count restarts at cycle end   | nothing until verified        |
| Yearly billing cycle                                                         | monthly limits, by UTC month  | never (Shopify cannot either) |
| Verified, at the limit, owner chose pause (the default)                      | paused (`limit`)              | nothing                       |
| Verified, at the limit, owner chose overage, price accepted, under their cap | allowed (`overage`)           | one unit, once                |

So an outage or an unknown answer can make a unit free. It can never pause a
store that pays, and never charge one. (Separately, `entitlement()` in
`billing.js` is fail-closed for the built-in "new preorders are disabled"
check. That is outside this feature.)

## What one unit is

- **Order**: one real (non-test) order with at least one line sold through a
  selling plan this app registered, counted once by its Shopify order ID, in
  the period of its `createdAt`. Duplicate and redelivered webhooks, the
  hourly sweep and replays all land on the same row. A later cancellation,
  refund or edit does not change the count, and a usage charge already sent
  for it is not reversed (no negative usage event is ever sent). An order
  that gains its first preorder line in a later edit counts once, when the
  next `orders/paid` webhook names it. An order with more than 2,000 lines
  whose first preorder line is beyond line 2,000 is not counted.
- **Alert**: one restock alert the mail provider (or Klaviyo) accepted,
  counted once by its random mail job ID, or one text-message segment
  (`alert.sent` from `features/sms`). The first any-option and publication
  alerts also count once, from the accepted `alert-triggers` receipt
  (`wl.<sequence>` in `feature_mail`). The ledger stores an opaque usage ID
  derived from the shop and message key. It stores no contact or message.
  The original attempt time determines the period and eligibility under
  existing owner consent. Enabling or re-enabling `FEATURE_PLANS` skips
  earlier waitlist attempts, even when a retry succeeds after activation.
  Ordinary restarts retain the boundary. Free plans never create charges.
  Delivery callbacks and re-reads land on the same row. Removing a buyer
  keeps the count. Waitlist receipts survive withdrawal without retaining
  contact details. Regular mail jobs that disappear between provider
  acceptance and the worker pass do not count.
- **Not metered**: reminders, signup confirmations, reports, shipping
  delay notices, order confirmations, cancellation mail, the owner's test
  messages and the usage warning itself. Delay notices remain free because
  the merchant owes the buyer that update.
- A unit dated in a closed period is counted there and never billed.

## The metering period

`periodOf(snapshot, now)`: the Shopify billing cycle when the snapshot has a
current monthly one. When that cycle has ended and the plan has not been
read again, the period that follows it (same length, starting at the cycle
end), in which nothing is billable. So the count resets exactly once, at the
cycle end, with or without Shopify, and the refreshed snapshot continues the
same period. Free plans without a cycle, trials and yearly cycles are
metered by UTC calendar month and are never billable.

## Sending a usage charge

A charge row (`plans_charges`) is written in the same transaction as the
unit, with a random idempotency key that never changes. The worker sends it
only when all of this holds, otherwise it waits or expires unbilled:

- the plan was read from Shopify again in the same worker pass, just before
  sending (one Partner API read per pass that has open charges; after a
  failed read not again for two minutes);
- that read shows the same billing cycle the charge was written in. An
  upgrade starts a new cycle at once, so a charge decided on the old plan is
  never billed on the new plan's meter;
- no trial, and a unit price above zero and not above the recorded one.

A lost response, 401, 409, 429 and 5xx are retried with the same key (Shopify
bills a key once, permanently). 400 and 403 end the charge unbilled. After 40
attempts it ends unbilled.

## Plan tiers per feature

`gates.js` is the one map of which plan each feature and capability needs
(`FEATURE_TIERS`), taken from the Tier column of `docs/parity-matrix.md`.
The registry asks `tierGate` before a feature action runs, only with
`FEATURE_PLANS=1`, and only for the actions listed there: the ones that
switch a capability on. A refused action answers
`409 {"error":"plan_required","tier","capability"}`. Nothing that is already
running is gated. `features/_wiring/plan-tiers.test.mjs` holds the rules.

## Reading orders

Shopify refuses a single query above 1,000 cost points. The hourly sweep
reads 25 orders with their first 12 lines (about 700 points). An order with
more lines and no owned plan among the first 12 is queued in `plans_events`
and read alone, 250 lines per page (about 500 points). `plans.test.mjs`
computes both costs.

The sweep window starts at the start of the last sweep that completed
(`plans_state.sweep_done`), less ten minutes. A failed pass does not move
it, and it is not cut at the period start.

## The next charge

`entitlement()` returns `charge` (`planCharge` in `billing.js`): the plan
part of the next charge after a discount or a scheduled plan change, or
`{ plan: null, reason }` when Shopify's answer does not prove an amount
(`"period"`: not billed every 30 days; `"pending"`: a scheduled change
without a verified flat USD price; `"discount"`: a discount whose effect on
that charge cannot be proven). The card then shows no amount and says so.

## Metering another channel

`recordUsage(d, shop, "alerts", key, at)` counts one unit once per `key`.
`key` must be a record ID, never an address or phone number.

Emailed alerts are counted from the mail log (including alerts handed to
Klaviyo). A text message is counted from the `alert.sent` event the SMS
feature emits once the carrier's segment count is final: one alert per
segment, keyed `sms:<message>:<segment>`.

## Batch kinds (text message segments)

`features/sms` meters its own units and bills them through this feature, so
there is one charge ledger and one transport. `usageTerms(d, env, shop,
"sms", now)` says whether segments can be billed now (the subscription
carries the `sms_segment` meter as one flat rate, the plan is fresh, the
cycle is an open monthly one, no trial) and at what unit price.
`recordBatch(d, shop, "sms", { quantity, unit, at, period })` writes ONE
`plans_charges` row (`kind='sms'`, `quantity` units) inside the caller's
transaction and returns its idempotency key. The worker delivers it like any
other charge, as one event whose `attributes.value` is the quantity, after
reading the plan again: a new cycle, a trial or a higher meter price expires
it unbilled. `batchTotals` reports billed, waiting and unbilled quantities.

Batch amounts count toward the owner's cap (`committed` without a kind) and
toward `next.overage` and `next.amount` of the usage card (`next.sms` is
their part). They are not units of `plans_usage`: there is no included
amount and no limit gate for them.

`plans_charges` gained `quantity` and the kind `sms`. A table from before is
copied into the new shape at startup, in one transaction.

## Billing model

Shopify App Pricing (formerly managed pricing) bills usage through usage
meters fed by the App Events API. The app sends one event per unit above the
included amount, only when the store owner chose overage. Shopify App Pricing
has no usage cap, so the owner's optional cap is enforced here. The app never
creates, changes or cancels a subscription. The Billing API (usage records,
capped amounts) is not available to an app on Shopify App Pricing and is
never called (`hardening.test.mjs` checks that).
