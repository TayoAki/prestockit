# Owner tasks

Everything only the app owner can do, gathered from the hand-over notes of all 24 teams,
the integration and the wiring pass. Written 2026-12-26.

How to use this file:

- Sections are in the order that blocks things: section 1 blocks App Store submission,
  section 2 blocks opening production to merchants, and section 3 onward is per feature
  and can wait until that feature is switched on.
- Tick a box when the task is done. Nothing here has been done yet.
- Tester steps for each feature are in `verification.md`. Flag details are in `flags.md`.
  Scope justifications and the review checklist are in `review-notes.md`.
- Tasks for `team/markets` and `team/placement` are in section 9. Those branches are not
  merged.

Agents did not push, deploy or contact any outside service. Every account, key, approval
and dashboard setting below is still to do.

## 1. Before App Store submission

### 1.1 Decisions needed first

These change what gets deployed for review, so settle them before the steps below.

- [ ] **Delay-email wording when cancellation is off.** With `FEATURE_CANCELLATION` off,
      the delay email still tells buyers to "select Cancel items if available, or contact
      the store", and offers no refund. Shopify does not accept that route (5.4.8).
      Production now refuses to start unless `FEATURE_CANCELLATION=1` and
      `FEATURE_ORDER_MAIL=1` (`flags.md` section 0), so the fallback can only be sent
      outside production, or for a single message whose link could not be built. Decide
      whether to keep that fallback wording or replace it.
- [ ] **Cancellation window (D1) and refund method (D2).** The code follows the
      recommendations: a buyer can cancel until any preorder unit on the line is
      fulfilled, and the refund goes to the original payment method. Confirm, or say what
      should change. Store credit is not built.
- [ ] **Merchant agreement gate.** Use in-app acceptance (`ACCEPTANCE_MODE=live`) for
      App Store installs and keep SignuDoc for the pilot only, or something else. With the
      SignuDoc list, a shop that is not listed is refused entirely.
- [ ] **Staff access to restock requests (5.1.5).** Today only the store owner can open
      them. Decide whether that satisfies "collected data reaches the merchant" or whether
      permitted staff must see signups too.
- [ ] **Order status block without merchant placement.** The "Manage preorder" block must
      be placed by the merchant in the checkout and accounts editor. If review needs the
      action visible without that step, a fixed target must be added. Decide after the
      first dev-store run.
- [ ] **Storefront script size.** The block scripts are now 10,106 gzip bytes, 106 over
      Shopify's suggested 10 KB, and all scripts together are 10,809. Accept this or ask
      for the scripts to be cut. Limits are in `extensions/storefront-source/budget.mjs`.

### 1.2 Partner Dashboard: access scopes

Request these four, pasting the paragraphs from `review-notes.md` section 2. They are
already in `shopify.app.example.toml`.

- [ ] `write_orders`: cancel a preorder-only order and refund it for the buyer (5.4.8).
      Also order tags when `ORDER_TAGS=1`.
- [ ] `write_order_edits`: remove and refund only the preorder lines of a mixed order
      (5.4.8).
- [ ] `read_all_orders`: preorders are often older than the 60-day window, and those
      buyers are the most likely to cancel.
- [ ] `read_customers`: the order status block. The app checks the customer in the session
      token against the order's customer before it shows or cancels anything. Without it
      the block answers "sign in" for everyone and only the email link works.

Do not request the scopes of switched-off features yet. Section 4 lists them. Each needs
its own paragraph in `review-notes.md` first, and an existing test requires a
justification for every requested scope.

### 1.3 Partner Dashboard: protected customer data

- [ ] Request protected customer data access (level 1) for orders and customers.
- [ ] Request the **email** field (level 2). Used for the order confirmation, the delay
      email and the privacy webhooks.
- [ ] Do not request name, phone or address until a feature in section 4 that needs them
      is switched on.

The claim that the email field is level 2 was written from memory of Shopify's policy.
Check it on the request form.

### 1.4 Partner Dashboard: webhook topics

- [ ] Subscribe `orders/paid`, `orders/create`, `orders/cancelled`, `orders/edited` and
      `refunds/create`, delivered to `/hooks`. Subscribe them only once
      `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1` are set: the server answers 400
      to a topic no enabled feature handles. `orders/create` is what gives an order that
      is not paid at checkout its confirmation and emailed cancel link.
- [ ] Leave `orders/fulfilled` unsubscribed for now (section 4.2).

### 1.5 Partner Dashboard: extension network access

- [ ] Request "Allow network access in checkout and account UI extensions" under API
      access. Without approval the order status block cannot reach the server and shows
      nothing. The exact wording of this setting was not confirmed.

### 1.6 Partner Dashboard: pricing plans

Review requirement 1.2.3 needs at least two plans so a plan change can be shown.

- [ ] Decide prices and limits (D3). The code defaults are Free 25 orders and 100 alerts,
      Lite $10 with 100 and 1,000, Pro $29 with 400 and 3,000, Unlimited $69.
- [ ] In Shopify App Pricing create public plans with handles `lite`, `pro` and
      `unlimited`. Keep the existing $0 plan whose handle equals `BETA_PLAN`.
- [ ] Set a 14-day trial on each paid plan. The trial is a dashboard setting; the app only
      reads and shows it.
- [ ] If overage is wanted: add two usage meters to the Lite and Pro plans, with event
      handles `preorder_order_overage` and `restock_alert_overage` and fixed unit prices.
      Usage is billed monthly, so do not offer these plans as yearly only. The unit prices
      in the code are placeholders (Lite $0.20 per order and $0.01 per alert, Pro $0.10
      and $0.008).
- [ ] If any handle, price or limit differs from the defaults, set `PLAN_TIERS` to match.
      Set `SWITCH_PLANS` to the same list so the cost comparison shows real prices.

### 1.7 App configuration and first deploy

- [ ] Copy `shopify.app.example.toml` to `shopify.app.toml` (or run
      `shopify app config link`), replace every `REPLACE_ME` value, and compare scopes,
      topics and URLs with the live app. Deploying a wrong file changes the live app for
      every installed store.
- [ ] Set the app URL in `extensions/prestockit-account/src/config.js` (replace
      `https://REPLACE_ME_APP_HOST`). Staging and production each need their own value
      before deploying.
- [ ] Run `shopify app deploy` (or `shopify app dev`) so the CLI writes a `uid` into
      `extensions/prestockit-account/shopify.extension.toml`. Commit that line.
- [ ] Rebuild check: `node extensions/storefront-source/build.mjs --check` must pass, then
      deploy the theme app extension. It now ships `signup.js`, 21 more locale files, the
      "Cart payment terms", "Waitlist signup" and "Wholesale notice" blocks and the
      developer embed.
- [ ] On the review store, place the "PreStockIt manage preorder" block on the Order
      status page in the checkout and accounts editor.

### 1.8 Environment for the reviewed deployment

- [ ] `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`, together, and only after the
      dev-store proof in `verification.md` sections 1 to 3. The storefront, help and
      merchant terms now promise the cancel link whatever the flags say, so these two
      must be on wherever the new theme extension and agreement text are deployed. In
      production the server refuses to start without both (`flags.md` section 0).
- [ ] `APPROVED_AGREEMENT_SHA256` set to the new revision in the same deployment as the
      code. The agreement text changed, so production will not start with the old value.
      Compute it with
      `node -e "import('./agreement.js').then(m=>console.log(m.acceptanceReview().revision))"`.
- [ ] Have the pilot store's owner ready to re-accept at deploy time. Until a shop's owner
      accepts the new revision, its storefront block and alert signup are off and its
      emails are skipped.
- [ ] `FEATURE_PLANS=1` once the plans in 1.6 exist and `verification.md` section 5 has
      passed.
- [ ] Follow the release order in `review-notes.md` section 6.1 (gates G1 to G6): prove a
      cancellation, turn the flags on, and only then release the theme extension and the
      new agreement text.

### 1.9 Review material

- [ ] Prepare the review store and fill in `review-notes.md` section 3: store URL,
      password, staff account, readable inbox, Bogus Gateway.
- [ ] Run `review-notes.md` section 4 end to end on a clean install.
- [ ] Record the screencasts in `review-notes.md` section 5 on desktop Chrome, Safari,
      Firefox and Edge, iPhone Safari and Android Chrome. Record after buyer cancellation
      works on the review store. The order status block must be placed first.
- [ ] Read `review-notes.md` once more before sending it. Its opening, rows 5.4.8,
      5.4.9 and 5.4.17 and section 6 now describe the merged code; the store details in
      section 3 are still yours to fill in.
- [ ] Complete the App Store listing, support address and demo store.

### 1.10 Legal and privacy documents

- [ ] Complete `data-processing.md` section 9: operator legal name, address and privacy
      contact, a real support address (`agreement.js` still says `support@example.test`),
      Railway and Resend processing locations, and the transfer mechanism for EEA and UK
      data. Publish it at a public URL and link it from the listing.
- [ ] Have counsel review the new Terms section "Buyer cancellations and refunds", in
      particular the merchant's authorization for the app to cancel and refund on its
      behalf.
- [ ] Collect every further change to the merchant documents into one version bump per
      release, so merchants re-accept once.

## 2. Before production opens to merchants

- [ ] Verify a sending domain in Resend for `MAIL_FROM`.
- [ ] Turn on Resend delivery callbacks: `RESEND_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SOURCE`,
      `RESEND_WEBHOOK_SENDER`. Without them the app cannot show delivered versus accepted.
- [ ] Set the launch flags you want from `flags.md` section 6. Each is exactly `1`:
      `CAMPAIGN_TOOLS`, `ENABLE_ORDER_EXPORTS`, `ENABLE_DEMAND_PLANNER`, `MAIL_TEMPLATES`,
      `ORDER_TAGS`, `DASHBOARD_TOOLS`, `INBOUND_PLANNING`, `INVENTORY_RULES`,
      `REQUESTED_UNITS`, `TASK_LIST`. Leave `LAUNCH_SCHEDULER` unset (section 8).
- [ ] `PLACEMENT_URL` and `PLACEMENT_TOKEN` (32 characters or more) for the storefront
      inspector that checks the Preorder block before a publish. The inspector service is
      not in this repo.
- [ ] Decide what replaces `PILOT_CHANNEL_REVIEWS`. Until then, a production shop cannot
      publish an offer or schedule a launch unless an operator records a review entry per
      product in that variable.
- [ ] Decide support cover (D5): who answers, the response-time target and the hours. Set
      `SUPPORT_EMAIL` to the monitored inbox.
- [ ] Schedule database backups and run one restore drill (`staging-backup.js`,
      `staging-restore.js`).
- [ ] Set `MERCHANT_ACCESS=enabled` on production only after App Store approval.
- [ ] Update the privacy policy line "How to stop an alert", which still starts "contact
      the store" although the product page now has a withdrawal code.

## 3. Shopify CLI and extension steps for later features

- [ ] **Flow** (`FEATURE_FLOW`): `shopify app deploy` creates the 11 extensions under
      `extensions/flow-*`. Commit the generated `uid`s. Flow extensions are reviewed as
      part of app review, so deploy them before submission if Flow is to be in the first
      listing. `application_url` must be the HTTPS app host.
- [ ] **Checkout rule for quantity caps** (`extensions/prestockit-cap-guard`): run `npm install`
      in that directory (its `package.json` declares `@shopify/shopify_function`; the
      `[extensions.build]` section has no command, as Shopify documents for JavaScript),
      let the CLI assign a `uid`, deploy. Then each store activates it under Settings,
      Checkout, Checkout rules. Set `QUANTITY_CAPS_CHECKOUT_RULE=1` only when it is active
      on the stores using caps; the server cannot check each store.
- [ ] **POS** (`extensions/prestockit-pos`): set `backend` in its `src/config.js` to the
      app URL, deploy, commit the `uid`, add the tile to the POS smart grid on a test
      store, and allow staff accounts to use the app in POS.
- [ ] **Text signup block** ("Restock text alerts",
      `extensions/preorder/blocks/sms-signup.liquid`): now in the theme extension. Its script
      (`sms.js`, 1,091 gzip bytes) is requested only on a store with text messages on, so
      other stores load nothing more. Deploy the extension, add the block to a product
      template on a development store and check it with text messages on and off.
- [ ] Merchant onboarding needs a step that links to placing the order status block, the
      "Cart payment terms" block and the "Waitlist signup" block. None of these appears
      until the merchant adds it.

## 4. Scopes, topics and data access per feature

Request each of these only when its feature is about to be switched on, and add its
paragraph to `review-notes.md` section 2 first.

### 4.1 Access scopes

| Scope                                                                                       | Feature (flag)                                | Why                                                                                                               | Notes                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write_customers` (with `read_customers`)                                                   | Signup (`FEATURE_SIGNUP`)                     | Save a consenting, confirmed signup as a Shopify customer and record email marketing consent                      | Without it, saving ends as "failed" after 10 attempts and nothing else is affected                                                                                                  |
| `write_payment_mandate`, `read_payment_mandate`, `read_customer_payment_methods`            | Deposits (`FEATURE_DEPOSITS`)                 | Charge the saved payment method when a balance falls due                                                          | **Shopify must approve these before they can be requested. Lead time unknown, so ask early.** Until granted, due orders stay scheduled and nothing is charged                       |
| `read_payment_terms`                                                                        | Deposits (`FEATURE_DEPOSITS`)                 | Read the due date and schedule of a deferred balance before charging it (`Order.paymentTerms`, `PaymentSchedule`) | Without it the deposits panel shows "grant scope" and no balance is ever charged                                                                                                    |
| `write_merchant_managed_fulfillment_orders`                                                 | Fulfillment (`FEATURE_FULFILLMENT`)           | Hold, release, split and reschedule fulfillment orders                                                            | The app has only the read scope today                                                                                                                                               |
| `read_third_party_fulfillment_orders`                                                       | Fulfillment                                   | Recognise orders handled by a fulfillment service                                                                 | Read only. Without it those orders report "not visible"                                                                                                                             |
| `read_locales`, `read_translations`                                                         | Languages (`FEATURE_I18N`)                    | The shop's languages, and email wording translated in Translate & Adapt                                           | Without them the hourly read fails and the panel says so                                                                                                                            |
| `read_locales`                                                                              | Cancellation, AI assist (optional)            | The merchant's language for the cancellation notice; the shop's published languages for AI drafts                 | Notice is English without it                                                                                                                                                        |
| `read_publications`                                                                         | Channels (`FEATURE_CHANNELS`)                 | Which sales channels a product is published to                                                                    | Without it only the bundle check runs                                                                                                                                               |
| `write_draft_orders`, `read_draft_orders`                                                   | Channels                                      | The B2B draft order for a wholesale preorder                                                                      |                                                                                                                                                                                     |
| `read_customers` (or `read_companies`)                                                      | Channels                                      | Company and location search for that draft order                                                                  | Shopify documents either scope on `Company` and `CompanyLocation`. `read_customers` is already requested, so no new scope. B2B company data may need protected customer data access |
| `read_locations` (optional, **need unconfirmed**)                                           | Alert triggers, Fulfillment                   | Location names in the inventory source report; whether a location is a third-party service                        | IDs are shown without it                                                                                                                                                            |
| `read_validations` (optional); `write_validations` only if the app should activate the rule | Quantity caps (`FEATURE_QUANTITY_CAPS`)       | Whether the checkout rule is active in a store                                                                    | Without `read_validations` the panel state stays "unknown". `write_validations` is not needed when merchants activate the rule themselves                                           |
| `read_markets` (optional)                                                                   | Markets (`FEATURE_MARKETS`)                   | Import the shop's Shopify Markets as market rules                                                                 | Without it markets are entered by hand                                                                                                                                              |
| `read_themes` (optional)                                                                    | Storefront check (`FEATURE_STOREFRONT_CHECK`) | Only to receive `themes/publish`                                                                                  | Without it the checks still run on their schedule                                                                                                                                   |

No extra scope: plans, order mail, quantity caps (server side), catalog rules, Flow,
Klaviyo, Omnisend, Mailchimp, attribution, digests, public API, metafields, support.
These rely on `read_orders` on the offline token where they read orders. Two points to
confirm on a dev store: that `write_products` is enough to create and write the app-owned
metafields (quantity caps, metafields), and that the offline token may call
`flowTriggerReceive`.

Staff permissions, not scopes: staff who use fulfillment actions need Shopify's "fulfill
and ship orders" permission. Whether "Collect now" should require the store owner
(Shopify's own permission is `pay_orders_by_vaulted_card`) is an open decision.

### 4.2 Webhook topics

| Topic                             | Subscribe when the first of these is on                                                    | What stops working without it                                                                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orders/paid`                     | Order mail, `ORDER_TAGS`, attribution, plans, alert triggers, Klaviyo, deposits, Flow, SMS | No confirmation email or text, no attribution, no Preorder Placed event. Plans still count orders from an hourly sweep, up to an hour late                                                                                                                                      |
| `orders/cancelled`                | Cancellation, quantity caps, deposits, attribution, Klaviyo, Flow                          | Cancellations reconcile only by reading; caps do not release units promptly                                                                                                                                                                                                     |
| `orders/edited`, `refunds/create` | Cancellation, quantity caps, deposits, attribution (`refunds/create`)                      | Same as above for partial cancellations and refunds. A refunded order keeps counting in full as recovered revenue                                                                                                                                                               |
| `orders/create`                   | Order mail, plans, quantity caps, deposits, alert triggers, Flow                           | An order not paid at checkout (authorized only, pending, deposit) gets its confirmation and emailed cancel link only once it is paid. Deposit orders are never discovered. Caps count sold units late. "Preorder placed" does not fire at checkout for unpaid or deposit orders |
| `orders/fulfilled`                | Deposits                                                                                   | A balance sold "at fulfillment" never falls due                                                                                                                                                                                                                                 |

`orders/create` is in the block that is kept while `FEATURE_ORDER_MAIL=1` (required in
production), because order mail handles it. `orders/fulfilled` is commented out in
`shopify.app.example.toml`: uncomment it when deposits go on. Subscribed earlier, every
delivery is answered 400.

### 4.3 Protected customer data fields

| Field                          | Feature                                                             | Why                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Email                          | Order mail, delay email, attribution, Klaviyo events, Flow delivery | Address one message; match a paid order to an alert; send the buyer's email to the merchant's own Flow or Klaviyo |
| Name                           | Signup                                                              | Optional first name, saved to the Shopify customer                                                                |
| Phone                          | SMS, Klaviyo events                                                 | Order confirmation texts; phone on Klaviyo order events                                                           |
| Fulfillment order object       | Fulfillment                                                         | Shopify's docs say it is protected                                                                                |
| B2B company data (unconfirmed) | Channels                                                            | Company search for a draft order                                                                                  |

Flow sends the buyer's email to the merchant's Flow, and the marketing integrations send
it to the provider the merchant connects. Check that the app's protected customer data
declaration and privacy policy cover both.

## 5. Environment variables per feature

All feature flags are off unless set to exactly `1`. The full table, with plans and
topics, is `flags.md` section 7.

| Feature            | Flag                      | Other variables                                                                                                                                                | What they do                                                                                                                                                                                                                             |
| ------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Buyer cancellation | `FEATURE_CANCELLATION`    | `CANCELLATION_POLL_MS` (optional, default 800)                                                                                                                 | How often the cancel job is polled                                                                                                                                                                                                       |
| Order confirmation | `FEATURE_ORDER_MAIL`      | none                                                                                                                                                           | Uses `RESEND_API_KEY`, `MAIL_FROM`                                                                                                                                                                                                       |
| Plans and metering | `FEATURE_PLANS`           | `PLAN_TIERS`, `BETA_TIER`, `APP_EVENTS_VERSION` (all optional)                                                                                                 | JSON override of handles, prices, limits and meter handles; the tier a non-free beta handle gets (default free); App Events API version (default 2026-10). Also needs `PARTNER_ID`, `PARTNER_TOKEN`, `APP_ID`, `APP_HANDLE`, `BETA_PLAN` |
| Quantity caps      | `FEATURE_QUANTITY_CAPS`   | `QUANTITY_CAPS_CHECKOUT_RULE`                                                                                                                                  | `1` declares the checkout rule active on the stores, which removes the panel warning. A deployment-wide statement by the owner                                                                                                           |
| Deposits           | `FEATURE_DEPOSITS`        | `DEPOSITS_STOREFRONT`                                                                                                                                          | `1` allows deposit terms to be applied. **Keep unset until the new theme extension is deployed and a deposit plan was bought on a development store**: an older extension version takes a deposit plan off sale                          |
| Signup quality     | `FEATURE_SIGNUP`          | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Alert triggers     | `FEATURE_ALERT_TRIGGERS`  | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Sender             | `FEATURE_SENDER`          | `RESEND_DOMAINS_KEY`                                                                                                                                           | Full-access Resend key for the domains API. A sending-only key is refused                                                                                                                                                                |
| HTML templates     | `FEATURE_HTML_TEMPLATES`  | needs `MAIL_TEMPLATES=1`                                                                                                                                       |                                                                                                                                                                                                                                          |
| Languages          | `FEATURE_I18N`            | needs `MAIL_TEMPLATES=1` for Translate & Adapt                                                                                                                 |                                                                                                                                                                                                                                          |
| Fulfillment        | `FEATURE_FULFILLMENT`     | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Catalog rules      | `FEATURE_CATALOG_RULES`   | needs `CAMPAIGN_TOOLS=1`, `DATA_KEY`                                                                                                                           |                                                                                                                                                                                                                                          |
| Channels           | `FEATURE_CHANNELS`        | none                                                                                                                                                           | POS routes answer 503 without `RESEND_API_KEY` and `MAIL_FROM`                                                                                                                                                                           |
| Flow               | `FEATURE_FLOW`            | none                                                                                                                                                           | Verifies Flow requests with `SHOPIFY_API_SECRET`                                                                                                                                                                                         |
| Klaviyo            | `FEATURE_KLAVIYO`         | `KLAVIYO_DELIVERY`, `KLAVIYO_REVISION` (optional, default 2026-10-15)                                                                                          | `KLAVIYO_DELIVERY=1` lets a merchant choose Klaviyo as the sending channel. Set it only after a Klaviyo flow per metric has been tested                                                                                                  |
| Omnisend           | `FEATURE_OMNISEND`        | `OMNISEND_VERSION` (optional, default 2026-03-15)                                                                                                              | Pins the API version                                                                                                                                                                                                                     |
| Mailchimp          | `FEATURE_MAILCHIMP`       | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| SMS                | `FEATURE_SMS`             | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`; staging `SMS_QA_PHONE`; optional `SMS_PRICES`, `SMS_HELP_CONTACT`, `SMS_HELP_REPLY` | Twilio credentials and sender; the only number that can be texted outside production; price table override; contact named in HELP replies; `SMS_HELP_REPLY=0` stops the app replying to HELP                                             |
| AI assist          | `FEATURE_ASSIST`          | `ANTHROPIC_API_KEY`; optional `ASSIST_MODEL`, `ASSIST_EFFORT`, `ASSIST_TIMEOUT_MS`, `ASSIST_HOURLY_LIMIT`, `ASSIST_DAILY_LIMIT`, `ASSIST_FALLBACKS`            | Key; model (default `claude-sonnet-5-6`); effort (default low); timeout (default 25 s); per-shop limits (10 an hour, 30 a day); `0` turns the fallback beta off                                                                          |
| Digests            | `FEATURE_DIGESTS`         | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Attribution        | `FEATURE_ATTRIBUTION`     | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Waitlist import    | `FEATURE_WAITLIST_IMPORT` | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Subscriber records | `FEATURE_SUBSCRIBERS`     | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Public API         | `FEATURE_PUBLIC_API`      | none                                                                                                                                                           |                                                                                                                                                                                                                                          |
| Metafields         | `FEATURE_METAFIELDS`      | `APP_ID` in every environment where it is on                                                                                                                   | Lets the panel show the resolved namespace                                                                                                                                                                                               |
| Support            | `FEATURE_SUPPORT`         | `SUPPORT_EMAIL`, `SUPPORT_CHAT_SCRIPT_URL` (optional)                                                                                                          | Ticket inbox; https URL of a live-chat script                                                                                                                                                                                            |
| Milestones         | `FEATURE_MILESTONES`      | `MILESTONES_REVIEW_COOLDOWN_DAYS` (optional, 60 to 365, default 90)                                                                                            | Days between review prompts. The recovered-sale milestone needs `FEATURE_ATTRIBUTION=1`                                                                                                                                                  |
| Switching          | `FEATURE_SWITCH`          | `SWITCH_PLANS`, `SWITCH_COMPETITOR_PLANS` (optional)                                                                                                           | Our plan list as JSON; STOQ's published plans with the date they were read. No competitor price is hard-coded                                                                                                                            |

Things that only work together:

- `FEATURE_CANCELLATION` and `FEATURE_ORDER_MAIL` (section 1.8).
- The marketing integrations sync nobody without `FEATURE_SIGNUP=1` and the merchant's
  "ask for marketing consent" option.
- Outside production only `QA_INBOX` receives mail. To test merchant notices, digests or
  tickets on staging, the address under test must equal `QA_INBOX`.

## 6. Provider accounts

### Resend

- [ ] Verified sending domain for `MAIL_FROM` (section 2).
- [ ] For `FEATURE_SENDER`: a full-access key in `RESEND_DOMAINS_KEY`.
- [ ] Check that the sending key (`RESEND_API_KEY`) is not restricted to the app's own
      domain, or mail from a merchant's verified domain will be refused.
- [ ] Check the plan's limit on the number of domains. The feature creates one Resend
      domain per merchant sending domain.
- [ ] Confirm the production container can make outbound DNS lookups. The ownership check
      uses them.

### Twilio (D4)

- [ ] Create the account and a Messaging Service, sign the contract.
- [ ] Register senders: A2P 10DLC or toll-free verification for the US, and the Canadian
      requirements. This takes weeks, so start early.
- [ ] Set the Messaging Service's inbound request URL to `<APP_URL>/f/sms/inbound` (HTTP
      POST). `APP_URL` must be exactly the URL Twilio calls or signatures fail.
- [ ] Decide who answers HELP. If Twilio's Advanced Opt-Out also replies, set
      `SMS_HELP_REPLY=0`.
- [ ] Confirm the price table (`features/sms/prices.json`) and the Canadian and non-US +1
      area-code lists (`countries.json`). Only the US and Canada are priced, so only they
      can be texted.
- [ ] Legal review of the consent wording (`features/sms/messages.js`) and of sending
      order confirmations on Shopify SMS marketing consent.
- [ ] For merchant link domains: each domain must be added as a custom domain at the host
      (Railway) so it gets a certificate. The app only checks the CNAME.

### Klaviyo, Omnisend, Mailchimp

- [ ] Open a developer or test account with each.
- [ ] Run one end-to-end check each before enabling its flag (`verification.md`).
- [ ] Decide whether private API keys are acceptable for launch. Klaviyo and Mailchimp
      push OAuth for publicly listed integrations. OAuth is not built and would need app
      registration with each provider.
- [ ] Write merchant documentation: the Klaviyo key needs scopes `accounts:read`,
      `lists:read`, `lists:write`, `profiles:write`, `subscriptions:write`,
      `events:write`. For delivery mode the merchant must build one flow per metric
      filtered on "SendMessage is true", or buyers receive nothing.
- [ ] Name the three providers in the privacy policy and data-processing terms as
      merchant-directed recipients of buyer email addresses (and, for Klaviyo events,
      order name and phone).

### Anthropic (D6)

- [ ] Create an API key and set `ANTHROPIC_API_KEY`.
- [ ] Confirm the account can use `claude-sonnet-5-6` with structured outputs and the
      `server-side-fallback-2026-07-01` beta. If the beta is refused, set
      `ASSIST_FALLBACKS=0`.
- [ ] Set a spend limit on the workspace. The in-app limits are per shop, not global.
- [ ] Decide whether the privacy policy and listing must name Anthropic as a processor of
      merchant-written descriptions. No buyer data is sent.

### Live chat

- [ ] Choose a provider, open the account and set `SUPPORT_CHAT_SCRIPT_URL`. If the
      provider needs an explicit open call, supply a small adapter that defines
      `window.PreStockItChat.open()`. No provider is integrated or tested.

### Shopify App Events (overage billing)

- [ ] Confirm that the app's client ID and secret are the credentials the App Events token
      endpoint accepts.
- [ ] After the first real overage, check Dev Dashboard, Logs, App Billing Event. A 202
      from the API does not confirm that billing validation passed.

## 7. Translations and wording

- [ ] Commission native review of the 21 machine-translated languages, top markets first
      (German, Italian, Dutch, Brazilian Portuguese and Japanese were suggested).
      `translations.md` lists what to check. This now includes the self-service
      cancellation wording and the two late-shipment mail strings added at integration.
- [ ] Native review of the French and Spanish written by the teams: cancellation page,
      order status block, confirmation email, task list, signup pages and feature panels.
- [ ] Have the waitlist import attestation and the rule "the original opt-in time becomes
      the request age" reviewed for the consent guide and merchant terms.
- [ ] Update the privacy policy and data-processing terms for signup: optional first name,
      marketing consent records kept 365 days, unconfirmed signups kept 3 days, consenting
      signups shared with Shopify as customers. The two retention periods were the team's
      choice; confirm them.
- [ ] Before reminders are switched on for a shop: the restock email and storefront still
      call the alert "one-time", but a subscriber can then receive up to 3 more emails.
      Decide the new wording.
- [ ] Publish the merchant explanation of how the quantity cap works
      (`features/quantity-caps/DESIGN.md` and the panel intro are the source), and the
      note that a buyer can still be shipped an order if the warehouse fulfils just after
      a cancellation.
- [ ] Decide whether to publish `api.md`, `metafields.md` and `theme-developer.md` on a
      public docs site. They are repo markdown only.
- [ ] `compatibility.md` (bundle apps) has no row tested on a store. Test or label it as
      untested before publishing.

## 8. Decisions the teams left open

Product:

- [ ] **Timed launch.** `LAUNCH_SCHEDULER` cannot be completed by a merchant: an operator
      channel review per product is required and was kept as a buyer-safety control. The
      channels feature has a check (`clearance()`) that could replace it, but it only
      passes after a check has run within a day, the product page action cannot run it,
      and its Shopify queries are unverified.
- [ ] **Channel warning as a hard stop.** Today a merchant can publish without
      acknowledging the sales channel warning.
- [ ] **Deposits on stores that are not Shopify Plus.** Shopify allows a custom amount on
      a mandate payment only for Plus, so the app always collects the whole remaining
      balance. Acceptable for launch?
- [ ] **Deposits on the storefront.** The Preorder block, the cart review and the headless
      SDK now sell a deposit plan and state the deposit, the balance and the day it is
      charged (tests only, never in a real theme). Deploy the theme extension, run the
      storefront steps in `docs/verification/deposits.md` on a development store, then set
      `DEPOSITS_STOREFRONT=1`. The quick-view dialog still sends a deposit plan's buyer to
      the product page.
- [ ] **Orders past a backorder cap** are listed for the merchant and never cancelled or
      refunded automatically. Confirm.
- [ ] **Checkout rule failure.** If the cap Function fails to run, checkout continues by
      default. Block instead?
- [ ] **Presale from stock in the dashboard.** The draft filter in `admin.html` still
      offers only sold-out products, so row 29 has no merchant path.
- [ ] **Refusing publish at the order limit.** At a plan limit the storefront stops
      offering, but a merchant can still publish offers. Leave as is?
- [ ] **Plan tier calls** made in `features/plans/gates.js`: a deposit needs Lite although
      row 12 is Free; fulfillment actions are Lite although row 34 is Free; the order
      confirmation is Free although row 39 is Lite, because it carries the link every plan
      needs; a reply-to address is Free and a sender domain is Lite. A Free merchant who
      re-saves settings with a Lite option still ticked is refused until they untick it.
- [ ] **How SMS is charged to merchants.** Segments are recorded and count toward the
      plan's alert allowance. No per-segment Shopify charge exists.
- [ ] **SMS marketing consent.** Nothing collects it. The tick box covers one restock
      text. Klaviyo SMS (row 77) cannot work until something does.
- [ ] **Delay emails in the buyer's language.** No buyer language is read from Shopify
      for delay mail today. Changing that is a product and privacy decision (row 73).
- [ ] **Metafields readable by other apps.** App-owned metafields are readable by themes
      only. A merchant-owned namespace would open them to other apps and the Storefront
      API but gives up write exclusivity.
- [ ] **Re-subscribing in Klaviyo.** A buyer who unsubscribed in Klaviyo and later gives
      new consent on our form is subscribed again. A later withdrawal on our side is not
      passed to any provider.
- [x] **Attribution and refunds.** Closed in code: a refund takes the refunded units and
      their amount out of the recovered revenue (`refunds/create`, already subscribed
      for cancellation).
- [ ] **Retention figures in the merchant agreement.** Not added, because any text change
      bumps the agreement hash and forces re-acceptance.
- [ ] **Developer embed script.** About 5 KB inline, outside the asset budget. Accept or
      move it to an asset.
- [ ] **Per-IP limit on the public API.** The server now trusts the hosting proxy by hop
      count (`TRUST_PROXY_HOPS`, section 10), so failed sign-ins are limited per caller
      address on Railway. Confirm on the deployment with
      `docs/verification/public-api.md` steps 1 to 4.
- [ ] **AI effort level.** Defaults to low for speed. Copy quality in three languages has
      not been evaluated.

From the finish plan and still open:

- [ ] D3 prices, D4 Twilio, D5 support cover, D6 AI provider (the code assumes the
      recommendations for D4 and D6).

## 9. Tasks waiting on the two unmerged branches

Listed so nothing is lost. Do not act on these until the branches merge.

`team/markets` (rows 23, 47, 62, 75):

- [ ] `FEATURE_MARKETS=1` after a dev-store check.
- [ ] `read_markets` scope if merchants should import from Shopify Markets.
- [ ] Build and deploy the checkout Function in `extensions/prestockit-market-guard`, and
      tell merchants to activate "PreStockIt market rule" under Checkout rules. Until it
      ships, a buyer in an excluded market can still buy.
- [ ] Confirm that a shop metafield in the app namespace needs no extra scope and that the
      Function can read it.

`team/placement` (rows 46, 87, 88, and the scheduled storefront check):

- [ ] `FEATURE_STOREFRONT_CHECK=1` and `FEATURE_QUICK_CARDS=1` after a dev-store check.
      Optional `STOREFRONT_CHECK_HOURS`, `STOREFRONT_CHECK_BATCH`.
- [ ] Subscribe `themes/publish`. It may need `read_themes` (unconfirmed).
- [ ] Decide on script size: `quick.js` adds about 4.8 KB gzip to scripts that are
      already over 10 KB.
- [ ] Check on Dawn, Horizon and one custom theme, desktop and mobile, with keyboard and a
      screen reader.

## 10. Production image

`production/Dockerfile` cannot be built from this repository as it stands, and the
repository does not say how the owner builds it. Nothing was changed in that file or in
how it is built: the production image is built from a private bundle whose layout is not
in the repository. The finding and both possible layouts are below; the owner confirms
which one is real.

**The finding.** `production/Dockerfile` line 5 is `COPY gate.mjs admin.html ... ./`.
It takes `gate.mjs` from the **root** of the build context. In this repository the file
is `production/gate.mjs`, and the root `.dockerignore` starts with `*` and lets nothing
under `production/` in. So:

| Build context                                  | Result                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------- |
| Repository root (`-f production/Dockerfile .`) | `COPY gate.mjs` fails: the file is not at the root and is ignored       |
| `production/`                                  | `gate.mjs` is found, the 43 application sources and `features/` are not |

The start command `CMD ["node","gate.mjs"]` and `gate.mjs` itself
(`new URL('./server.js', import.meta.url)`) both expect `gate.mjs` beside `server.js` in
`/app`. Evidence: `docs/verification/builds.md`, sections 2 and 5.

**Layout A: the private bundle is flat.** The bundle step copies `production/gate.mjs`
to the root of the context, next to `server.js`, `features/`, `package.json`,
`package-lock.json` and `mount.sh`, and brings its own ignore file (or none).

- [ ] Confirm that this is what the bundle does. If so the Dockerfile is right as it is
      and **must not be changed**: Layout B's edit would break this build.
- [ ] Put the bundle step into the repository (a script, or the exact commands in
      `docs/verification/builds.md`), so the build can be repeated and reviewed.
- [ ] Check that the bundle carries `features/` without test files and test helpers.
      The root `.dockerignore` keeps out `features/**/*.test.*`, `features/**/fixtures`,
      `features/**/fixture.mjs` and `features/**/fake-*.mjs`; a bundle with its own
      ignore file needs the same four lines, because those files import development
      dependencies that the image does not install. They are not loaded at start, so a
      bundle that carries them still runs, but they should not ship.

**Layout B: the bundle is the repository as it is.** Then the build has never
succeeded from this tree, and two lines make `docker build -f production/Dockerfile .`
work from the repository root. `builds.md` section 5 simulated exactly this layout: every
`COPY` is satisfied and the app starts.

- [ ] `production/Dockerfile` line 5: `COPY gate.mjs admin.html ...` becomes
      `COPY production/gate.mjs admin.html ...` (the destination `./` still puts it at
      `/app/gate.mjs`).
- [ ] `.dockerignore`: add `!production/gate.mjs` after `!feature-kit.js`.

Do not apply Layout B's two lines while Layout A is in use, and do not copy `gate.mjs`
to the repository root to satisfy both: two copies would drift.

**Either way, before the next production build:**

- [ ] Build the image and run it once closed (`MERCHANT_ACCESS` unset): `/health` must
      answer `{"ok":1,"merchantAccess":false}` and every other path 503.
- [ ] `TRUST_PROXY_HOPS`: on Railway the server trusts the one edge proxy without any
      setting. On another host, or with a CDN in front, set it to the number of proxies
      (0 to 3) after `docs/verification/public-api.md` step 1 shows which address the app
      sees. A wrong number either puts every caller behind one address or lets a caller
      choose its own.
