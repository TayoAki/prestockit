# Owner tasks

Everything only the app owner can do, in one list. Gathered from the notes of all 24
feature teams, the six hardening sessions, the integration and the two shared-edit
passes. Updated 2026-12-26.

How to use this file:

- Sections are in the order that blocks things. Sections 1 to 11 block App Store
  submission. Section 14 blocks opening production to merchants. The rest is per feature
  and can wait until that feature is switched on.
- Tick each box for the intended deployment. [Test evidence](../TESTING.md)
  records the two cancellations using signed links delivered by email on
  ThemeLizard with staging version 28. Keep review-store checks separate.
- Tester steps are in `verification.md` (the ten most important checks are at its top).
  Flags are in `flags.md`. Scope paragraphs and the review checklist are in
  `review-notes.md`. Status per feature is in `parity-matrix.md`.

## 1. Decisions needed before anything is deployed for review

- [ ] **Cancellation window (D1) and refund method (D2).** The code follows the
      recommendations: a buyer can cancel until any preorder unit on the line is
      fulfilled, and the refund goes to the original payment method. Confirm. Store
      credit is not built.
- [ ] **Merchant agreement gate.** Use in-app acceptance (`ACCEPTANCE_MODE=live`) for App
      Store installs and keep SignuDoc for the pilot only. With the SignuDoc list, a shop
      that is not listed cannot use the app at all. Production does not start with no
      gate.
- [ ] **Staff access to restock requests (5.1.5).** Only the store owner can open them
      today. Decide whether that satisfies "collected data reaches the merchant".
- [ ] **Order status block without merchant placement.** The "PreStockIt manage
      preorder" block appears only after a merchant places it. If review needs it
      without that step, a static target must be added
      (`customer-account.order-status.unfulfilled-items.render-after`). Decide after the
      first dev-store run.
- [ ] **The delay email with cancellation off.** It falls back to "select Cancel items if
      available, or contact the store", with no refund offer. Production cannot run that
      way (the server does not start without `FEATURE_CANCELLATION=1` and
      `FEATURE_ORDER_MAIL=1`), so this can only be sent outside production or when one
      message's link could not be built. Keep the fallback or replace it.
- [ ] **Plan prices and limits (D3).** Needed for section 6.
- [ ] **Storefront script size.** Section 10.

## 2. Partner Dashboard: access scopes

Every scope needs a written justification (requirement 5.4.3). Request a scope only when
its feature is about to be switched on. `shopify.app.example.toml` lists them the same
way.

### 2.1 Request now, for review

The paragraphs to paste are in `review-notes.md` section 2. These are already in the
`scopes` line of `shopify.app.example.toml`, beside the scopes the app already had
(`read_products`, `write_products`, `read_inventory`, `read_purchase_options`,
`write_purchase_options`, `read_orders`, `read_merchant_managed_fulfillment_orders`).

| Done | Scope | Feature | Justification |
| --- | --- | --- | --- |
| [ ] | `write_orders` | Buyer cancellation; order tags (`ORDER_TAGS`) | Cancel a preorder-only order and refund it for the buyer with no merchant step (5.4.8) |
| [ ] | `write_order_edits` | Buyer cancellation | Remove and refund only the preorder lines of a mixed order (5.4.8) |
| [ ] | `read_all_orders` | Buyer cancellation, delay email | Preorders are often placed more than 60 days before they ship, and those buyers are the most likely to cancel |
| [ ] | `read_customers` | Order status block | Check that the order belongs to the signed-in customer before showing or cancelling anything (5.4.9). Without it the block answers "sign in" for everyone and only the email link works |

### 2.2 Request when the feature is switched on

Write the paragraph into `review-notes.md` section 2 first; a test requires a
justification for every requested scope.

| Scope | Feature (flag) | Justification | Without it |
| --- | --- | --- | --- |
| `write_customers` | Signup (`FEATURE_SIGNUP`) | Save a consenting, confirmed signup as a Shopify customer (created, or matched by email and then phone), record its email and SMS marketing consent with the opt-in level and time, add the `PreStockIt` tag, and unsubscribe the customer again when the buyer withdraws in the app | The customer sync does nothing and the signup panel says the permission is missing. Signups wait and are saved once it is granted. Nothing else is affected |
| `write_payment_mandate`, `read_payment_mandate`, `read_customer_payment_methods` | Deposits (`FEATURE_DEPOSITS`) | Charge the saved payment method when a deposit's balance falls due | **Shopify must approve these three before they can be requested. Lead time unknown: ask early.** Until granted, due orders stay scheduled and nothing is charged |
| `read_payment_terms` | Deposits | Read the due date and schedule of a deferred balance before charging it | The panel shows "grant scope" and no balance is ever charged |
| `write_payment_terms` | Deposits, changing a balance date (parity row 15) | Move the due date on the payment terms of orders already placed when the merchant changes a plan's balance date, so the buyer's order page shows the date they will be charged | Not yet in `shopify.app.example.toml` or `review-notes.md`: add it to both before requesting it. Without it every order's move ends as "failed: the store owner must approve the permission to change payment terms"; a later date still postpones the app's own charge, an earlier date is never charged early, and no buyer is emailed |
| `write_merchant_managed_fulfillment_orders` | Fulfillment (`FEATURE_FULFILLMENT`) | Hold, release, split and reschedule the fulfillment of preorder items | No fulfillment action works. Merchants must approve the new scope |
| `read_third_party_fulfillment_orders` (optional) | Fulfillment | Recognise orders handled by a fulfillment service and say so | Those orders report "not visible" |
| `read_locales`, `read_translations` | Languages (`FEATURE_I18N`) | The shop's languages, and email wording the merchant translated in Translate & Adapt | The hourly read fails and the panel says so |
| `read_locales` (optional) | Cancellation, AI assist | The merchant's language for the cancellation notice; the shop's published languages for AI drafts | The notice is English; languages are picked by checkbox |
| `read_publications` | Channels (`FEATURE_CHANNELS`) | See which sales channels a preorder product is published to, to warn before it disappears from them | Only the bundle check runs |
| `write_draft_orders`, `read_draft_orders` | Channels | Create the B2B draft order for a wholesale preorder | No wholesale draft |
| `read_validations` (optional) | Quantity caps (`FEATURE_QUANTITY_CAPS`) | See whether the checkout rule is active in a store | The panel state stays "unknown" |
| `read_markets` (optional) | Markets (`FEATURE_MARKETS`) | Import the shop's Shopify Markets as market rules | Markets are typed in by hand |
| `read_themes` (optional, need unconfirmed) | Storefront check (`FEATURE_STOREFRONT_CHECK`) | Receive `themes/publish` so the block is re-checked after a theme change. No theme file is read or written | The check still runs on its schedule |
| `read_locations` (optional, need unconfirmed) | Alert triggers, Fulfillment | Location names in the inventory source report; whether a location is a third-party service | IDs are shown instead of names |

No new scope: `read_customers` (section 2.1) also covers signup's customer lookup, the
SMS confirmation's phone and consent, and company search for B2B drafts. `write_validations`
is not needed: merchants activate the checkout rule themselves. Plans, order mail, catalog
rules, Flow, Klaviyo, Omnisend, Mailchimp, attribution, digests, public API, metafields,
quick cards and support need no extra scope.

To confirm on a dev store: that `write_products` is enough to write the app-owned
metafields (quantity caps, metafields, market rules), and that the offline token may call
`flowTriggerReceive`.

Staff permissions, not scopes: fulfillment actions need Shopify's "fulfill and ship
orders" permission. Whether "Collect now" on a deposit should require the store owner is
an open decision (section 12).

## 3. Partner Dashboard: protected customer data

- [ ] Request protected customer data access (level 1, customer ID) for orders and
      customers. The order status block needs the customer ID in the session token.
- [ ] Request the **email** field (level 2). Used for the order confirmation, the delay
      email and the privacy webhooks.
- [ ] Do not request name, phone or address until a feature below is switched on.

The claim that email is "level 2" was written from memory of Shopify's policy. Check it on
the request form.

| Field | Feature that needs it | Why |
| --- | --- | --- |
| Email | Order mail, delay email, attribution, Klaviyo events, Flow delivery | Address one message; match a paid order to an alert; hand the buyer's email to the merchant's own Flow or Klaviyo |
| Name | Signup | Optional first name, saved to the Shopify customer |
| Phone | SMS, Klaviyo events | Order confirmation texts; phone on Klaviyo order events |
| Payment terms, payment schedule, payment mandate | Deposits | Shopify's documentation says these objects are protected |
| Fulfillment order | Fulfillment | Shopify's documentation says it is protected |
| B2B company data (unconfirmed) | Channels | Company search for a draft order |

Flow sends the buyer's email to the merchant's Flow, and the marketing integrations send
it to the provider the merchant connects. Check that the protected customer data
declaration and the privacy policy cover both.

## 4. Partner Dashboard: webhook topics

The server answers 400 to a topic no enabled feature handles, so subscribe a topic only
when a feature that handles it is on.

- [ ] For review, with `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`: subscribe
      `orders/paid`, `orders/create`, `orders/cancelled`, `orders/edited` and
      `refunds/create`, delivered to `/hooks`. They are already in the kept block of
      `shopify.app.example.toml`.
- [ ] Leave `orders/fulfilled` and `themes/publish` commented out until deposits or the
      storefront check go on.

| Topic | Features that handle it | What stops working without it |
| --- | --- | --- |
| `orders/paid` | Order mail, `ORDER_TAGS`, attribution, plans, alert triggers, Klaviyo, deposits, Flow, SMS | No confirmation email or text, no order tags, no attribution, no "Preorder placed". Plans still count orders from an hourly sweep, up to an hour late |
| `orders/create` | Order mail, plans, quantity caps, deposits, alert triggers, Flow, SMS (order texts) | An order not paid at checkout (authorized only, pending, deposit) gets its confirmation (email and text) and emailed cancel link only once it is paid. Deposit orders are never discovered. Caps count sold units late |
| `orders/cancelled` | Cancellation, quantity caps, deposits, attribution, Klaviyo, Flow | Cancellations reconcile only by reading; caps do not release units promptly |
| `orders/edited`, `refunds/create` | Cancellation, quantity caps, deposits; attribution (`refunds/create`) | The same for partial cancellations and refunds. A refunded order keeps counting in full as recovered revenue |
| `orders/fulfilled` | Deposits | A balance sold "at fulfillment" never falls due |
| `fulfillment_orders/rescheduled` (already subscribed) | Delay email, Klaviyo | No delay notice |
| `themes/publish` | Storefront check | No re-check after a theme publish; the scheduled check still runs |

## 5. Partner Dashboard: extension network access

- [ ] Verify network access for the intended app in the Dev Dashboard under
      Settings, Access requests. Check that the order status block can reach the
      server from the review store. The email link test bypasses this block.

## 6. Partner Dashboard: pricing plans

Review requirement 1.2.3 needs at least two plans so a plan change can be shown.

> **Do not change the price of a published plan unless production runs with
> `FEATURE_PLANS=1`.** Without that flag `billing.js` refuses a subscription whose price
> is no longer "active", exactly as the code in production does today, and Shopify marks
> a price inactive for every merchant still on the old price after a change. They would
> see "New preorders are disabled". With `FEATURE_PLANS=1` either value is accepted and
> the amount the merchant pays is used. See section 13.

- [ ] Decide prices and limits (D3). The code defaults are Free 25 orders and 100 alerts,
      Lite $10 with 100 and 1,000, Pro $29 with 400 and 3,000, Unlimited $69.
- [ ] In Shopify App Pricing create public plans with handles `lite`, `pro` and
      `unlimited`, monthly, USD. Keep the existing $0 plan whose handle equals
      `BETA_PLAN`.
- [ ] Set a 14-day free trial on each paid plan. The trial is a dashboard setting; the
      app only reads and shows it.
- [ ] If overage is wanted: on `lite` and `pro` add two usage meters with handles
      `preorder_order_overage` and `restock_alert_overage`, **Fixed** structure, **0
      included units**, and a unit price. The placeholders in the code are Lite $0.20 per
      order and $0.01 per alert, Pro $0.10 and $0.008. The app offers overage for a kind
      only when its meter is exactly that shape; a graduated meter, included units or a
      missing meter means that kind pauses at the limit and bills nothing. No meter on
      the free plan or on `unlimited`.
- [ ] If texts are to be charged per segment: on every plan that may send texts (`lite`,
      `pro`, `unlimited`) add a usage meter with handle `sms_segment`, **Fixed**
      structure, **0 included units**, unit price equal to the price per segment in
      `features/sms/prices.json` ($0.025). Without the meter texts are sent and nothing
      is billed. A segment whose table price differs from the meter's price is not
      billed, so a second destination price needs a decision first. Shopify allows five
      active meters per plan.
- [ ] Do not offer `lite` and `pro` as yearly only. Shopify does not combine usage
      charges with yearly billing.
- [ ] The Partner API client behind `PARTNER_TOKEN` needs the "Manage apps" permission.
- [ ] If any handle, price or limit differs from the defaults, set `PLAN_TIERS` to match,
      and `SWITCH_PLANS` to the same list so the cost comparison shows real prices.
- [ ] Decide whether the owner's spending cap on overage should be required. It is
      optional today, and Shopify App Pricing has no usage cap of its own.
- [ ] Confirm that the app's client ID and secret are what the App Events token endpoint
      accepts. After the first real overage, check Dev Dashboard, Logs, App Billing
      Event: a 202 from the API does not confirm that billing validation passed.

## 7. The production image

`production/Dockerfile` cannot be built from this repository as it stands, and the
repository does not say how the owner builds it. Nothing was changed. The owner must say
which layout is real.

**The finding.** `production/Dockerfile` line 5 is `COPY gate.mjs admin.html ... ./`. It
takes `gate.mjs` from the root of the build context. In this repository the file is
`production/gate.mjs`, and the root `.dockerignore` starts with `*` and lets nothing under
`production/` in.

| Build context | Result |
| --- | --- |
| Repository root (`-f production/Dockerfile .`) | `COPY gate.mjs` fails: the file is not at the root and is ignored |
| `production/` | `gate.mjs` is found, the application sources and `features/` are not |

The start command `CMD ["node","gate.mjs"]` and `gate.mjs` itself both expect `gate.mjs`
beside `server.js` in `/app`. Evidence: `docs/verification/builds.md`, sections 2 and 5.

**Layout A: the private bundle is flat.** The bundle step copies `production/gate.mjs` to
the root of the context, next to `server.js`, `features/`, `package.json`,
`package-lock.json` and `mount.sh`, and brings its own ignore file or none.

- [ ] Confirm that this is what the bundle does. If so the Dockerfile is right and **must
      not be changed**.
- [ ] Put the bundle step into the repository, so the build can be repeated and reviewed.
- [ ] Check that the bundle carries `features/` without test files and helpers. The root
      `.dockerignore` keeps out `features/**/*.test.*`, `features/**/fixtures`,
      `features/**/fixture.mjs` and `features/**/fake-*.mjs`; a bundle with its own ignore
      file needs the same four lines.

**Layout B: the bundle is the repository as it is.** Then the build has never succeeded
from this tree, and two lines fix it (`builds.md` section 5 simulated exactly this):

- [ ] `production/Dockerfile` line 5: `COPY gate.mjs admin.html ...` becomes
      `COPY production/gate.mjs admin.html ...`.
- [ ] `.dockerignore`: add `!production/gate.mjs` after `!feature-kit.js`.

Do not apply Layout B's lines while Layout A is in use, and do not copy `gate.mjs` to the
repository root to satisfy both.

**Either way, before the next production build:**

- [ ] Build the image and run it once closed (`MERCHANT_ACCESS` unset): `/health` must
      answer `{"ok":1,"merchantAccess":false}` and every other path 503.
- [ ] Verify both Dockerfiles use `node:24-bookworm-slim` and run the suite on Node 24.

## 8. App configuration, Shopify CLI and extensions

The Shopify CLI built four extensions for the isolated staging configuration.
Verify the following settings separately for the reviewed deployment.

- [ ] Copy `shopify.app.example.toml` to `shopify.app.toml` (or run
      `shopify app config link`), replace every `REPLACE_ME` value, and compare scopes,
      topics and URLs with the live app. Deploying a wrong file changes the live app for
      every installed store.
- [ ] Set the app URL in `extensions/prestockit-account/src/config.js` (it ships as
      `https://REPLACE_ME_APP_HOST`; with that value the block sends nothing and renders
      nothing). Staging and production each need their own value.
- [ ] Run `node extensions/storefront-source/build.mjs --check`, then `shopify app deploy`
      and release the theme app extension. Follow the release order in section 9: prove a
      cancellation and turn the flags on before the theme extension and the new agreement
      text are released.
- [ ] Commit the `uid` line the CLI writes into each `shopify.extension.toml` on the first
      deploy (account, POS, both Functions, the eleven Flow extensions). Without the
      commit, the next deploy from a clean checkout creates new extensions.
- [ ] On the review store, place the "PreStockIt manage preorder" block on the Order
      status page (Settings, Checkout, Customize).
- [ ] Nine extension names were shortened to fit Shopify's 30-character limit, and two
      translated block names to fit the theme limit of 25. The French and Spanish names
      had no native review.

When the feature is switched on:

- [ ] **Checkout rule for quantity caps** (`extensions/prestockit-cap-guard`). A
      `package.json` declaring `@shopify/shopify_function` `^2.0.1` was added and never
      installed: confirm you accept that dependency, run `npm install` there,
      `shopify app function typegen`, then deploy. The build section has no `command` and
      `path = "dist/index.wasm"`; only the first CLI build can confirm that file name and
      that `description = "t:description"` is accepted. Each store then activates the
      rule under Settings, Checkout, Checkout rules. Set `QUANTITY_CAPS_CHECKOUT_RULE=1`
      only after the Function was **seen refusing a preorder checkout**
      (`verification.md`, check 2). It is one statement for all stores; the server cannot
      check each store.
- [ ] **Market checkout rule** (`extensions/prestockit-market-guard`). Its TOML is an
      `.example` file. Rename it, install, deploy, and tell merchants to activate
      "PreStockIt market rule". Until then a buyer in an excluded market can still buy.
- [ ] **Flow** (`FEATURE_FLOW`). The deploy creates the 11 extensions under
      `extensions/flow-*`. Flow extensions are reviewed as part of app review, so deploy
      them before submission if Flow is to be in the first listing. `application_url`
      must be the HTTPS app host. The action field key is `variant`; an extension
      deployed earlier with `variant_id` must be redeployed.
- [ ] **POS** (`extensions/prestockit-pos`). Set `backend` in its `src/config.js`,
      deploy, add the tile to the POS smart grid on a test store, and allow staff
      accounts to use the app in POS.
- [ ] **Text alert block** ("Restock text alerts"). It is in the theme extension now. Add
      it to a product template on a development store and check it with text messages on
      and off.
- [ ] Merchant onboarding needs a step that links to placing the order status block and
      the optional theme blocks ("Cart payment terms", "Waitlist signup", "Restock text
      alerts", "Market notice", "Wholesale notice", the two quick blocks). None appears
      until the merchant adds it.

## 9. Environment for the reviewed deployment, and the merchant agreement

### 9.1 The agreement text changed, so its hash changed

The merchant documents in `agreement.js` now say the buyer cancels a preorder alone: a
new Terms section "Buyer cancellations and refunds", in which the merchant authorizes the
app to cancel and refund on its behalf, and matching wording in the Privacy Policy and
Data Processing Agreement. The document version is `2026-12-26.1`.

- [ ] Set `APPROVED_AGREEMENT_SHA256` to the new revision **in the same deployment as the
      code**. Production does not start with the old value. At this commit the revision
      is `01c352a98452d25c28158c3626b723d1c15e0803690e41ab2bf7be38252bed47`. Recompute it
      from the commit you release, because any later text change moves it:
      `node -e "import('./agreement.js').then(m=>console.log(m.acceptanceReview().revision))"`.
- [ ] Read the changed text before approving the hash. Setting the variable is the
      owner's statement that the documents were reviewed.
- [ ] Have counsel review "Buyer cancellations and refunds".
- [ ] Have every installed shop's owner (today: the pilot store) ready to re-accept at
      deploy time. Until a shop's owner accepts the new revision, its storefront block
      and alert signup are off and its emails are skipped.
- [x] **Buyer cancellation does not wait for re-acceptance (decided by the owner).**
      For a shop that has not accepted the current revision the emailed "Manage or
      cancel your preorder" link, the order status block and the cancellation worker
      pass (completion and confirmation email) keep working, as review requirement 5.4.8
      demands. Everything else stays gated. Have counsel confirm that the agreement
      covers cancelling and refunding for a shop between revisions.
      `features/_wiring/cancellation-agreement.test.mjs` pins this.
- [ ] Only if the per-order grant rule is switched on (`CANCELLATION_REQUIRE_GRANT=1`, off by default): verify continuing authority for all open orders before a revision changes. The historical grant must include explicit authority to cancel and refund. Record each approved hash and its exclusive order creation cutoff as described in [the rollover runbook](verification/cancellation-rollover.md). The old merchant-mediated wording does not qualify. Resolve any uncovered obligations before release. With the rule off, the recorded hashes still decide whether a shop between revisions keeps confirmation mail and payment reconciliation for its existing orders.
- [ ] Collect every further change to the merchant documents into one version per
      release, so merchants re-accept once. Still waiting for a version: the real support
      address (`agreement.js` says `support@example.test`), retention figures for the new
      features, and help or terms text for the sender and HTML template features.

### 9.2 Variables

- [ ] `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`, together, and only after
      checks 1, 4 and 5 in `verification.md` pass on a development store. In production
      the server refuses to start without both.
- [ ] `ACCEPTANCE_MODE=live`, `BETA_PLAN`, and the required configuration in `flags.md`
      section 3.
- [ ] `FEATURE_PLANS=1` once the plans in section 6 exist and `docs/verification/plans.md`
      section 2 has passed.
- [ ] `TRUST_PROXY_HOPS`: leave unset on Railway (the server then trusts one proxy), but
      confirm the number with `docs/verification/public-api.md` section 1 before
      `FEATURE_PUBLIC_API` goes on. See section 13.
- [ ] Follow the release gates G1 to G6 in `review-notes.md` section 6.1.

Variables per feature are in `flags.md` section 7. The ones that are a statement by the
owner and not just a setting:

| Variable | Set it only when |
| --- | --- |
| `DEPOSITS_STOREFRONT=1` | The current theme extension is deployed and the six storefront steps in `docs/verification/deposits.md` ("Owner actions") passed. A store still on an older extension version takes a deposit plan off sale |
| `QUANTITY_CAPS_CHECKOUT_RULE=1` | The cap Function was seen refusing a preorder checkout and is active on the stores that use caps |
| `KLAVIYO_DELIVERY=1` | A Klaviyo flow per metric has been tested. Without the flows, buyers receive nothing |
| `SUPPORT_CHAT_SCRIPT_URL` | A chat provider was chosen and its script had a security review: it runs inside the embedded admin with the merchant's session in scope |
| `MERCHANT_ACCESS=enabled` | App Store approval |

## 10. Storefront size budget: a decision

Shopify suggests at most 10 KB of compressed JavaScript for a theme app extension. The
extension is over that as a whole, and inside it per page. Sizes built on 2026-12-26
(`extensions/storefront-source/budget.mjs`); no per-asset limit was raised by the last
pass.

| Script | Loaded | Gzip bytes | Gzip budget | Raw bytes | Raw budget |
| --- | --- | --- | --- | --- | --- |
| `stock.js` | Preorder block, product pages | 3,932 | 3,940 | 9,941 | 10,000 |
| `cards.js` | Collection and featured badges | 2,393 | 2,400 | 5,189 | 5,200 |
| `review.js` | Offer and cart review blocks | 3,875 | 3,880 | 8,550 | 8,600 |
| `quick.js` | Only pages where a merchant added a quick block | 3,988 | 3,990 | 9,995 | 10,000 |
| `signup.js` | On demand, when a restock form is shown | 708 | 710 | 1,393 | 1,400 |
| `sms.js` | On demand, only on a store with text messages on | 1,232 | 1,240 | 2,907 | 3,000 |
| `terms.js` | Only where the Cart drawer terms embed is on | 2,921 | 2,930 | 5,997 | 6,000 |

- The three original block scripts together: 10,200 gzip bytes, 200 over 10 KB.
- Scripts a block's schema loads (`stock`, `cards`, `review`, `quick`): 14,188 of a
  14,210 limit. All seven scripts: 19,049 of 19,090.
- No single page loads them all. A product page loads `stock.js` (3,932, plus 708 if a
  restock form is shown and `FEATURE_SIGNUP` is on). A collection page with badges and quick cards loads 6,381.
- The developer embed adds about 5 KB of inline script outside these budgets, on stores
  that switch it on.
- Largest locale file: `th.json`, 14,088 of Shopify's 15,000 bytes. Liquid: 86,087 bytes
  of Shopify's 100 KB.

- [ ] Accept the per-page reading of the 10 KB suggestion, or ask for the scripts to be
      cut. A reviewer may measure the whole extension.
- [ ] `review.js` has 2 gzip bytes left and `stock.js` 18. Any further storefront change
      needs a raised budget or trimming first. One is already waiting: switching the
      scripts to full-sentence translations
      (`docs/verification/open-shared-edits.md`, S5-6), which fixes word order in several
      languages.
- [ ] Decide whether the developer embed's script moves into an asset.

## 11. Review material and legal documents

- [ ] Prepare the review store and fill in `review-notes.md` section 3: store URL,
      password, staff account, readable inbox, Bogus Gateway.
- [ ] Run `review-notes.md` section 4 end to end on a clean install
      (`docs/verification/compliance.md`).
- [ ] Record the screencasts in `review-notes.md` section 5 on desktop Chrome, Safari,
      Firefox and Edge, iPhone Safari and Android Chrome, after buyer cancellation works
      on the review store with the order status block placed.
- [ ] Re-read requirements 5.4.8, 5.4.9 and 5.4.17 on Shopify's page on the day of
      submission. The titles in the review notes were read on 2026-12-26.
- [ ] Complete the App Store listing, support address and demo store.
- [ ] Complete `data-processing.md` section 9: operator legal name, address and privacy
      contact, a real support address, Railway and Resend processing locations, and the
      transfer mechanism for EEA and UK data. Publish it at a public URL and link it from
      the listing.
- [ ] Update the privacy policy line "How to stop an alert", which still starts "contact
      the store" although the product page has a withdrawal code.

## 12. Open product decisions

Launch and review:

- [ ] **First publication.** In staging and production, publishing an offer
      immediately is refused unless an operator recorded a review of that product in
      `PILOT_CHANNEL_REVIEWS`. A merchant cannot record one. This is the largest gap to
      self-serve use. With `FEATURE_CHANNELS=1` a first publication also needs the
      merchant's channel check (under 24 hours old, warnings confirmed), which does not
      replace the operator review there. **A timed launch is different:** with
      `LAUNCH_SCHEDULER=1` and `FEATURE_CHANNELS=1` the merchant's check replaces the
      operator review, is made again right before the start, and a new warning holds the
      launch (`flags.md` section 1). Its Shopify queries are unverified
      (`verification/channels.md` step 10). Decide what replaces
      `PILOT_CHANNEL_REVIEWS`.
- [ ] **Defaults.** Every flag is opt-in. The finish plan said "make them default on";
      setting them in the production environment has the same effect.
- [ ] D4 Twilio, D5 support cover, D6 AI provider. The code assumes Twilio and Anthropic.

Money and stock:

- [ ] **Deposits on stores that are not Shopify Plus.** Shopify allows a custom amount on
      a mandate payment only for Plus, so the app always collects the whole remaining
      balance.
- [ ] **Deposit terms cannot be removed or changed once applied.** Only the balance date
      can change; otherwise the merchant pauses and republishes.
- [ ] **Changing a balance date** moves only the app's charge date. Shopify's payment
      schedule on existing orders and the buyer are not updated. Notify buyers, update
      the payment terms, or leave it.
- [ ] **Who may press "Collect now".** Any staff member with product edit and order read
      access today. Shopify's own permission is `pay_orders_by_vaulted_card`.
- [ ] **Deposit wording is neutral for a whole product.** If any plan of a product
      charges less than the full price, the selector, the confirmation box and the cart
      reminder stop saying "pay in full" for every variant, because many themes change
      variant without re-rendering the block. The exact amounts still follow the variant.
- [ ] **Quick view and deposits.** The quick-view dialog sends a deposit plan's buyer to
      the product page.
- [ ] **Orders past a backorder cap** are listed for the merchant and never cancelled or
      refunded automatically.
- [ ] **Checkout rule failure.** If the cap Function fails to run, checkout continues.
      Block instead?
- [ ] **Presale from stock in the dashboard.** The draft list in `admin.html` offers only
      sold-out products, so parity row 29 has no path through the main screens.
- [ ] **Publishing at the order limit.** At a plan limit the storefront stops offering,
      but a merchant can still publish offers.
- [ ] **Plan tier calls** in `features/plans/gates.js`: a deposit needs Lite although row
      12 is Free; fulfillment actions are Lite although row 34 is Free; the order
      confirmation is Free although row 39 is Lite, because it carries the link every
      plan needs; a reply-to address is Free and a sender domain is Lite. AI assist and
      the alert triggers follow their matrix rows.
- [ ] **Plans fail open for pausing and closed for charging.** With no verified plan, or
      one not verified for 24 hours, nothing is paused and nothing is billed. A cancelled
      order stays counted. Delay notices are not metered.
- [ ] **A waitlist import at the alert limit.** Storefront signups stop at the limit; an
      import does not.
- [ ] **How SMS is charged.** Segments are recorded and count toward the plan's alert
      allowance. With `FEATURE_PLANS` and the `sms_segment` meter on the plan, each
      segment is also billed through Shopify at the meter's price (see
      `verification/sms.md`, "Billing through Shopify"). Decide whether a text should
      both use up the alert allowance and carry the segment charge, and whether texts
      sent during a trial (never billed by Shopify) should be allowed.

Buyers and consent:

- [ ] **SMS marketing consent.** Nothing collects it. The tick box covers one restock
      text. Klaviyo SMS (row 77) cannot work until something does.
- [ ] **SMS consent text in three languages.** The server records consent in English,
      French and Spanish wording, so the other 21 storefront languages see English. This
      is the one buyer text not in all 24 locale files.
- [ ] **Delay emails in the buyer's language.** No buyer language is read from Shopify
      for delay mail (row 73). A product and privacy decision.
- [ ] **Full-sentence email templates.** Switching `mail.js` to them fixes word order in
      several languages but changes the English delay line with every flag off and uses
      72 unreviewed strings (`open-shared-edits.md`, S5-4).
- [ ] **Reminders and the word "one".** The storefront says "you'll receive one restock
      email" and the waitlist block "We will email you once". With reminders on, a
      subscriber can receive up to 3 more. Decide the wording before reminders go on.
- [ ] **Retention periods for signup.** 365 days for a consent record and 3 days for an
      unconfirmed request were the team's choice.
- [ ] **Re-import after an erasure.** After `customers/redact` the import forgets the
      buyer, as required, so the same file could enrol them again. Keeping a keyed
      suppression hash needs a legal decision.
- [ ] **Re-subscribing in Klaviyo.** A buyer who unsubscribed in Klaviyo and later gives
      new consent on our form is subscribed again. A withdrawal on our side is not passed
      to any provider, and `customers/redact` does not delete the provider's profile.
- [ ] **A refused cancellation** shows "try again, and if it keeps failing contact the
      store". There is no automatic escalation to the merchant.
- [ ] **Shipped just after a cancellation.** If the warehouse fulfils between the app's
      check and Shopify's cancellation, both happen. Not yet explained to merchants
      outside the dashboard help.
- [ ] **Markets.** Signup rules per market are presentation only, the market ship date
      does not change Shopify's purchase option label, and a market with extra ship days
      cannot be combined with the Cart review block. Accept for launch?
- [ ] **Quick cards and 5.4.16.** The card dialog shows the amount, "pay in full today"
      and the ship date, not the selling plan's name.

Platform:

- [ ] **Metafields readable by other apps.** App-owned metafields are readable by themes
      only. A merchant-owned namespace would open them to other apps and the Storefront
      API but gives up write exclusivity. Before `FEATURE_METAFIELDS` is ever turned off
      for good, each store must switch the feature off in its panel, or values go stale.
- [ ] **Bulk operations for catalog rules.** Not used; a very large catalog can take tens
      of minutes.
- [ ] **Batch check and pending siblings.** The batch check accepts a variant whose
      sibling has a pending offer; the rule path refuses the product.
- [ ] **API keys or OAuth for Klaviyo and Mailchimp.** Both push OAuth for publicly listed
      integrations. OAuth is not built.
- [ ] **AI effort level.** Defaults to low for speed. Copy quality in three languages has
      not been judged. AI assist has no separate plan limit beyond its rate limits.
- [ ] **Review prompt.** It fires on the first redraw after a result in the last 30
      days, and a ticket holds it back for 14 days whether or not it was answered.
- [ ] **Publishing `api.md`, `metafields.md` and `theme-developer.md`** on a public docs
      site. They are repository markdown only. `compatibility.md` (bundle apps) has no
      row tested on a store: test it or label it untested first.
- [ ] **"Send restock alerts now" in Flow** releases pacing and forces a fresh stock
      reading. It does not alert when Shopify says the variant cannot be bought.

Closed in code since the last version of this file: refunds now come out of attributed
revenue; the per-address limit on the public API has a proxy setting; the channel warning
stops a first publication; requested units have a per-shop switch.

## 13. Behaviour that changed in the last passes: confirm or reverse

Each was a judgement call made while applying shared edits.

- [ ] **`price.active` may be false only with `FEATURE_PLANS=1`.** An earlier pass
      accepted it with every flag off as well. That was reversed, so behaviour with every
      flag off is what it was: a free-plan subscriber whose plan price was edited is
      refused ("Could not verify a matching free plan"). To accept such subscribers
      without the plan tiers, change `item.price?.active === true` in the non-tiered
      branch of `entitlement()` to a boolean check and record it in `flags.md` as an
      intended flags-off change. Until then: no price edits on a published plan while
      `FEATURE_PLANS` is unset (section 6).
- [ ] **The server trusts one proxy on Railway without any setting.** If Railway has more
      than one hop, the public API sees one shared address and blocks it outright after
      30 failed keys, locking out every caller. `TRUST_PROXY_HOPS=0` restores the old
      shared mode. On another host, or with a CDN in front, set the real number (0 to 3).
- [ ] **Requested units are off per shop until the owner switches them on.** With
      `REQUESTED_UNITS=1`, a shop that showed the field loses it until its owner ticks
      "Let shoppers say how many units they want" in the dashboard. Chosen so the server
      accepts a quantity only where the merchant asked for it.
- [ ] **A deposit publish whose terms Shopify does not confirm stays pending.** The plan
      is not recorded or offered, and `/health` turns 503 after five minutes, as for any
      publish that cannot be verified.
- [ ] **A failed cancel in the order status block** now shows a "failed" view with a retry
      that re-reads the order, not the button again. The heading and the portal link in
      that block are both "Manage or cancel your preorder", so the phrase appears twice.
- [ ] **The Flow action field was renamed** from `variant_id` to `variant`.

## 14. Before production opens to merchants

- [ ] Verify a sending domain in Resend for `MAIL_FROM`.
- [ ] Turn on Resend delivery callbacks: `RESEND_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SOURCE`,
      `RESEND_WEBHOOK_SENDER`. Without them the app cannot show delivered versus
      accepted.
- [ ] Set the launch flags you want from `flags.md` section 6. Leave `LAUNCH_SCHEDULER`
      unset until `verification/channels.md` step 10 has passed.
- [ ] `PLACEMENT_URL` and `PLACEMENT_TOKEN` (32 characters or more) for the storefront
      inspector that checks the Preorder block before a publish. The inspector service is
      not in this repository.
- [ ] Record `PILOT_CHANNEL_REVIEWS` for each product that goes live, until section 12's
      first decision is made.
- [ ] Decide support cover (D5): who answers, the response-time target and the hours. Set
      `SUPPORT_EMAIL` to the monitored inbox. Parity rows 104 and 105 are staffing.
- [ ] Schedule database backups and run one restore drill (`staging-backup.js`,
      `staging-restore.js`).
- [ ] Run one replica. Every rate limit is kept in the memory of one process.
- [ ] Set `MERCHANT_ACCESS=enabled` on production only after App Store approval.

## 15. Provider accounts

### Resend

- [ ] Verified sending domain for `MAIL_FROM` (section 14).
- [ ] For `FEATURE_SENDER`: a full-access key in `RESEND_DOMAINS_KEY`. A sending-only key
      is refused.
- [ ] Check that the sending key is not restricted to the app's own domain, or mail from
      a merchant's verified domain is refused.
- [ ] Check the plan's limit on the number of domains: one Resend domain per merchant
      sending domain.
- [ ] Confirm the production container can make outbound DNS lookups. The ownership check
      uses them.
- [ ] Commission an independent security review of the HTML sanitiser
      (`features/html-templates/sanitize.js`) before `FEATURE_HTML_TEMPLATES` goes on. It
      is hand-written.

### Twilio (D4)

- [ ] Create the account and a Messaging Service, sign the contract.
- [ ] Register senders: A2P 10DLC or toll-free verification for the US, and the Canadian
      requirements. This takes weeks, so start early.
- [ ] Set the Messaging Service's inbound request URL to `<APP_URL>/f/sms/inbound` (HTTP
      POST). `APP_URL` must be exactly the URL Twilio calls or signatures fail.
- [ ] Decide who answers HELP. If Twilio's Advanced Opt-Out also replies, set
      `SMS_HELP_REPLY=0`.
- [ ] Confirm the price table (`features/sms/prices.json`). Only the US and Canada are
      priced, so only they can be texted.
- [ ] Legal review of the consent wording (`features/sms/messages.js`) and of sending
      order confirmations on Shopify SMS marketing consent.
- [ ] For merchant link domains: each domain must be added as a custom domain at the host
      so it gets a certificate. The app only checks the CNAME.

### Klaviyo, Omnisend, Mailchimp

- [ ] Open a developer or test account with each and run `docs/verification/marketing-sync.md`.
- [ ] Write merchant documentation: the Klaviyo key needs scopes `accounts:read`,
      `lists:read`, `lists:write`, `profiles:write`, `subscriptions:write`,
      `events:write`. For delivery mode the merchant must build one flow per metric
      filtered on "SendMessage is true".
- [ ] Name the three providers in the privacy policy and data-processing terms as
      merchant-directed recipients of buyer email addresses (and, for Klaviyo events,
      order name and phone).

### Anthropic (D6)

- [ ] Create an API key and set `ANTHROPIC_API_KEY`.
- [ ] Confirm the account can use the default model (`ASSIST_MODEL`) with structured
      outputs and the fallback beta. If the beta is refused, set `ASSIST_FALLBACKS=0`.
- [ ] Set a spend limit on the workspace. The in-app limits are per shop, not global.
- [ ] Decide whether the privacy policy and listing must name Anthropic as a processor of
      merchant-written descriptions. No buyer data is sent.

### Live chat

- [ ] Choose a provider or leave it off. No provider is integrated or tested.

## 16. Translations and wording

- [ ] Commission native review of the 21 machine-translated languages, in this order:
      German, Italian, Dutch, Brazilian Portuguese, Japanese, then the rest.
      `docs/verification/i18n.md` part C says what to read first in each language, and
      `translations.md` holds the status table to update. The disclosures with legal
      meaning come first: full payment today, the ship date is an estimate, an alert
      reserves nothing, the refund goes to the original payment method, the buyer can
      cancel before shipping.
- [ ] Review first, in every language including French and Spanish: the two deposit
      sentences and the other seven keys added to all 24 theme locale files in the last
      pass. They are machine translated everywhere except English.
- [ ] Native review of the French and Spanish written by the teams: cancellation page,
      order status block, confirmation email, task list, signup pages, feature panels,
      the theme-editor labels, the shortened extension names. In Spanish, "reserva" is
      the word for preorder in buyer text, and the cancel link is «Gestionar o cancelar
      tu reserva» everywhere; two reviewed flags-off strings (`mail.delay`,
      `mail.delaySubject`) still say "pedido anticipado".
- [ ] Have the waitlist import attestation and the rule "the original opt-in time becomes
      the request age" reviewed for the consent guide and merchant terms.
- [ ] Update the privacy policy and data-processing terms for signup: optional first
      name, marketing consent records kept 365 days, unconfirmed signups kept 3 days,
      consenting signups shared with Shopify as customers.
- [ ] Publish the merchant explanation of how the quantity cap works
      (`features/quantity-caps/DESIGN.md` and the panel intro are the source).
- [ ] Write help and merchant-terms text for the sender and HTML template features.
