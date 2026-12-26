# Plans and metering: what a tester and the owner have to prove on a real store

Feature: `features/plans/` (flag `FEATURE_PLANS`, off by default).
[ThemeLizard verification](blue-activation.md) confirmed Free via the Partner API. Paid plans, trial dates and usage events still require verification. Follow the steps in order. The first
ones decide whether the flag may be switched on at all, and step 3 decides
whether overage may be offered.

Last checked against the public Shopify documentation on 2026-12-26: Partner
API `2026-10` (the version `billing.js` calls), the App Events API reference
`2026-10`, and the Shopify App Pricing guides. See "Documentation check" at
the end for what was confirmed, what was corrected and what the documentation
does not settle.

## Before you start

1. The app is on **Shopify App Pricing** (formerly managed pricing) with four
   public plans in the Partner Dashboard. Handles and prices must equal
   `TIERS` in `features/plans/tiers.js` (or the `PLAN_TIERS` override):
   the free plan with handle `BETA_PLAN`, `lite` $10, `pro` $29, `unlimited`
   $69, all **Monthly**, USD.
2. Environment: `FEATURE_PLANS=1`, `BETA_PLAN`, `PARTNER_ID`, `PARTNER_TOKEN`
   (a Partner API client with the **Manage apps** permission), `APP_ID`,
   `APP_HANDLE`, `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`.
3. Webhook topics `orders/create` and `orders/paid` subscribed, scope
   `read_orders` granted.
4. A development store in the same Partner organization as the app (every plan
   can be selected at no charge there), a way to read the app database
   (`plans_state`, `plans_usage`, `plans_charges`, `plans_events`) and the
   Dev Dashboard of the app open on **Logs**.
5. To reach a limit quickly, start the app with small included amounts, for
   example
   `PLAN_TIERS={"free":{"orders":2,"alerts":2},"lite":{"orders":3,"alerts":3}}`.
   This changes only what the app counts against, not what Shopify charges.

## 1. Owner: Partner Dashboard settings no code can check (do this first)

1. **Trial.** Each paid plan: **Free trial duration = 14 days** (the number
   in `TIERS.*.trialDays`, which the dashboard table shows to merchants). The
   app never creates a trial. It only reads `trialEndsAt`.
2. **Usage meters.** On `lite` and on `pro` add two usage meters. The app
   sends one event per unit **above** the included amount, so the meter must
   not include anything itself:

   | Plan | Handle                   | Structure | Unit price | Included units |
   | ---- | ------------------------ | --------- | ---------- | -------------- |
   | lite | `preorder_order_overage` | Fixed     | $0.20      | **0**          |
   | lite | `restock_alert_overage`  | Fixed     | $0.01      | **0**          |
   | pro  | `preorder_order_overage` | Fixed     | $0.10      | **0**          |
   | pro  | `restock_alert_overage`  | Fixed     | $0.008     | **0**          |

   No meter on the free plan and none on `unlimited`. Handles are
   case-sensitive. A graduated or volume meter, or included units, would make
   Shopify charge something other than what the app shows the merchant and
   records as the owner's consent. `billing.js` now offers overage for a kind
   only when its meter is exactly this shape; any other meter means that kind
   pauses at the limit and bills nothing.

3. **No yearly option on `lite` and `pro`.** Shopify does not combine usage
   charges with yearly billing. (If a store is on a yearly cycle anyway, the
   app meters it by calendar month and never bills overage. Tested.)
4. Decide and record: the owner's spending cap in the dashboard card is
   **optional**. An owner who chooses overage without a cap has no ceiling
   (Shopify App Pricing has no usage cap of its own). If a cap should be
   required, that is a small change in `plansChoose` and the panel wording.

## 2. The live `activeSubscription` shape (decides whether the flag may go on)

For each case, open the app once (the dashboard card refreshes the plan),
then read `select snapshot,checked from plans_state`. Also capture the raw
Partner API answer once per case with the query `tieredSubscription` from
`billing.js` and keep it with the test record.

1. No plan selected: the card says a plan is required. `snapshot` is NULL.
   Nothing is paused by this feature.
2. Free plan: `tier` free, `limits` as configured, `cycle` present or null
   (record which: the documentation does not say whether a free plan has a
   billing cycle; without one the app meters by UTC calendar month).
3. `lite` during its trial: `trial.ends` set, `cycle` null. Expect the card to
   show the trial end and no overage being billed.
4. `lite` after the trial (on a dev store, ask Shopify support how to end a
   trial early, or wait): `cycle` set, 30 days long.
5. **Record the items array of a `lite` subscription.** The parser expects
   exactly one flat-rate item (the plan) plus zero to two items whose
   `handle` equals a meter handle and whose price is a `TieredPrice`. Write
   down:
   - whether the meter items are listed **before any usage was sent**, or
     only after the first event;
   - `tiers` of each meter (expected: one tier, `upTo` null,
     `amountPerUnit` "0.20", `amount` "0.00");
   - `price.active` of every item (expected true; false is accepted too, for a
     subscriber still on a price the owner has since changed);
   - on a dev store, what "effective prices of $0" looks like: is
     `amount` "0.00", or the list price with a 100% `discount`?
     **If the unit price reads 0 the app bills nothing and pauses at the
     limit even with overage chosen**, so the event path (step 3) then needs
     a store that pays.
   - If the dashboard shows "Could not verify a matching plan", the shape is
     one `billing.js` refuses. Stop and send the captured answer to the
     developers. Nothing is paused or billed by this feature meanwhile.
6. Upgrade `lite` to `pro` (takes effect at once): a **new** `cycle.start`
   at the time of the change. Downgrade `pro` to `lite` (waits): same cycle,
   `pending` = "lite", and the card says the change is scheduled.
7. Cancel: `ending` true until the cycle ends, then no snapshot.
8. Change a plan's price in the Partner Dashboard while a test store is
   subscribed, and read `price.active` for that store. The reference says it
   becomes false "if the product has been updated to a different price".
   With `FEATURE_PLANS=1` such a subscription is accepted. Without the flag
   `billing.js` still refuses it (see "Shared edits"): **do not change a
   published plan's price while the flag is unset.**

## 3. Usage events really bill, once (decides whether overage may be offered)

On a store where Shopify reports a non-zero unit price (see 2.5):

1. As the store owner choose "keep going" for preorders with a cap of $1.00.
   Place orders until one is above the included amount. Within a minute:
   `plans_charges` has one row, `state` accepted, `unit` 2000.
2. Dev Dashboard, **Logs**, Type = **App billing event**: exactly one event,
   handle `preorder_order_overage`, status **OK**, idempotency key equal to
   `plans_charges.id`. (Listed only as "App event" = the handle matches no
   meter: fix the handle. `PERIOD_CLOSED`, `NO_MATCHING_METER`,
   `SUBSCRIPTION_NOT_METERED` = report it: the app shows this unit as billed
   while Shopify did not bill it. Shopify gives the app no way to see this
   result.)
3. Open the app after a few minutes: "Shopify reports" beside the next charge
   shows quantity 1 and $0.20. This is the only reconciliation there is, and
   it is by eye: compare it with "billed so far" at least once per test cycle.
4. Redeliver the order's `orders/create` webhook from the Partner Dashboard
   and wait an hour for the sweep: still one usage row, one charge, one event.
5. Restart the app while a charge is `sending` (stop it right after placing
   the order): after the restart the same key is sent again and the Dev
   Dashboard still shows one billed event (the second is an idempotent
   replay).
6. Cancel that order in Shopify. Expected and intended: the count and the
   charge stay. Tell the owner if a refund of the unit is wanted instead (it
   would be a negative usage event inside the same cycle).
7. Reach the cap ($1.00 = 5 orders): the sixth order above the limit is not
   offered on the storefront, and `plans_charges` never sums above 10000 for
   the cycle.
8. The endpoint: the app posts to `https://api.shopify.com/app/2026-10/events`
   as the reference documents. If that answers 404 while the tutorials' path
   works, set `APP_EVENTS_VERSION=unstable` and report it. A 403 on the token
   request means the client credentials may not write app events: one guide
   lists a `write_global_api_app_events` scope for the API key, the reference
   says no scope is needed.

## 4. An upgrade never bills overage on the new plan

1. On `lite`, with overage chosen, be above the included orders.
2. Upgrade to `pro` on Shopify's plan page and, without opening the app, place
   two more preorder orders within the next minute.
3. Expect: no new **App billing event** in the Dev Dashboard after the time of
   the upgrade. In `plans_charges` any row written after the upgrade is
   `expired`. The card shows Pro with the count restarted at the upgrade.

## 5. Limits pause only what is new

With pause chosen (the default), on the free plan:

1. At the order limit: the product page no longer offers the preorder (it
   reads as unavailable or regular), **and** orders already placed are still
   listed, still fulfilled, and a deposit balance that falls due is still
   collected (run this together with `docs/verification/deposits.md` step 1).
2. At the alert limit: the signup form is gone and a direct signup answers 409. Subscribers who signed up before are still in the waitlist, a restock
   still sends their alerts (they count above the limit and are free), and
   signup confirmations already queued still arrive.
3. Buyer self-cancellation still works at both limits.
4. There is **no buyer-facing "preorders are paused" text**: the theme
   extension was not changed. Decide whether one is wanted.
5. One warning email at 80% and one at 100% per meter per cycle, to the
   store's contact address, in the language saved in the card. Its link is the
   generic `https://<shop>/admin/apps` page.
6. Next cycle (or after an upgrade): everything is offered again without
   anyone acting, and the warnings can be sent again.

## 6. A billing outage

1. Block `partners.shopify.com` from the app (or set a wrong `PARTNER_TOKEN`)
   for more than 24 hours on a store that is paused at a limit.
2. Expect: after 24 hours the storefront offers preorders and signups again,
   the card says the plan could not be confirmed and that nothing is paused or
   billed, no usage event is sent, and no warning email is sent.
3. Restore access: within fifteen minutes (or on opening the app) the limit
   applies again.

## 7. Tier gates

With `FEATURE_PLANS=1` on the free plan: switching on a Lite or Pro option
answers "needs Lite/Pro"; switching the same option off works; everything that
was switched on before a downgrade keeps running. New in this pass: a
marketing integration's Save that only switches off (list removed, events off,
delivery back to the app, audience back to consented) is not gated, so a
downgraded merchant can turn Klaviyo, Mailchimp or Omnisend syncing off
without disconnecting.

## Decisions taken in code (tell the owner)

- **Fail-open for pausing, fail-closed for charging.** No verified plan, an
  unknown subscription shape or a plan not verified for 24 hours: nothing is
  paused and nothing is billed. Table in `features/plans/README.md`.
- **Delay notices are not metered.** Only restock alerts (email, Klaviyo, and
  text-message segments) count as alerts.
- **A cancelled or edited order stays counted and billed.** The unit is the
  order being placed.
- **The alert-not-counted window stays.** An alert whose mail row is removed
  (buyer re-subscribes or is erased) between the provider accepting it and the
  next 30-second worker pass is not counted. Closing it needs a hook in the
  shared mailer or a database trigger on `mail_jobs` that would also fire
  during an uninstall purge; neither is worth the risk for a miss that is
  always in the merchant's favour.
- **Orders with more than 100 lines are read in full** (250 lines per page,
  up to 2,000 lines). The handoff item is closed.
- **The cap is optional** (step 1.4).

## Shared edits (1 to 4 have been made; 5 is optional and open)

Edit 1 was made in the tiered branch only. Without `FEATURE_PLANS` the
non-tiered branch still requires `price.active === true`, so behaviour with
every flag off is unchanged (`../owner-tasks.md` section 13).

1. `billing.js`, `entitlement()`, tiered branch and the non-tiered branch:
   `price.active !== true` refuses the subscription. The reference defines
   `active` as "False if the product has been updated to a different price",
   so a paying merchant on a plan whose price the owner later changed would
   get "New preorders are disabled". Accept `active === false` (require only
   a boolean) and keep using the item's own `amount`, which is what the
   merchant pays.
2. `billing.js`, `entitlement()`, the `overage` block: the unit price is
   `tiers[0].amountPerUnit`, and when the subscription has no meter item the
   configured price is used. Offer overage for a kind only when its meter
   item is present with exactly one tier, `upTo` null, `amount` zero and
   `amountPerUnit` above zero. Otherwise leave that kind out of `overage`
   (the feature then pauses and bills nothing).
3. `billing.js`, `entitlement()`: `pendingHandle = sub.pendingUpdate?.items?.[0]?.handle`
   reads the first item, which may be a meter. Use the first item whose
   handle maps to a tier, as `planCharge` already does.
4. `billing.js`, comment above `tieredSubscription`: the link names the
   2026-07 page. The 2026-10 page is identical in fields:
   `https://shopify.dev/docs/api/partner/2026-10/active-subscription`.
5. `billing.js`, `planCharge()`: the guide now states that a discount created
   from the Dev Dashboard applies "starting on the next billing cycle". That
   may settle the "remaining cycles include the current one?" doubt for which
   the function shows no amount today. Not needed for correctness.

## Documentation check (2026-12-26)

Confirmed unchanged against the code:

- Partner API `activeSubscription(appId:, shopId:)` on version 2026-10:
  every field both queries in `billing.js` select exists there
  (`entitlement.test.mjs` now holds the documented field list). The 2026-07
  page the fields were first taken from differs only in formatting.
- `price.active` exists, on the `Price` interface (the handoff said it was
  undefined). `currency` is on the interface too; `amount` only on
  `FlatRatePrice`; `tiers`, `tiersMode` only on `TieredPrice`.
- Trial: `trialEndsAt` set and `currentBillingCycle` null during a trial,
  the reverse afterwards. There is no `trialDays` on the Partner API (that is
  the Admin API's `AppSubscription`, which Shopify says not to gate on).
- `pendingUpdate { billingPeriod items { handle price } }`, null when nothing
  is scheduled. Downgrades wait for the cycle end; upgrades take effect at
  once with a new billing cycle.
- A usage meter appears as a subscription item ("the plan or event handle")
  with a `TieredPrice` and `usage { quantity cost { amount currencyCode } }`.
- App Events: `POST https://api.shopify.com/app/2026-10/events`; token from
  `POST https://api.shopify.com/auth/access_token` with client credentials;
  body `shop_id`, `event_handle`, `timestamp`, `idempotency_key` (at most 64
  characters; ours are 51), `attributes.value`; 202 = received, not billed;
  400 and 403 final; 401, 409, 429 and 5xx retried; billing idempotency is
  permanent. Usage caps are not supported by Shopify, so the cap is the
  app's. The tutorials still use `/app/unstable/events`.
- Usage is not billed during a trial, and only when the event's timestamp is
  inside the current billing cycle. The code already refused both.

Corrected:

- `events.js`: a 202 whose body says `success: false` is now retried with the
  same key instead of being recorded as accepted.
- Test fakes: `PriceTier.amount` is a non-null decimal (was `null`), meter
  items carry `discount`, and the reference's own example response is a test.
- `index.js`: Shopify bills an event on the plan the store has when the event
  is processed, so every worker pass now reads the plan again before it
  sends, and sends a charge only when that read shows the same cycle, no trial
  and a price not above the recorded one.
- `meter.js`: a yearly cycle is no longer used as the metering period.

Not settled by the documentation (the code is tolerant in the safe direction,
and section 2 asks the tester to record the answer):

- Whether meter items are listed before any usage, and how included units or
  several tiers appear. Safe direction: a unit price of zero or a price above
  the accepted one bills nothing.
- How a no-charge dev-store subscription reports its prices.
- Whether a free plan has a billing cycle. Without one: UTC calendar month.
- Whether `price.active` can be false on a live subscription in practice.
- Asynchronous billing results are visible only in the Dev Dashboard. The app
  cannot reconcile them; it shows Shopify's reported usage beside its own.
