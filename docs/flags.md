# Environment flags

Every environment variable the server reads, what it does, whether it is safe
to turn on in production, and the value we recommend for production.

Rules that hold for all of them:

- A feature flag is on only when its value is exactly `1`. Unset, empty, `0`,
  `true` and anything else mean off. Nothing is on by default.
- Flags are read at start. Changing one needs a restart (a redeploy on Railway).
- Turning a flag off never deletes data. Retention and erasure keep running for
  data written while it was on.
- Each flag is tested for the on case and the off case. The production cases for
  the flags in section 1 are in `enable.test.mjs`.

"Recommended" means the value for the production service once the item in the
"Before turning on" column is done. Nothing in this file changes a default.

## 1. Feature flags for finished features

These were limited to the pilot. With one exception, each now works for any
production shop when set to `1`. The exception is `LAUNCH_SCHEDULER`: its flag
and agreement limits are lifted, but a merchant still cannot schedule a launch
without an operator. See "Still limited in production" below.

| Flag                    | What it enables                                                                                                                                   | Who can use it                                                                                                                                   | Safe in production                                                          | Recommended | Before turning on                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAMPAIGN_TOOLS`        | Selling-window end cutoff (`scheduleEnd`), batch drafts from a file, draft history and restore, duplicate draft, draft targeting, catalog export  | Staff with product write access. Catalog export: owner, with an active plan                                                                      | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `LAUNCH_SCHEDULER`      | Timed launch: publish a saved draft at a chosen time                                                                                              | Store owner with product write access                                                                                                            | Not self-serve yet. Safe, but each product needs an operator channel review | unset       | Channel reviews replaced by a check the merchant can complete (workstream CHN). Then also `PLACEMENT_URL` and `PLACEMENT_TOKEN`, because a launch re-checks the storefront before publishing |
| `ENABLE_ORDER_EXPORTS`  | CSV downloads of order report data and of waitlist signups                                                                                        | Store owner with order read access                                                                                                               | Yes                                                                         | `1`         | The app has `read_orders`                                                                                                                                                                    |
| `ENABLE_DEMAND_PLANNER` | Demand planner view in the order report                                                                                                           | Store owner with order read access                                                                                                               | Yes                                                                         | `1`         | The app has `read_orders`                                                                                                                                                                    |
| `MAIL_TEMPLATES`        | Email template editor for restock and delay emails, and sending with the published design                                                         | Store owner. Delay template also needs order read access                                                                                         | Yes                                                                         | `1`         | Nothing. With it off, the built-in wording is sent                                                                                                                                           |
| `ORDER_TAGS`            | Tags paid preorder orders in Shopify, from the `orders/paid` webhook                                                                              | Owner with order read access to view. Turning it on also needs product write and order write access and an active plan                           | Yes                                                                         | `1`         | The app has `write_orders` and is subscribed to `orders/paid`. Production tags real orders only. Every other environment tags test orders only                                               |
| `DASHBOARD_TOOLS`       | Dashboard card layout and setup tour preferences (including the setup language), inventory by location, product structure check, inventory signal | Preferences: any staff. The reports: owner with product write access                                                                             | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `INBOUND_PLANNING`      | Inbound shipment planning: expected deliveries, receiving, export                                                                                 | Owner with product write access                                                                                                                  | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `INVENTORY_RULES`       | Low-stock rules and the stock observations they use                                                                                               | Staff with product write access. Some steps owner only                                                                                           | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `REQUESTED_UNITS`       | Shoppers can say how many units they want when they sign up for a restock alert (1 to 10). Shown in the demand list. It reserves nothing          | Every shop. The theme block setting ("Ask how many units shoppers want") shows or hides the field. It is not a server switch: see the note below | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `REQUESTED_UNITS_SHOP`  | The same, for one named shop only (`name.myshopify.com`). For a staged rollout. Ignored when `REQUESTED_UNITS=1`                                  | That one shop                                                                                                                                    | Yes                                                                         | unset       | Nothing                                                                                                                                                                                      |
| `TASK_LIST`             | The home-screen task list: what needs attention, in order (`features/tasklist/`)                                                                  | Every staff member. Each sees only the tasks their role can act on                                                                               | Yes. It reads the dashboard's existing data and stores nothing              | `1`         | Nothing                                                                                                                                                                                      |

Feature modules under `features/<name>/` each declare one flag in their
`index.js` (`flag:`). They are listed in section 7, and section 8 says which
of them can be turned on before their dev-store check.

`REQUESTED_UNITS` has no per-shop switch on the server. With the flag on, a
signup request that carries `requestedUnits` (1 to 10) is accepted for every
shop, whether or not that shop's block shows the field. A shopper who posts
the field by hand can therefore raise the demand figure of a store that
never asked for it, by at most 10 units per signup. Nothing is reserved or
sold because of it. `docs/verification/SHARED-EDITS-session-6.md` (E1) has
the fix.

### What was pilot-only, and what changed

- **Requested units** were accepted only when `NODE_ENV` was `test` or
  `staging` and only for the one shop in `REQUESTED_UNITS_SHOP`. Both limits are
  gone. `REQUESTED_UNITS=1` serves every shop in every environment.
- **Timed launch and order tags** needed a merchant agreement gate to exist,
  because each record is bound to the terms the merchant accepted. They work
  for any shop under in-app acceptance (`ACCEPTANCE_MODE=live`). A deployment
  with no gate at all now binds those records to a fixed marker instead of
  refusing. If a gate is added later, existing launches and tag rules stop
  until the merchant accepts and sets them up again, exactly as they do when
  the terms change.
- **The other flags** had no shop or environment limit. They were only never
  exercised in a production configuration. They now are, in `enable.test.mjs`.

### Still limited in production: channel reviews

`PILOT_CHANNEL_REVIEWS` is not a feature flag, but it limits two features above
and ordinary publishing. In staging and production, publishing an offer and
scheduling a timed launch are refused with `channel_review_required` unless the
operator has recorded a current review for that exact product in this variable.
A merchant cannot record one. Until that control is replaced by something a
merchant can complete (workstream CHN), a production shop can draft, schedule a
selling-window end, collect signups and send alerts on its own, but each
product needs an operator review before its first preorder goes live.

For `LAUNCH_SCHEDULER` this means the feature is **not self-serve**. With the
flag on, the owner of any production shop reaches the scheduler, can cancel a
queued launch and the worker runs due launches. Previewing or approving a
launch is refused with `channel_review_required` until the operator has
recorded a review of that product that lasts through the launch time, and the
worker checks it again before publishing. Parity row 9 is therefore partly
done: the selling-window end (`CAMPAIGN_TOOLS`) is complete, the timed launch
is not. Keep `LAUNCH_SCHEDULER` unset for general availability. Turn it on only
for shops the operator reviews by hand, or once CHN has replaced the review.
`enable.test.mjs` pins this limit, so the test fails and points here when the
review is replaced.

## 2. Access and rollout switches

| Variable                    | What it does                                                                                                                                                                                                                              | Safe in production                                         | Recommended                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| `NODE_ENV`                  | `production`, `staging` or anything else (development and tests). Production requires complete configuration and sends mail to real buyers. Staging serves only the QA shop `themelizard.myshopify.com` and sends mail only to `QA_INBOX` | Required                                                   | `production`                                        |
| `MERCHANT_ACCESS`           | In production the server refuses to start unless this is `enabled`. The production gate (`production/gate.mjs`) serves a closed page instead                                                                                              | Yes, after App Store approval                              | `enabled` only after review approval                |
| `ACCEPTANCE_MODE`           | Merchant terms accepted inside the app. `live` in production (any shop, owner accepts once per revision). `test` in staging (QA shop only). Cannot be combined with `SIGNUDOC_MODE`                                                       | Yes                                                        | `live`                                              |
| `APPROVED_AGREEMENT_SHA256` | The revision of the merchant documents the owner approved. Start fails if the documents in `agreement.js` no longer match it                                                                                                              | Required with `ACCEPTANCE_MODE=live`                       | The current revision from `acceptanceReview()`      |
| `BETA_PLAN`                 | Handle of the pricing plan a shop must hold. Required in production. Unset outside production means unmetered development                                                                                                                 | Required                                                   | The live plan handle (`free`). Never `shopify-test` |
| `PILOT_CHANNEL_REVIEWS`     | JSON list of operator-recorded channel reviews, one per product. See the note above                                                                                                                                                       | Yes. An empty or missing list means no product can go live | The current reviews, until CHN replaces it          |
| `SCOPES`                    | Comma-separated access scopes handed to the Shopify client. The installed scopes come from the app configuration, not from this                                                                                                           | Yes                                                        | Match `shopify.app.toml`                            |

## 3. Required configuration (not switches)

| Variable                                                                        | What it is                                                                                                                                                                         | Recommended                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `APP_URL`                                                                       | Public HTTPS origin of the app, no path. `SHOPIFY_APP_URL` overrides it when the Shopify CLI sets it                                                                               | `https://app.prestockit.com`                                    |
| `SHOPIFY_APP_URL`                                                               | Set by the Shopify CLI in development. The production gate refuses to start with it set                                                                                            | unset                                                           |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`                                         | App credentials. Secret                                                                                                                                                            | From the Partner Dashboard                                      |
| `DATA_KEY`                                                                      | Base64 32-byte key that seals tokens and buyer data at rest. Secret. Losing it loses the data                                                                                      | Generated once, backed up separately                            |
| `DB_PATH`                                                                       | SQLite file. Defaults to `app.db`                                                                                                                                                  | `/data/app.db` on the volume                                    |
| `PORT`                                                                          | Listening port. Defaults to 3000                                                                                                                                                   | Set by the host                                                 |
| `RESEND_API_KEY`, `MAIL_FROM`                                                   | Email provider key and sender. Required in production. Without them shoppers cannot sign up for alerts                                                                             | Verified sending domain                                         |
| `RESEND_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SOURCE`, `RESEND_WEBHOOK_SENDER`       | Delivery callbacks from Resend, so the app can show delivered versus accepted. All three must be valid and the sender must equal the `MAIL_FROM` address, or callbacks are ignored | Set all three. `RESEND_WEBHOOK_SOURCE=isolated-production-team` |
| `PARTNER_ID`, `PARTNER_TOKEN`, `APP_ID`, `APP_HANDLE`                           | Partner API access used to verify a shop's plan. Required in production. `PARTNER_TOKEN` is secret                                                                                 | From the Partner Dashboard                                      |
| `PLACEMENT_URL`, `PLACEMENT_TOKEN`                                              | The storefront inspector that checks the Preorder block is live before a publish or a timed launch. HTTPS only, token of 32 characters or more. Secret                             | Set both                                                        |
| `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_SERVICE_NAME`, `RAILWAY_VOLUME_MOUNT_PATH` | Set by Railway. The production gate checks them so the production image cannot start anywhere else                                                                                 | Set by the platform                                             |

## 4. Merchant agreement by signed document (pilot)

Used only when `ACCEPTANCE_MODE` is unset. Finish-plan 3.4 recommends in-app
acceptance for App Store installs and keeping these for the pilot store only.

| Variable                                                                                                          | What it does                                                                                                                                         | Recommended                       |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `SIGNUDOC_MODE`                                                                                                   | `approved` in production, `qa` against a local signer in development, `delivery-test` in staging for the delivery rehearsal                          | unset when `ACCEPTANCE_MODE=live` |
| `SIGNUDOC_SHOPS`                                                                                                  | Production only: JSON map of shop to its approved document (`pdf`, `sha256`, `page`, `version`). A shop that is not listed cannot use the app at all | unset when `ACCEPTANCE_MODE=live` |
| `SIGNUDOC_URL`, `SIGNUDOC_API_KEY`, `SIGNUDOC_OPERATOR_EMAIL`, `SIGNUDOC_OPERATOR_NAME`, `SIGNUDOC_PERMITTED_USE` | Signing service address, key (secret), countersigner and the confirmation that the service may be used for this purpose                              | unset when `ACCEPTANCE_MODE=live` |
| `SIGNUDOC_PDF`, `SIGNUDOC_SHA256`, `SIGNUDOC_PAGE`, `SIGNUDOC_VERSION`                                            | The single document used outside production                                                                                                          | unset                             |

## 5. QA and development only. Never set in production

| Variable                | What it does                                                                              | In production                     |
| ----------------------- | ----------------------------------------------------------------------------------------- | --------------------------------- |
| `LOCAL_QA_INBOX`        | `1` keeps mail in a local inbox instead of sending it. Development only                   | Start fails if it is `1`          |
| `QA_INBOX`              | The only address that receives mail outside production                                    | Ignored for delivery. Leave unset |
| `DELAY_QA_ALIAS`        | A second address accepted for delay emails outside production                             | Ignored. Leave unset              |
| `MAIL_QA_TESTS`         | `1` allows template test sends, on staging for the QA shop only                           | No effect. Leave unset            |
| `PLACEMENT_RELAY_TOKEN` | Staging only: placement checks are relayed to a worker instead of calling `PLACEMENT_URL` | No effect. Leave unset            |

## 6. Recommended production set for launch

```
NODE_ENV=production
ACCEPTANCE_MODE=live
APPROVED_AGREEMENT_SHA256=<current revision>
BETA_PLAN=free
CAMPAIGN_TOOLS=1
ENABLE_ORDER_EXPORTS=1
ENABLE_DEMAND_PLANNER=1
MAIL_TEMPLATES=1
ORDER_TAGS=1
DASHBOARD_TOOLS=1
INBOUND_PLANNING=1
INVENTORY_RULES=1
REQUESTED_UNITS=1
TASK_LIST=1
MERCHANT_ACCESS=enabled        # only after App Store approval
```

`LAUNCH_SCHEDULER` is left out on purpose: a merchant cannot complete a timed
launch without an operator channel review (section 1).

Turn the feature flags on one at a time on staging first. Each is independent:
none needs another to be on, except that the setup-language choice used by the
task list is saved by `DASHBOARD_TOOLS` (without it the task list follows the
browser language).

## 7. Feature modules (`features/<name>/`)

One flag per module, all off unless set to exactly `1`. With a flag off the module has no
actions, routes, webhooks, worker step or panel. Its tables still exist and its erasure
and retention still run. None of these has been run against a real store, so each stays
off until its own dev-store check in the team hand-over has passed.

"Plan" is the lowest plan on which the module does anything (`features/plans/gates.js`).
It only matters with `FEATURE_PLANS=1`. Scopes and topics are in addition to the ones the
app always has, and are listed per feature in `shopify.app.example.toml`.

| Flag                      | What it enables                                                                                    | Plan                              | Extra scopes                                                                         | Webhook topics it handles                                                                                 | Also needs                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEATURE_CANCELLATION`    | Buyer self-cancellation with refund, from the email link and the order status page (5.4.8)         | Free                              | `read_customers` for the order status block                                          | `orders/cancelled`, `orders/edited`, `refunds/create`                                                     | `extensions/prestockit-account` deployed with its app URL and network access. Optional `CANCELLATION_POLL_MS`                                                   |
| `FEATURE_ORDER_MAIL`      | Preorder confirmation email with the cancellation link (5.4.9)                                     | Free                              | none                                                                                 | `orders/paid`                                                                                             | `FEATURE_CANCELLATION=1` for the link                                                                                                                           |
| `FEATURE_PLANS`           | Plan tiers, usage metering, limits, overage and the tier gates                                     | Free                              | none (`read_orders`)                                                                 | `orders/create`, `orders/paid`                                                                            | Plans and meters in Shopify App Pricing. Optional `PLAN_TIERS`, `BETA_TIER`, `APP_EVENTS_VERSION`                                                               |
| `FEATURE_QUANTITY_CAPS`   | Preorder quantity cap, per-order limit, presale from stock                                         | Free                              | none                                                                                 | `orders/create`, `orders/cancelled`, `orders/edited`, `refunds/create`                                    | `extensions/prestockit-cap-guard` built and activated, then `QUANTITY_CAPS_CHECKOUT_RULE=1`                                                                     |
| `FEATURE_DEPOSITS`        | Deposits, promotions, balance collection and retry                                                 | Free, deposits Lite               | `write_payment_mandate`, `read_payment_mandate`, `read_customer_payment_methods`     | `orders/create`, `orders/paid`, `orders/cancelled`, `orders/fulfilled`, `orders/edited`, `refunds/create` | `DEPOSITS_STOREFRONT=1` only once the Preorder block can sell a deposit plan                                                                                    |
| `FEATURE_SIGNUP`          | Two-step signup confirmation, marketing consent, first name, rejoin link, save as Shopify customer | Free, options Lite                | `read_customers`, `write_customers`                                                  | none                                                                                                      | Protected customer data: email and name                                                                                                                         |
| `FEATURE_ALERT_TRIGGERS`  | Follow-up reminders, location restriction, timed groups, first publication, any-option waitlist    | Free, Lite, Pro                   | optional `read_locations`                                                            | `orders/create`, `orders/paid`                                                                            | The waitlist theme block deployed                                                                                                                               |
| `FEATURE_SENDER`          | Merchant reply-to, sender name and sending domain                                                  | Free, domain Lite                 | none                                                                                 | none                                                                                                      | `RESEND_DOMAINS_KEY` (full-access Resend key)                                                                                                                   |
| `FEATURE_HTML_TEMPLATES`  | Merchant HTML email templates                                                                      | Pro                               | none                                                                                 | none                                                                                                      | `MAIL_TEMPLATES=1`                                                                                                                                              |
| `FEATURE_I18N`            | 24 buyer languages and Translate & Adapt for email wording                                         | Free, Adapt Lite                  | `read_locales`, `read_translations`                                                  | none                                                                                                      | `MAIL_TEMPLATES=1` for the Translate & Adapt path                                                                                                               |
| `FEATURE_FULFILLMENT`     | Hold, release, split and reschedule fulfillment orders, in bulk                                    | Lite                              | `write_merchant_managed_fulfillment_orders`                                          | none                                                                                                      | Staff need Shopify's fulfil permission                                                                                                                          |
| `FEATURE_CATALOG_RULES`   | Catalog-scale drafts by tag, vendor, type, CSV, collection or whole catalog                        | Free, collection and catalog Lite | none                                                                                 | none                                                                                                      | `CAMPAIGN_TOOLS=1`                                                                                                                                              |
| `FEATURE_CHANNELS`        | Sales channel check, B2B draft orders, POS alert signup and preorder link                          | Free                              | `read_publications`, `write_draft_orders`, `read_draft_orders`, a company read scope | none                                                                                                      | `extensions/prestockit-pos` deployed with its app URL                                                                                                           |
| `FEATURE_FLOW`            | Shopify Flow triggers and actions, and Flow as the restock delivery channel                        | Free, delivery Lite               | none                                                                                 | `orders/create`, `orders/paid`, `orders/cancelled`                                                        | The `extensions/flow-*` extensions deployed                                                                                                                     |
| `FEATURE_KLAVIYO`         | Klaviyo list sync and flow events. With `KLAVIYO_DELIVERY=1` also Klaviyo as the sending channel   | Lite, delivery Pro                | none (`read_orders`)                                                                 | `orders/paid`, `orders/cancelled`, `fulfillment_orders/rescheduled`                                       | `FEATURE_SIGNUP=1` for consent. Optional `KLAVIYO_REVISION`                                                                                                     |
| `FEATURE_OMNISEND`        | Omnisend contact sync                                                                              | Lite                              | none                                                                                 | none                                                                                                      | `FEATURE_SIGNUP=1` for consent. Optional `OMNISEND_VERSION`                                                                                                     |
| `FEATURE_MAILCHIMP`       | Mailchimp audience sync                                                                            | Lite                              | none                                                                                 | none                                                                                                      | `FEATURE_SIGNUP=1` for consent                                                                                                                                  |
| `FEATURE_SMS`             | Restock alerts and order confirmations by text message                                             | Lite, own link domain Pro         | `read_customers`                                                                     | `orders/paid`                                                                                             | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`. Staging: `SMS_QA_PHONE`. Optional `SMS_PRICES`, `SMS_HELP_CONTACT`, `SMS_HELP_REPLY` |
| `FEATURE_ASSIST`          | AI-assisted drafts of offer wording                                                                | Lite                              | none                                                                                 | none                                                                                                      | `ANTHROPIC_API_KEY`. Optional `ASSIST_MODEL`, `ASSIST_EFFORT`, `ASSIST_TIMEOUT_MS`, `ASSIST_HOURLY_LIMIT`, `ASSIST_DAILY_LIMIT`, `ASSIST_FALLBACKS`             |
| `FEATURE_DIGESTS`         | Weekly and monthly summary emails to the owner                                                     | Free                              | none (`read_orders`)                                                                 | none                                                                                                      | Nothing                                                                                                                                                         |
| `FEATURE_ATTRIBUTION`     | Orders attributed to restock alerts                                                                | Free                              | none                                                                                 | `orders/paid`, `orders/cancelled`                                                                         | Protected customer data: email in the order webhook                                                                                                             |
| `FEATURE_WAITLIST_IMPORT` | Import a waiting list from a CSV                                                                   | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                         |
| `FEATURE_SUBSCRIBERS`     | Owner edits subscriber records                                                                     | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                         |
| `FEATURE_PUBLIC_API`      | Public REST API with keys, for custom storefronts                                                  | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                         |
| `FEATURE_METAFIELDS`      | Offer state written to app-owned metafields                                                        | Free                              | none                                                                                 | none                                                                                                      | `APP_ID`                                                                                                                                                        |
| `FEATURE_SUPPORT`         | Help and repair panel, support tickets by email, chat loader                                       | Free                              | none                                                                                 | none                                                                                                      | `SUPPORT_EMAIL`. Optional `SUPPORT_CHAT_SCRIPT_URL`                                                                                                             |
| `FEATURE_MILESTONES`      | First-success milestones and the review prompt                                                     | Free                              | none (`read_orders`)                                                                 | none                                                                                                      | Optional `MILESTONES_REVIEW_COOLDOWN_DAYS`. `FEATURE_ATTRIBUTION=1` for the recovered-sale milestone                                                            |
| `FEATURE_SWITCH`          | Switching checklist and plan comparison                                                            | Free                              | none                                                                                 | none                                                                                                      | `SWITCH_PLANS`. Optional `SWITCH_COMPETITOR_PLANS`                                                                                                              |

`TASK_LIST` (section 1) is the flag of `features/tasklist/`.

Switches that only work together:

- `FEATURE_CANCELLATION` and `FEATURE_ORDER_MAIL`. The storefront, help and merchant terms
  promise a cancel link in the confirmation email and on the order status page. Turn both
  on before production opens, and subscribe their four webhook topics.
- `KLAVIYO_DELIVERY=1` lets a merchant choose Klaviyo as the sending channel. The mailers
  are wired to it, so it can be set once a Klaviyo flow per metric has been tested.
- The marketing integrations sync nobody without `FEATURE_SIGNUP=1` and the merchant's
  "ask for marketing consent" option.

## 8. What can be turned on before dev-store verification

Section 7 says no module has run against a real store. This table says what
turning each one on can do before that check has passed, so the owner can
decide which to enable first. It was written by reading each module's code
on 2026-12-26: which Shopify mutations it sends, whether it contacts buyers,
whether it opens public or storefront routes, and which outside service it
calls. "Yes" means the worst case of a fault is a wrong or missing panel for
the merchant. "No" means a fault can reach a buyer, an order, money or
another company's system.

The check for each module is in `docs/verification/<feature>.md` where a
hardening session wrote one, and otherwise in `docs/handoff/<team>.md`.

| Flag                      | Safe before its check | What it does to a real store when on                                                                                                                                      | Needs first                                                                                        |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `TASK_LIST`               | Yes                   | Nothing. Draws a list in the browser from data the dashboard already has. No table, action or request                                                                     | Nothing. `DASHBOARD_TOOLS=1` only for the saved language                                           |
| `FEATURE_SWITCH`          | Yes                   | Nothing in Shopify. Saves the merchant's own checklist ticks. Compares prices from configuration                                                                          | `SWITCH_PLANS`, or the comparison shows no price of ours                                           |
| `FEATURE_SUPPORT`         | Yes                   | Sends email to `SUPPORT_EMAIL` only, after the owner has read the exact text. Reads status codes and counts. Loads a chat script only if `SUPPORT_CHAT_SCRIPT_URL` is set | `SUPPORT_EMAIL`. Leave `SUPPORT_CHAT_SCRIPT_URL` unset until a provider is chosen and tested       |
| `FEATURE_MILESTONES`      | Yes, on a dev store   | Reads up to 75 orders an hour per shop until the first preorder is found. Opens Shopify's own review prompt for the owner                                                 | `read_orders`. On a development store Shopify's prompt ignores its limits, so check it there first |
| `FEATURE_DIGESTS`         | Yes                   | Emails a weekly or monthly summary to the store owner. No buyer is contacted                                                                                              | `read_orders`                                                                                      |
| `FEATURE_SUBSCRIBERS`     | Yes                   | The owner edits waiting-list records held by the app. No Shopify write                                                                                                    | Nothing                                                                                            |
| `FEATURE_ATTRIBUTION`     | Yes                   | Reads `orders/paid` and `orders/cancelled` to match orders to alerts. Writes nothing to Shopify                                                                           | The two topics subscribed. Protected customer data approved for the order email                    |
| `FEATURE_CATALOG_RULES`   | Yes                   | Creates drafts in bulk. A draft is not live until the merchant publishes it                                                                                               | `CAMPAIGN_TOOLS=1`                                                                                 |
| `FEATURE_ASSIST`          | Yes, with a cost      | Sends product details to the Anthropic API to draft wording. Costs money per request. Nothing is published without the merchant                                           | `ANTHROPIC_API_KEY`, and the daily and hourly limits set                                           |
| `FEATURE_WAITLIST_IMPORT` | No                    | Imported addresses receive real restock emails later. A wrong import mails people who did not ask this store                                                              | The import run once on a dev store with the QA inbox                                               |
| `FEATURE_PLANS`           | No                    | Meters usage, and at a plan limit stops offering new preorders and signups on the storefront. Can create usage charges                                                    | Plans and meters created in Shopify App Pricing, and `PLAN_TIERS` matching them                    |
| `FEATURE_CANCELLATION`    | No                    | Cancels and edits orders and creates refunds when a buyer asks                                                                                                            | Its dev-store check, `extensions/prestockit-account` deployed, its three topics                    |
| `FEATURE_ORDER_MAIL`      | No                    | Emails every buyer of a preorder                                                                                                                                          | `FEATURE_CANCELLATION=1`, `orders/paid`                                                            |
| `FEATURE_DEPOSITS`        | No                    | Changes selling plans and charges buyers' saved payment methods for the balance                                                                                           | Three payment scopes that need Shopify's approval                                                  |
| `FEATURE_QUANTITY_CAPS`   | No                    | Writes metafields and pauses offers at a cap. Without the checkout Function one order can exceed the cap                                                                  | `extensions/prestockit-cap-guard` built and activated                                              |
| `FEATURE_FULFILLMENT`     | No                    | Holds, releases, splits and reschedules fulfillment orders                                                                                                                | `write_merchant_managed_fulfillment_orders`                                                        |
| `FEATURE_SIGNUP`          | No                    | Changes the storefront signup, emails a confirmation link, creates Shopify customers and sets marketing consent                                                           | `read_customers`, `write_customers`, protected customer data                                       |
| `FEATURE_ALERT_TRIGGERS`  | No                    | Sends follow-up reminder emails to buyers and changes when alerts go out                                                                                                  | The waitlist block deployed                                                                        |
| `FEATURE_SENDER`          | No                    | Changes the From and Reply-To of every email and registers sending domains at Resend                                                                                      | `RESEND_DOMAINS_KEY`                                                                               |
| `FEATURE_HTML_TEMPLATES`  | No                    | Buyer emails are sent with merchant-written HTML                                                                                                                          | `MAIL_TEMPLATES=1`                                                                                 |
| `FEATURE_I18N`            | No                    | Widens the storefront and email languages to 24 and writes translations to Shopify                                                                                        | `read_locales`, `read_translations`                                                                |
| `FEATURE_CHANNELS`        | No                    | Creates draft orders for B2B buyers and answers the POS extension                                                                                                         | Its scopes, `extensions/prestockit-pos` deployed                                                   |
| `FEATURE_FLOW`            | No                    | Starts merchants' Flow workflows and lets Flow add subscribers, pause offers and release alerts. Can become the delivery channel                                          | All `extensions/flow-*` deployed, an HTTPS `application_url`                                       |
| `FEATURE_KLAVIYO`         | No                    | Sends buyer email addresses and events to the merchant's Klaviyo account                                                                                                  | `FEATURE_SIGNUP=1`                                                                                 |
| `FEATURE_OMNISEND`        | No                    | Sends buyer contacts to the merchant's Omnisend account                                                                                                                   | `FEATURE_SIGNUP=1`                                                                                 |
| `FEATURE_MAILCHIMP`       | No                    | Sends buyer contacts to the merchant's Mailchimp audience                                                                                                                 | `FEATURE_SIGNUP=1`                                                                                 |
| `FEATURE_SMS`             | No                    | Sends text messages to buyers through Twilio, at a cost per message                                                                                                       | The Twilio variables, `read_customers`                                                             |
| `FEATURE_PUBLIC_API`      | No                    | Opens unauthenticated routes that accept API keys                                                                                                                         | Its dev-store check                                                                                |
| `FEATURE_METAFIELDS`      | No                    | Creates metafield definitions and writes offer state to products                                                                                                          | `APP_ID`                                                                                           |

All 28 `FEATURE_*` flags and `TASK_LIST` were also started together from a
copy of each Docker image: the server boots and `/health` answers
(`docs/verification/builds.md`, section 5). That proves they load side by
side. It proves nothing about what each does on a store.
