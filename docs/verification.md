# Dev-store verification: index

Start with the [version 32 development-store results](verification/blue-activation.md) for current outcomes and remaining work. The feature runbooks include historical instructions for earlier versions.

Updated 2026-12-26, after all 24 feature teams, the six hardening sessions and the two
shared-edit passes were merged.

See [the latest test and staging evidence](../TESTING.md). The checks below describe the original integration plan. A unit test is not proof that a provider or a store accepted a request. Record an observed result for each live case.

How to use it:

- Section 1 is the ten checks that matter most, in order. Do them first.
- Section 2 is what to run once before any feature.
- Section 3 lists every feature with its flag and its detail file in
  `docs/verification/`. The detail file has the steps, what must be seen, and the API
  details that were written from documentation or memory.
- Do the owner setup for a feature first (`owner-tasks.md`: scopes, topics, keys).
- When every step for a feature passes, set its flag and change its rows in
  `parity-matrix.md` from Flagged to Built.
- Shared-file edits that are still open are in
  [`verification/open-shared-edits.md`](verification/open-shared-edits.md).

Common setup: a development store with the app installed from the real app configuration,
the Bogus Gateway (Shopify Payments in test mode for deposits and caps), a readable buyer
inbox equal to `QA_INBOX` on staging, a product with a sold-out variant and an in-stock
variant, and an ordinary in-stock product.

## 1. The ten most important checks

| # | Question | Why it matters | Where |
| --- | --- | --- | --- |
| 1 | **Does `orderEditCommit` refund by itself?** Cancel the preorder line of a mixed order and count the refunds, at once and again after ten minutes | Shopify's documentation does not say. The engine assumes it does not: it reads the order after the commit and sends its own `refundCreate` for what is still owed. If Shopify also refunds a moment later, the buyer is refunded twice. If a second refund appears, stop and keep `FEATURE_CANCELLATION` off | [cancellation.md](verification/cancellation.md) section 1 |
| 2 | **Do checkout validation Functions run on a preorder checkout?** Deploy `prestockit-cap-guard`, activate it, try to buy more than the per-order limit of a preorder | Shopify's reference for the Cart and Checkout Validation Function API lists "Pre-order and Try Before You Buy: Not supported". If that is literal, the quantity cap cannot be enforced at checkout: one order can take any quantity and only the automatic pause protects a cap. The market checkout rule fails the same way. `QUANTITY_CAPS_CHECKOUT_RULE=1` may be set only after the Function was seen refusing a preorder | [quantity-caps.md](verification/quantity-caps.md) section 1, [markets.md](verification/markets.md) section 1 |
| 3 | **Deposit balance charging: one balance, one charge.** Let a balance fall due, then force a lost answer and a declined card | The app charges a buyer's saved payment method. A wrong mandate ID, a repeat without the idempotency key, or a charge during a pending cancellation takes money that is not owed. The mandate source, the payment-terms fields and the failed-payment shape are all from documentation | [deposits.md](verification/deposits.md) sections 1 to 4 |
| 4 | **Does the order status block work inside Shopify at all, and only for the order's own customer?** | Requirement 5.4.9. The extension has never run in Shopify. The session token must carry the customer in `sub` (needs `read_customers` and protected customer data), network access must be approved, and another customer's order must answer 404 | [account-ext.md](verification/account-ext.md) steps 1 to 5 |
| 5 | **Does every preorder buyer get the confirmation email with a working cancel link**, including an order not paid at checkout? | Requirements 5.4.8 and 5.4.9. The storefront and the merchant terms already promise this link. `orders/create` covers orders that `orders/paid` does not | [order-mail.md](verification/order-mail.md) steps 1 and 5, [cancellation.md](verification/cancellation.md) section 2 |
| 6 | **Presale from stock: does Shopify refuse the sale that would pass zero?** Four checkouts at once for two units | The exact cap mode rests on Shopify refusing atomically a variant set to deny oversell with a plan that reserves on sale. If it does not, the app oversells | [quantity-caps.md](verification/quantity-caps.md) section 2 |
| 7 | **What does a live `activeSubscription` look like, and do usage events bill once?** | Decides whether `FEATURE_PLANS` may go on and whether overage may be offered. The plan fields and the way usage meters appear are from the reference only. A shape the code does not expect leaves a paying merchant without a recognised plan | [plans.md](verification/plans.md) sections 2 and 3 |
| 8 | **Do the theme blocks render and sell correctly in a real theme?** Preorder block (pay in full and deposit wording), cart review, waitlist, text alert block, quick cards, market notice. Run the Liquid render tests (`PS_THEME_RENDER`) and `shopify app build` | No Liquid block has ever been rendered and no extension was built by the Shopify CLI. A deposit plan sold with pay-in-full wording, or a block that does not render, reaches buyers directly | [builds.md](verification/builds.md), [deposits.md](verification/deposits.md) "Owner actions", [placement.md](verification/placement.md) |
| 9 | **Which caller address does the deployed app see?** | The server trusts one proxy hop on Railway without any setting. If the real number is higher, every public API caller shares one address and one stranger can lock out every key after 30 failures. If it is lower, a caller can invent its own address | [public-api.md](verification/public-api.md) section 1 |
| 10 | **Double opt-in and the consent the app writes to Shopify customers** | `FEATURE_SIGNUP` sets email marketing consent on real customers. A wrong state, or overwriting a later unsubscribe, is a consent fault. The customer fields and the duplicate-email error are unverified | [signup.md](verification/signup.md) steps 1 to 5 |

Checks 1, 4 and 5 block App Store submission. Checks 2, 3 and 6 decide whether money and
stock features may be switched on at all.

## 2. Once, before any feature

1. Run the full test suite on a quiet machine: `node --test`. Expect exactly one failure,
   "delivery rehearsal only accepts the fixed shop…" (it needs a private fixture). A few
   timing-sensitive tests failed for several teams under heavy load and passed alone:
   rerun a failing file by itself before treating it as real. Use
   `node --test "features/<name>/*.test.mjs"` for one feature; a bare directory is not
   discovered on this Node version.
2. Run the Liquid render tests with `@shopify/theme` installed and `PS_THEME_RENDER` set
   (`cancellation-contact.test.mjs`, `theme-custom-cart.test.mjs`). Their expectations
   were updated by hand and never run.
3. Run `shopify app build`. No extension was ever bundled by the Shopify CLI. The two
   checkout Functions declare `@shopify/shopify_function` in a `package.json` that was
   never installed.
4. Build both Docker images and start them. They were only simulated
   ([builds.md](verification/builds.md) section 5). The production image needs the
   owner's answer first (`owner-tasks.md` section 7).
5. Run `node extensions/storefront-source/build.mjs --check`.
6. Start the app with every flag on against the dev store and load the dashboard. This
   was done locally with stand-ins before Markets, quick cards and the storefront check
   were merged, and was not repeated with `FEATURE_MARKETS`, `FEATURE_QUICK_CARDS` and
   `FEATURE_STOREFRONT_CHECK`.

## 3. Every feature and its detail file

Ordered by what blocks submission, then money and stock, then the rest.

| Feature | Flag | Detail file | The point most likely to fail |
| --- | --- | --- | --- |
| Buyer cancellation | `FEATURE_CANCELLATION` | [cancellation.md](verification/cancellation.md) | The mixed-order refund (check 1). Also multi-currency refunds and a fulfillment racing a cancellation |
| Order confirmation and delay email | `FEATURE_ORDER_MAIL` | [order-mail.md](verification/order-mail.md) | Order fields read from the API version the app pins; the ship date is parsed from the plan name |
| Order status block | `FEATURE_CANCELLATION` (server side) | [account-ext.md](verification/account-ext.md) | Never ran inside Shopify. Signed-out buyers see a sign-in prompt only if the page reports the selling plan |
| Review wording and review notes | none | [compliance.md](verification/compliance.md) | `review-notes.md` section 4 has never been run end to end |
| Builds, extensions, storefront assets | none | [builds.md](verification/builds.md) | The production image, the Function builds, `uid` lines |
| Plans and metering | `FEATURE_PLANS` | [plans.md](verification/plans.md) | The subscription shape and usage meters (check 7) |
| Quantity caps, presale from stock | `FEATURE_QUANTITY_CAPS` | [quantity-caps.md](verification/quantity-caps.md) | Checks 2 and 6 |
| Deposits and promotions | `FEATURE_DEPOSITS`, `DEPOSITS_STOREFRONT` | [deposits.md](verification/deposits.md) | Check 3, and the storefront steps before `DEPOSITS_STOREFRONT=1` |
| Fulfillment holds | `FEATURE_FULFILLMENT` | [fulfillment.md](verification/fulfillment.md) | Whether Shopify lets a still-scheduled fulfillment order be held (step 1) |
| Signup quality | `FEATURE_SIGNUP` | [signup.md](verification/signup.md) | Check 10 |
| Alert triggers | `FEATURE_ALERT_TRIGGERS` | [alert-triggers.md](verification/alert-triggers.md) | `publishedAt` for scheduled publication and password-protected stores |
| Sender and HTML templates | `FEATURE_SENDER`, `FEATURE_HTML_TEMPLATES` | [messaging.md](verification/messaging.md) | No live Resend domain call was ever made; the HTML sanitiser has had no independent review |
| Languages, Translate & Adapt | `FEATURE_I18N` | [i18n.md](verification/i18n.md) | Whether Shopify offers the shop metafields for translation (step A.1). If not, the mechanism must change |
| Channels, B2B, POS, bundles | `FEATURE_CHANNELS` | [channels.md](verification/channels.md) | Whether a POS session token has the claims the server expects (step 1); a draft order line for a plan-only product (step 3) |
| Shopify Flow | `FEATURE_FLOW` | [flow.md](verification/flow.md) | The eleven extensions were never deployed; the action field key is now `variant` |
| Klaviyo, Omnisend, Mailchimp | `FEATURE_KLAVIYO`, `FEATURE_OMNISEND`, `FEATURE_MAILCHIMP`, `KLAVIYO_DELIVERY` | [marketing-sync.md](verification/marketing-sync.md) | Request bodies never sent to a real account; re-subscribe behaviour |
| Text messages | `FEATURE_SMS` | [sms.md](verification/sms.md) | No duplicate text after a lost answer; the text alert block in a real theme |
| Markets | `FEATURE_MARKETS` | [markets.md](verification/markets.md) | Check 2: the market checkout rule |
| Quick cards, storefront check | `FEATURE_QUICK_CARDS`, `FEATURE_STOREFRONT_CHECK` | [placement.md](verification/placement.md) | Card detection on real Dawn and Horizon markup |
| Catalog rules | `FEATURE_CATALOG_RULES` | [catalog-rules.md](verification/catalog-rules.md) | Query cost and duration on a large store (steps 1 and 6) |
| Digests, attribution, waitlist import, subscriber records | `FEATURE_DIGESTS`, `FEATURE_ATTRIBUTION`, `FEATURE_WAITLIST_IMPORT`, `FEATURE_SUBSCRIBERS` | [reporting.md](verification/reporting.md) | Real `orders/paid` and `refunds/create` payload fields |
| Public API | `FEATURE_PUBLIC_API` | [public-api.md](verification/public-api.md) | Check 9; one signup from a Hydrogen app |
| Metafields | `FEATURE_METAFIELDS` | [metafields.md](verification/metafields.md) | Every Admin API shape, and `$app:prestockit` in queries |
| Advanced theme mode | none (theme embed) | [theme-developer.md](verification/theme-developer.md) | `:has()` rules and CSS specificity in a real browser |
| AI assist | `FEATURE_ASSIST` | [ai-assist.md](verification/ai-assist.md) | No real request was ever sent |
| Support, milestones, switch guide | `FEATURE_SUPPORT`, `FEATURE_MILESTONES`, `FEATURE_SWITCH` | [support.md](verification/support.md) | The review prompt against real App Bridge, on a store that is not a development store |
| Task list and the older flags | `TASK_LIST`, `CAMPAIGN_TOOLS`, `ENABLE_ORDER_EXPORTS`, `ENABLE_DEMAND_PLANNER`, `MAIL_TEMPLATES`, `ORDER_TAGS`, `DASHBOARD_TOOLS`, `INBOUND_PLANNING`, `INVENTORY_RULES`, `REQUESTED_UNITS` | [tasklist.md](verification/tasklist.md) | In a production configuration these were tested for reach only. Run one full operation of each on staging. Keep `LAUNCH_SCHEDULER` unset |

## 4. Storefront wording, with no detail file of its own

These steps belong to the theme extension as a whole. Do them with check 8.

1. On a preorder product page open "How to cancel a preorder". Expect the self-service
   wording in English, French, Spanish and at least German and Japanese.
2. Watch the network tab on a page with a restock form. Expect `signup.js` once, on
   demand. With `FEATURE_SIGNUP` off expect one 404 from the options request and the form
   still working; check that a 404 through the app proxy is small and not a full theme
   page. On a store without text messages, expect `sms.js` never to be requested.
3. Submit the alert form at once on page load, before `signup.js` arrives. Expect the
   signup to succeed through the built-in route.
4. Add the "Cart payment terms", "Waitlist signup", "Restock text alerts", "Market
   notice" and "Wholesale notice" blocks in the theme editor. Expect each to render, with
   French and Spanish editor labels where they exist.
5. Switch the storefront through several of the 21 machine-translated languages and look
   for broken word order where a string is joined to a value (ship date, price "each",
   countdown). Polish, Czech and Romanian are the likely problems. The scripts still
   join fragments (`verification/open-shared-edits.md`, S5-6).
6. With requested units on (`REQUESTED_UNITS=1`) check the quantity field appears only
   on a shop whose owner ticked "Let shoppers say how many units they want".

## 5. Combinations no test covers

1. Quantity caps and deposits on the same variant.
2. A full production-mode worker pass with `KLAVIYO_DELIVERY=1` and a delay notice.
3. `FEATURE_SENDER` on with the built-in restock and delay paths, through the real worker.
4. Two replicas: every rate limit is per process and is not shared.
5. Markets with the Cart review block (known to be incompatible when a market has extra
   ship days) and markets with quick cards (badges and cards are not market-aware).
6. Every feature flag on at once on a real store.
