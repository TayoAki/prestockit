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
and local. It answers `{ allowed, reason }` and never blocks without evidence
(flag off, no verified plan, no limit: allowed). It must be called where NEW
activity starts, and nowhere else. Orders already placed and alerts already
queued must not consult it.

**`server.js` calls it** (applied at integration). The gate is in:

- `/proxy/status` and `/proxy/cart`: at the order limit the preorder is not
  offered (the variant reads as `blocked`); at the alert limit `mail` is
  false and the variant is not in `alert` mode;
- `/proxy/subscribe`: at the alert limit a new signup gets 409.

`meter.js` reads once at startup whether `server.js` contains a `planGate(`
call (`wiring.enforced`). If it ever does not, the dashboard card, the
summary (`paused` is false, `atLimit` says the gate is closed) and the
warning email say that pausing is not switched on and that extra units are
not billed. They never say "paused". `storefront.test.mjs` drives the three
routes at the limit in pause mode and in overage mode.

## Plan tiers per feature

`gates.js` is the one map of which plan each feature and capability needs
(`FEATURE_TIERS`), taken from the Tier column of `docs/parity-matrix.md`.
The registry asks `tierGate` before a feature action runs, only with
`FEATURE_PLANS=1`, and only for the actions listed there: the ones that
switch a capability on. A refused action answers
`409 {"error":"plan_required","tier","capability"}`. Nothing that is already
running is gated. `features/_wiring/plan-tiers.test.mjs` holds the rules.

## Usage from other channels

Emailed alerts are counted from the mail log (including alerts handed to
Klaviyo). A text message is counted from the `alert.sent` event the SMS
feature emits once the carrier's segment count is final: one alert per
segment, keyed `sms:<message>:<segment>`.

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

## Billing model

Shopify App Pricing (formerly managed pricing) bills usage through usage
meters fed by the App Events API. The app sends one event per unit above the
included amount, only when the store owner chose overage. Shopify App Pricing
has no usage cap, so the owner's optional cap is enforced here. The app never
creates, changes or cancels a subscription.
