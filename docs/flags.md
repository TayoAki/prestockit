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

## 0. Required in production by this release

This release changes the merchant documents (`agreement.js`), the dashboard
guide, the help page, the Preorder theme block and all theme locales: they now
say that the buyer cancels a preorder alone, with a "Manage or cancel your
preorder" link in the confirmation email and on the order status page. None of
that text is behind a flag. So that production never promises a link that does
not exist:

- With `NODE_ENV=production` the server **does not start** unless both
  `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1` are set. The error is
  "Buyer self-cancellation is required: set FEATURE_CANCELLATION=1 and
  FEATURE_ORDER_MAIL=1". Staging and development start without them.
- The document revision changed, so `APPROVED_AGREEMENT_SHA256` must be set to
  the new revision in the same deployment (section 3). With the old value the
  server does not start either.
- After the deployment every installed shop must accept the new documents.
  Until a shop's owner does, its storefront block and alert signup are off and
  its emails are skipped.
- Do this release only after the dev-store proof of cancellation
  (`verification.md` sections 1 to 3) and the owner tasks for the two features
  (`owner-tasks.md` section 1). Deploy the server before the theme extension.

These two are the only flags a production start requires. Every other flag
stays off until set.

## 1. Feature flags for finished features

These were limited to the pilot. With one exception, each now works for any
production shop when set to `1`. The exception is `LAUNCH_SCHEDULER`: its flag
and agreement limits are lifted, but a merchant still cannot schedule a launch
without an operator. See "Still limited in production" below.

| Flag                    | What it enables                                                                                                                                   | Who can use it                                                                                                         | Safe in production                                                          | Recommended | Before turning on                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAMPAIGN_TOOLS`        | Selling-window end cutoff (`scheduleEnd`), batch drafts from a file, draft history and restore, duplicate draft, draft targeting, catalog export  | Staff with product write access. Catalog export: owner, with an active plan                                            | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `LAUNCH_SCHEDULER`      | Timed launch: publish a saved draft at a chosen time                                                                                              | Store owner with product write access                                                                                  | Not self-serve yet. Safe, but each product needs an operator channel review | unset       | Channel reviews replaced by a check the merchant can complete (workstream CHN). Then also `PLACEMENT_URL` and `PLACEMENT_TOKEN`, because a launch re-checks the storefront before publishing |
| `ENABLE_ORDER_EXPORTS`  | CSV downloads of order report data and of waitlist signups                                                                                        | Store owner with order read access                                                                                     | Yes                                                                         | `1`         | The app has `read_orders`                                                                                                                                                                    |
| `ENABLE_DEMAND_PLANNER` | Demand planner view in the order report                                                                                                           | Store owner with order read access                                                                                     | Yes                                                                         | `1`         | The app has `read_orders`                                                                                                                                                                    |
| `MAIL_TEMPLATES`        | Email template editor for restock and delay emails, and sending with the published design                                                         | Store owner. Delay template also needs order read access                                                               | Yes                                                                         | `1`         | Nothing. With it off, the built-in wording is sent                                                                                                                                           |
| `ORDER_TAGS`            | Tags paid preorder orders in Shopify, from the `orders/paid` webhook                                                                              | Owner with order read access to view. Turning it on also needs product write and order write access and an active plan | Yes                                                                         | `1`         | The app has `write_orders` and is subscribed to `orders/paid`. Production tags real orders only. Every other environment tags test orders only                                               |
| `DASHBOARD_TOOLS`       | Dashboard card layout and setup tour preferences (including the setup language), inventory by location, product structure check, inventory signal | Preferences: any staff. The reports: owner with product write access                                                   | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `INBOUND_PLANNING`      | Inbound shipment planning: expected deliveries, receiving, export                                                                                 | Owner with product write access                                                                                        | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `INVENTORY_RULES`       | Low-stock rules and the stock observations they use                                                                                               | Staff with product write access. Some steps owner only                                                                 | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `REQUESTED_UNITS`       | Shoppers can say how many units they want when they sign up for a restock alert (1 to 10). Shown in the demand list. It reserves nothing          | Every shop. The merchant turns the field on in the theme block ("Ask how many units shoppers want")                    | Yes                                                                         | `1`         | Nothing                                                                                                                                                                                      |
| `REQUESTED_UNITS_SHOP`  | The same, for one named shop only (`name.myshopify.com`). For a staged rollout. Ignored when `REQUESTED_UNITS=1`                                  | That one shop                                                                                                          | Yes                                                                         | unset       | Nothing                                                                                                                                                                                      |
| `TASK_LIST`             | The home-screen task list: what needs attention, in order (`features/tasklist/`)                                                                  | Every staff member. Each sees only the tasks their role can act on                                                     | Yes. It reads the dashboard's existing data and stores nothing              | `1`         | Nothing                                                                                                                                                                                      |

Feature modules under `features/<name>/` each declare one flag in their
`index.js` (`flag:`). The integrator adds them to this table as they merge.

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
FEATURE_CANCELLATION=1         # required, section 0
FEATURE_ORDER_MAIL=1           # required, section 0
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

| Flag                       | What it enables                                                                                                                                   | Plan                              | Extra scopes                                                                         | Webhook topics it handles                                                                                 | Also needs                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEATURE_CANCELLATION`     | Buyer self-cancellation with refund, from the email link and the order status page (5.4.8)                                                        | Free                              | `read_customers` for the order status block                                          | `orders/cancelled`, `orders/edited`, `refunds/create`                                                     | `extensions/prestockit-account` deployed with its app URL and network access. Optional `CANCELLATION_POLL_MS`                                                                                      |
| `FEATURE_ORDER_MAIL`       | Preorder confirmation email with the cancellation link (5.4.9)                                                                                    | Free                              | none                                                                                 | `orders/paid`                                                                                             | `FEATURE_CANCELLATION=1` for the link                                                                                                                                                              |
| `FEATURE_PLANS`            | Plan tiers, usage metering, limits, overage and the tier gates                                                                                    | Free                              | none (`read_orders`)                                                                 | `orders/create`, `orders/paid`                                                                            | Plans and meters in Shopify App Pricing. Optional `PLAN_TIERS`, `BETA_TIER`, `APP_EVENTS_VERSION`                                                                                                  |
| `FEATURE_QUANTITY_CAPS`    | Preorder quantity cap, per-order limit, presale from stock                                                                                        | Free                              | none                                                                                 | `orders/create`, `orders/cancelled`, `orders/edited`, `refunds/create`                                    | `extensions/prestockit-cap-guard` built and activated, then `QUANTITY_CAPS_CHECKOUT_RULE=1`                                                                                                        |
| `FEATURE_DEPOSITS`         | Deposits, promotions, balance collection and retry                                                                                                | Free, deposits Lite               | `write_payment_mandate`, `read_payment_mandate`, `read_customer_payment_methods`     | `orders/create`, `orders/paid`, `orders/cancelled`, `orders/fulfilled`, `orders/edited`, `refunds/create` | `DEPOSITS_STOREFRONT=1` only once the Preorder block can sell a deposit plan                                                                                                                       |
| `FEATURE_SIGNUP`           | Two-step signup confirmation, marketing consent, first name, rejoin link, save as Shopify customer                                                | Free, options Lite                | `read_customers`, `write_customers`                                                  | none                                                                                                      | Protected customer data: email and name                                                                                                                                                            |
| `FEATURE_ALERT_TRIGGERS`   | Follow-up reminders, location restriction, timed groups, first publication, any-option waitlist                                                   | Free, Lite, Pro                   | optional `read_locations`                                                            | `orders/create`, `orders/paid`                                                                            | The waitlist theme block deployed                                                                                                                                                                  |
| `FEATURE_SENDER`           | Merchant reply-to, sender name and sending domain                                                                                                 | Free, domain Lite                 | none                                                                                 | none                                                                                                      | `RESEND_DOMAINS_KEY` (full-access Resend key)                                                                                                                                                      |
| `FEATURE_HTML_TEMPLATES`   | Merchant HTML email templates                                                                                                                     | Pro                               | none                                                                                 | none                                                                                                      | `MAIL_TEMPLATES=1`                                                                                                                                                                                 |
| `FEATURE_I18N`             | 24 buyer languages and Translate & Adapt for email wording                                                                                        | Free, Adapt Lite                  | `read_locales`, `read_translations`                                                  | none                                                                                                      | `MAIL_TEMPLATES=1` for the Translate & Adapt path                                                                                                                                                  |
| `FEATURE_FULFILLMENT`      | Hold, release, split and reschedule fulfillment orders, in bulk                                                                                   | Lite                              | `write_merchant_managed_fulfillment_orders`                                          | none                                                                                                      | Staff need Shopify's fulfil permission                                                                                                                                                             |
| `FEATURE_CATALOG_RULES`    | Catalog-scale drafts by tag, vendor, type, CSV, collection or whole catalog                                                                       | Free, collection and catalog Lite | none                                                                                 | none                                                                                                      | `CAMPAIGN_TOOLS=1`                                                                                                                                                                                 |
| `FEATURE_CHANNELS`         | Sales channel check, B2B draft orders, POS alert signup and preorder link                                                                         | Free                              | `read_publications`, `write_draft_orders`, `read_draft_orders`, a company read scope | none                                                                                                      | `extensions/prestockit-pos` deployed with its app URL                                                                                                                                              |
| `FEATURE_FLOW`             | Shopify Flow triggers and actions, and Flow as the restock delivery channel                                                                       | Free, delivery Lite               | none                                                                                 | `orders/create`, `orders/paid`, `orders/cancelled`                                                        | The `extensions/flow-*` extensions deployed                                                                                                                                                        |
| `FEATURE_KLAVIYO`          | Klaviyo list sync and flow events. With `KLAVIYO_DELIVERY=1` also Klaviyo as the sending channel                                                  | Lite, delivery Pro                | none (`read_orders`)                                                                 | `orders/paid`, `orders/cancelled`, `fulfillment_orders/rescheduled`                                       | `FEATURE_SIGNUP=1` for consent. Optional `KLAVIYO_REVISION`                                                                                                                                        |
| `FEATURE_OMNISEND`         | Omnisend contact sync                                                                                                                             | Lite                              | none                                                                                 | none                                                                                                      | `FEATURE_SIGNUP=1` for consent. Optional `OMNISEND_VERSION`                                                                                                                                        |
| `FEATURE_MAILCHIMP`        | Mailchimp audience sync                                                                                                                           | Lite                              | none                                                                                 | none                                                                                                      | `FEATURE_SIGNUP=1` for consent                                                                                                                                                                     |
| `FEATURE_SMS`              | Restock alerts and order confirmations by text message                                                                                            | Lite, own link domain Pro         | `read_customers`                                                                     | `orders/paid`                                                                                             | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`. Staging: `SMS_QA_PHONE`. Optional `SMS_PRICES`, `SMS_HELP_CONTACT`, `SMS_HELP_REPLY`                                    |
| `FEATURE_ASSIST`           | AI-assisted drafts of offer wording                                                                                                               | Lite                              | none                                                                                 | none                                                                                                      | `ANTHROPIC_API_KEY`. Optional `ASSIST_MODEL`, `ASSIST_EFFORT`, `ASSIST_TIMEOUT_MS`, `ASSIST_HOURLY_LIMIT`, `ASSIST_DAILY_LIMIT`, `ASSIST_FALLBACKS`                                                |
| `FEATURE_DIGESTS`          | Weekly and monthly summary emails to the owner                                                                                                    | Free                              | none (`read_orders`)                                                                 | none                                                                                                      | Nothing                                                                                                                                                                                            |
| `FEATURE_ATTRIBUTION`      | Orders attributed to restock alerts                                                                                                               | Free                              | none                                                                                 | `orders/paid`, `orders/cancelled`                                                                         | Protected customer data: email in the order webhook                                                                                                                                                |
| `FEATURE_WAITLIST_IMPORT`  | Import a waiting list from a CSV                                                                                                                  | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                                                            |
| `FEATURE_SUBSCRIBERS`      | Owner edits subscriber records                                                                                                                    | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                                                            |
| `FEATURE_PUBLIC_API`       | Public REST API with keys, for custom storefronts                                                                                                 | Free                              | none                                                                                 | none                                                                                                      | Nothing                                                                                                                                                                                            |
| `FEATURE_METAFIELDS`       | Offer state written to app-owned metafields                                                                                                       | Free                              | none                                                                                 | none                                                                                                      | `APP_ID`                                                                                                                                                                                           |
| `FEATURE_SUPPORT`          | Help and repair panel, support tickets by email, chat loader                                                                                      | Free                              | none                                                                                 | none                                                                                                      | `SUPPORT_EMAIL`. Optional `SUPPORT_CHAT_SCRIPT_URL`                                                                                                                                                |
| `FEATURE_MILESTONES`       | First-success milestones and the review prompt                                                                                                    | Free                              | none (`read_orders`)                                                                 | none                                                                                                      | Optional `MILESTONES_REVIEW_COOLDOWN_DAYS`. `FEATURE_ATTRIBUTION=1` for the recovered-sale milestone                                                                                               |
| `FEATURE_SWITCH`           | Switching checklist and plan comparison                                                                                                           | Free                              | none                                                                                 | none                                                                                                      | `SWITCH_PLANS`. Optional `SWITCH_COMPETITOR_PLANS`                                                                                                                                                 |
| `FEATURE_MARKETS`          | Per-market preorder, signup and ship-date rules, the Market notice block and the market checkout rule                                             | Lite                              | `read_markets` for the import only                                                   | none                                                                                                      | Preorder block setting "Apply market rules". `extensions/prestockit-market-guard` built and activated, or excluded markets can still buy. Per-market alert rules are not applied yet (`alerts.js`) |
| `FEATURE_QUICK_CARDS`      | Preorder and restock signup from collection cards, a featured product and the theme's quick add (the quick cards and quick featured theme blocks) | Free                              | none                                                                                 | none                                                                                                      | The Preorder block on the product template. The merchant enables each block in the theme editor. Stores nothing                                                                                    |
| `FEATURE_STOREFRONT_CHECK` | Scheduled re-check that the Preorder block is on the published theme for every live offer and alert, and a re-check after a theme publish         | Free                              | `read_themes` for the `themes/publish` topic only                                    | `themes/publish`                                                                                          | `PLACEMENT_URL` and `PLACEMENT_TOKEN` (the storefront inspector). Without the topic the checks still run on their schedule                                                                         |

`TASK_LIST` (section 1) is the flag of `features/tasklist/`.

Switches that only work together:

- `FEATURE_CANCELLATION` and `FEATURE_ORDER_MAIL`. The storefront, help and merchant terms
  promise a cancel link in the confirmation email and on the order status page. Production
  does not start without both (section 0). Subscribe their four webhook topics.
- `KLAVIYO_DELIVERY=1` lets a merchant choose Klaviyo as the sending channel. The mailers
  are wired to it, so it can be set once a Klaviyo flow per metric has been tested.
- The marketing integrations sync nobody without `FEATURE_SIGNUP=1` and the merchant's
  "ask for marketing consent" option.
