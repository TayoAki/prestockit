# Shared-file edits requested by hardening session 2 (money and stock)

> **Status after the backend shared-file pass (2026-12-26).** Applied: 1, 3, 4 (`billing.js`), 2 and 6 (`shopify.app.example.toml`, `docs/flags.md`, `docs/owner-tasks.md`), 5 (`publicPlans` binds one JSON list), 9 (the publish action accepts `terms` with `FEATURE_DEPOSITS=1`, `features/_wiring/deposit-publish.js`), 10 (`canFulfill` on the staff session), the `billing.js` comment of 12. Not applied: 7 (`admin.html` candidate filter) and 8 (`extensions/preorder`), both left for the storefront and dashboard pass; 11 (optional fixture fields, tests pass without them); the `docs/data-processing.md` note of 12 (that file lists no feature tables).
>
> **Status after the extension and storefront pass (2026-12-26).** Applied: 8 (the Preorder block, the cart review and `storefront-sdk/headless.js` sell a deposit plan and state the deposit, the balance and its date; `storefront-deposit.test.mjs`, `storefront-cart.test.mjs`, `storefront-sdk/headless.test.mjs`). `DEPOSITS_STOREFRONT` stays the owner's switch until the store check in `docs/verification/deposits.md`. The quick-view dialog still sends a deposit plan's buyer to the product page. Not applied: 7 (`admin.html`, dashboard pass).

None of these were made. Session 2 may only edit `features/deposits/`,
`features/quantity-caps/`, `extensions/prestockit-cap-guard/`,
`features/plans/`, `features/fulfillment/` and `docs/verification/`.
Most important first. Each entry names the file, the change and the reason.

## 1. `billing.js`, `entitlement()`: stop refusing a subscription whose price is not "active"

- **Where:** both branches of `entitlement()` that test `price.active !== true`.
- **Change:** require only that `price.active` is a boolean, and keep using
  the item's own `amount`.
- **Why:** the Partner API reference defines `Price.active` as "False if the
  product has been updated to a different price". After the owner changes a
  published plan's price, every merchant still on the old price would be
  treated as having no plan ("New preorders are disabled") while paying.
- **Until this is made:** do not change the price of a published plan.

## 2. `shopify.app.example.toml`: add `read_payment_terms` for deposits

- **Where:** the deposits row of the off-by-default scope table, and the
  `scopes` line for "every feature switched on".
- **Change:** add `read_payment_terms` beside the existing deposits scopes
  (`write_payment_mandate`, `read_payment_mandate`,
  `read_customer_payment_methods`).
- **Why:** `Order.paymentTerms` and `PaymentSchedule` require it. Without it
  the deposits order read falls back, the panel shows "grant scope", and no
  balance is ever charged.
- **Also:** `docs/flags.md` (`FEATURE_DEPOSITS` row, scopes column) and
  `docs/review-notes.md` (justification: "read the due date and schedule of
  a deferred balance before charging it").

## 3. `billing.js`, `entitlement()`, the `overage` block: offer overage only for a flat meter

- **Change:** offer overage for a kind only when its meter item is present
  with exactly one tier, `upTo` null, `amount` zero and `amountPerUnit`
  above zero. Otherwise omit that kind. Remove the fallback to the
  configured price when the subscription has no meter item.
- **Why:** today the unit price is `tiers[0].amountPerUnit`. A graduated
  meter, or one with included units, would make Shopify charge something
  different from what the merchant accepted; a missing meter makes the app
  show charges that Shopify never bills.

## 4. `billing.js`, `entitlement()`: pending plan handle

- **Change:** `pendingHandle = sub.pendingUpdate?.items?.[0]?.handle` may read
  a usage-meter item. Use the first item whose handle maps to a tier, as
  `planCharge` already does.

## 5. `campaigns.js`, `publicPlans`: remove the bound-variable limit

- **Change:** replace the per-ID placeholders for `stocked` (bound three
  times) with one JSON value each:
  `i.id IN (SELECT value FROM json_each(?))` and
  `m.id [NOT] IN (SELECT value FROM json_each(?))`, binding
  `JSON.stringify(stocked)`.
- **Why:** a shop with more than about 10,000 "stock on hand" variants would
  exceed SQLite's variable limit. `features/quantity-caps` now refuses the
  10,001st such variant (`too_many_stock`) so the statement cannot fail;
  after this change `maxStockSources` and the `LIMIT` in the resolver in
  `features/quantity-caps/index.js` can go.

## 6. `shopify.app.example.toml`: quantity-caps scopes and notes

- Add `read_validations` to the optional scopes for `FEATURE_QUANTITY_CAPS`.
  Without it the app cannot tell whether the checkout rule is active in a
  store and the panel state stays "unknown".
- Add `write_validations` only if the app should activate the rule itself.
- The comment near line 75 ("No extra scope: quantity-caps") should mention
  the above.
- The note near line 176 should say that Shopify's reference lists
  "Pre-order and Try Before You Buy: Not supported" for the Cart and
  Checkout Validation Function API, and that the cap guard is unverified on
  a preorder checkout (step 1 of `docs/verification/quantity-caps.md`).
- `docs/flags.md`: document `QUANTITY_CAPS_CHECKOUT_RULE=1` as "the Function
  is deployed and was seen refusing a preorder checkout".

## 7. `admin.html`: presale from stock has no dashboard path

- **Where:** the candidate filter and `family.safe` (around line 715:
  `v.stock>0` and `policy==="CONTINUE"`).
- **Change:** accept a variant with a `stock` rule that has policy DENY and
  stock above zero.
- **Why:** today a declared stock variant is excluded, and a live stock
  offer would show as inconsistent.

## 8. `extensions/preorder/**`: the product-page block cannot sell a deposit plan

- **Change:** `stock.js` / `preorder.liquid` must accept a selling plan whose
  checkout charge is below 100% before `DEPOSITS_STOREFRONT=1`.
- **Why:** unchanged blocker from the deposits handoff. Until then
  `FEATURE_DEPOSITS` stays off, or is used for discount-only terms.

## 9. `server.js`: no action calls the one-step publish with deposit terms

- `publishTerms` / `recordPublished` are exported from
  `features/deposits/index.js` and tested there, but no server action calls
  them. A lost response on that path can only be recovered by a deliberate
  re-publish with the same terms.

## 10. `registry.js` and `server.js`: staff fulfillment permission (optional)

- **Where:** where `ctx.staff` is built from `associated_user_scope`
  (`registry.js` near line 271).
- **Change:** add
  `canFulfill: scopes.has("write_merchant_managed_fulfillment_orders")`.
- **Why:** the fulfillment panel could then hide its controls for staff
  without the permission. Today they get a per-order "not allowed" result;
  Shopify blocks the write, so this is usability, not safety.

## 11. `features/_wiring/fixture.mjs` (another team's directory, optional)

- Add `displayFinancialStatus`, `displayFulfillmentStatus` and
  `paymentTerms.paymentTermsType: "FIXED"` to the `DepositsOrder` answer, and
  add `DepositsOrderBasic` and `DepositsPayment` handlers. The wiring tests
  pass without this because missing fields read as unknown.

## 12. Documentation outside this session's area

- `docs/data-processing.md`: if it lists stored fields, a deposit order row
  holds, while a charge is in flight, the payment mandate ID (cleared when
  the attempt is decided), Shopify's payment reference and transaction IDs.
- `billing.js`, comment above `tieredSubscription`: point to
  `https://shopify.dev/docs/api/partner/2026-10/active-subscription`.
- Test instructions: `node --test features/<name>/` (bare directory) does not
  discover the test files on this Node version. Use
  `node --test "features/<name>/*.test.mjs"`, or the bare `node --test`.

## No longer needed

- The two `server.js` gate calls from the plans handoff are already in
  (`withinPlan`). `features/plans/server-gate.patch` now records that wiring;
  `git apply --check -R features/plans/server-gate.patch` passes.
- The `/proxy/status` change and `knownOffer` accepting a stock variant,
  from the inventory handoff, have landed.
