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
(flag off, no verified plan, no limit: allowed). Call it where NEW activity
starts, and nowhere else:

- before the storefront offers a new preorder (`/proxy/status` in `server.js`);
- before a new alert signup is accepted (`/proxy/subscribe` in `server.js`).

Orders already placed and alerts already queued must not consult it.

## Metering another channel

`recordUsage(d, shop, "alerts", key, at)` counts one unit once per `key`.
`key` must be a record ID, never an address or phone number.

## Billing model

Shopify App Pricing (formerly managed pricing) bills usage through usage
meters fed by the App Events API. The app sends one event per unit above the
included amount, only when the store owner chose overage. Shopify App Pricing
has no usage cap, so the owner's optional cap is enforced here. The app never
creates, changes or cancels a subscription.
