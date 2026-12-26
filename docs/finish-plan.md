# PreStockIt: plan to finish and ship

Written 2026-12-26. Sources: the code in this repo, the Railway deployment, the STOQ
case-study spreadsheet, Shopify Developer Support's reply on requirement 5.4.8, and the
Shopify docs read on the same day.

## 1. Goal and milestones

| Milestone | Outcome | Gate to exit |
|---|---|---|
| **M1 Submit** | App passes App Store review and production opens to merchants | Every item in section 3 done, review submitted |
| **M2 Compete** | A merchant on STOQ Free or Lite can switch without losing a workflow they use daily | Section 4 done, first 10 external merchants live |
| **M3 Expand** | Deposits, SMS, more channels | Section 5, each item its own go/no-go |

M1 is the only milestone with a hard external blocker. Build it first and do not let M2
work delay it.

## 2. Decisions needed from the owner

Recommendations are in bold. Teams can start M1 without waiting on any of these except D1.

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Buyer cancellation window | Until fulfillment starts / until N days before ship date / always | **Until any preorder unit on the line is fulfilled.** Simplest rule that is honest and needs no merchant setting |
| D2 | Refund method on buyer cancel | Original payment method / store credit / merchant chooses | **Original payment method only** in M1. Store credit is a merchant setting in M2 |
| D3 | Paid plans at launch | Free only / Free + paid tiers | **Free + two paid tiers** through Shopify managed pricing. Requirement 1.2.3 only needs plan changes to work, and a paid tier is what funds the rest |
| D4 | Sold-out-only rule | Keep / allow mixed stock with a quantity cap | **Keep for M1, relax in M2.** It is the reason we avoid STOQ's overselling complaints |
| D5 | Deposits | M2 / M3 / never | **M3.** Needs payment-mandate scopes and balance capture, which is the source of STOQ's worst reviews |
| D6 | Languages | Stay at 3 / expand | **Move strings to Shopify Translate & Adapt in M2** instead of hand-maintaining more locales |

## 3. M1 Submit: App Store blockers

### 3.1 Buyer self-cancellation (requirement 5.4.8)

**What Shopify requires.** An app-owned flow where the buyer cancels a preorder with no
merchant step. Shopify's customer-account cancellation request does not count, and neither
does a contact-the-store fallback. There is no exemption for pay-in-full.

**What we have today.** Nothing that qualifies. The app points buyers at Shopify's
"Cancel items" request or a contact page in these places, all of which must change:
`delays.js:272`, `mail.js:1100` and `mail.js:1112`, the `cancel_contact` and
`cart_reminder` settings in `extensions/preorder/blocks/preorder.liquid`, the cancellation
article in `help-admin.html`, and the merchant terms in `agreement.js:353`.

**Design.**

1. **Entry points** (two, so review can find one without email access):
   - A "Manage preorder" link in an app-sent preorder confirmation email and in every
     delay email.
   - A Customer Account UI extension on the order status page with a "Cancel preorder"
     action. This also covers 5.4.9.
2. **Portal page** served through the existing app proxy at
   `/apps/stock-options/preorder/:token`. It shows the order's preorder lines, ship date,
   amount to be refunded and a confirm step. No login needed from the email link.
3. **Authorization.** An HMAC token bound to shop, order ID and a per-order nonce, built
   the same way as `alert-link.js`. The token never carries buyer data and is not the
   delivery idempotency key. The customer-account path uses the extension's session token
   and checks the order belongs to that customer.
4. **Eligibility**, re-read from Shopify at confirm time, never from our cache:
   order not cancelled, line carries a selling plan this app owns
   (`verifyOwnedGroup` in `shop.js`), line has unfulfilled quantity, rule D1 holds.
5. **Execution.**
   - Order contains only our preorder lines: `orderCancel` with `reason: CUSTOMER`,
     `restock: true`, `refundMethod.originalPaymentMethodsRefund: true`,
     `notifyCustomer: true`. The mutation is asynchronous, so poll the returned job.
   - Mixed order: `orderEditBegin`, `orderEditSetQuantity` to 0 with restock on each
     preorder line, `orderEditCommit`. Then refund the removed amount.
   - **Open technical risk:** Shopify's order-edit guide does not say the commit refunds
     automatically. It only says a balance "might need to be refunded". Team A1's first
     task is a dev-store proof of what happens, and a `refundCreate` step if it does not.
6. **Safety**, following the pattern already used for selling plans:
   - A `cancellations` table records intent before the Shopify write and the outcome after.
   - An unconfirmed write is never sent twice. The worker reconciles by reading the order.
   - One cancellation per order at a time, rate limits per token and per shop.
   - The buyer sees one of three end states: cancelled and refunded, already cancelled,
     no longer eligible (with the reason).
7. **Merchant side.** No approval step. The merchant gets a notice after the fact, a
   "Buyer cancellations" list in the orders report, and the order tag if tagging is on.
8. **Scopes and webhooks.**
   - Add `write_orders`, `write_order_edits`, `read_all_orders`. Orders older than 60 days
     cannot be edited without `read_all_orders`, and preorders are often older than that.
   - Subscribe to `orders/paid` unconditionally (today it is only handled when
     `ORDER_TAGS=1`), plus `orders/cancelled`, `orders/edited` and `refunds/create`.
   - Each new scope needs a written justification for review (requirement 5.4.3).

**Done when:** on a dev store, a buyer cancels a full preorder order and the preorder
lines of a mixed order from both entry points, on desktop and mobile, and the money is
back on the test payment method with no admin action.

### 3.2 Other review requirements

| Req | Requirement | State | Work |
|---|---|---|---|
| 5.4.1, 5.4.4 | Buyer-view screencasts on all supported browsers | Missing | Record after 3.1 lands. Human task |
| 5.4.3 | Scopes match purchase-option use | Unknown, no `shopify.app.toml` in repo | Commit the app config, audit scopes, write justifications |
| 5.4.6 | Manage plans from the Admin product page | Built | Verify on a clean install |
| 5.4.9 | Portal link on order status page and in an email | Missing | Delivered by 3.1 |
| 5.4.10, 5.4.16 | Price, charge timing and plan name on product and cart | Built | Screenshot evidence |
| 5.4.17 | Tell buyers about delays | Built (`delays.js`) | Add the cancel link. Add consent handling for delays over 30 days: the delay email must offer cancel-and-refund |
| 5.4.19 | Variant-level selection | Built | None |
| 1.2.1 to 1.2.3 | Shopify billing, plan changes work | Partly. `billing.js` only accepts a $0 plan | See 3.3 |
| 5.1.1 to 5.1.3 | Theme app extension, onboarding with deep link | Built | Verify deep link on a fresh theme |
| 5.1.5 | Data collected on the storefront reaches the merchant | Built for owners | Confirm non-owner staff with the right permission can see signups |

### 3.3 Billing and plans

- Define plans in Shopify managed pricing (D3). Human task in the Partner Dashboard.
- Rewrite `entitlement()` in `billing.js` to return a plan tier, not a yes/no on a single
  $0 handle. Keep the fail-closed behaviour.
- Meter the two things STOQ meters: preorder orders per month and alerts sent per month.
  `freePlanUsage` in `reports.js` already counts mail jobs. Add order counts.
- Show usage and the limit in the dashboard, and warn before a limit is reached. This is
  a direct answer to STOQ's "unexpected plan change" one-star review.
- Decide what happens at the limit. Recommendation: new preorders pause, existing orders
  and alerts already queued are never affected.

### 3.4 Production readiness

- Commit `shopify.app.toml` (scopes, webhooks, app proxy, extensions) so the install is
  reproducible.
- Remove the single-store lock for production. `permitted()` in `server.js` already only
  restricts staging. Confirm nothing else hard-codes the dev store.
- Turn on Resend delivery webhooks (`RESEND_WEBHOOK_SECRET`). Without it the app cannot
  show delivered versus accepted.
- Per-merchant sender: at minimum a merchant reply-to address. Today `MAIL_FROM` is global.
- Decide the merchant agreement gate. Signing through SignuDoc before first use is heavy
  for a self-serve App Store install. Recommendation: replace with in-app terms acceptance
  (`ACCEPTANCE_MODE` already exists) and keep SignuDoc for the pilot store only.
- SQLite on one Railway volume with one replica is fine for launch. Add a scheduled backup
  and a restore drill (`staging-backup.js`, `staging-restore.js` exist). Revisit at about
  500 shops.
- Flip `MERCHANT_ACCESS=enabled` on production only after review approval.
- App listing, privacy policy, support address, demo store. Human tasks.

## 4. M2 Compete: gaps against STOQ that block switching

Ordered by how often the capability shows up in STOQ's Free and Lite tiers and reviews.

| # | Capability | Why it matters | Size |
|---|---|---|---|
| C1 | Turn on what is already built: email template editor, order tags, launch scheduler, CSV exports, requested units | Code exists behind flags. Needs QA and removal of pilot-only restrictions | S |
| C2 | Preorder on mixed-stock products with a quantity cap (D4) | Biggest functional limit today. Needs an oversell-safe counter tested under concurrent checkouts | L |
| C3 | Preorder confirmation email, editable and translated | STOQ Lite feature. The email itself ships in M1; this adds the editor | S |
| C4 | Waitlist import from another app | The migration panel validates a CSV but imports nothing. Needs consent provenance on each row | M |
| C5 | Shopify Flow triggers and actions | Listed on STOQ Free. Cheapest integration, unlocks the rest for merchants | M |
| C6 | Klaviyo list sync and event push | Most-mentioned integration in reviews | M |
| C7 | Signup quality: double opt-in, marketing consent, optional name, save as Shopify customer | Needed for EU merchants. A German merchant's one-star review was about consent | M |
| C8 | Translate & Adapt integration and more locales (D6) | STOQ claims 24 languages, we have 3 | M |
| C9 | Collection-wide and catalog-wide preorder rules for stores over 25 products | `targeting.js` caps at 25 products and 25 variants per review | M |
| C10 | Revenue attribution for restock alerts | The number merchants quote in reviews when they justify paying | M |
| C11 | Follow-up reminder and batch release of alerts | STOQ Free and Pro features. `alert_stock_limits` is most of batch release already | S |
| C12 | Self-service storefront diagnostics for merchants | Reviews repeatedly cite needing support for missing buttons. We have placement checks and owner diagnostics; expose a guided fix | S |

## 5. M3 Expand: each needs its own go/no-go

- **Deposits and balance collection.** Needs `read/write_payment_mandate` and
  `read_customer_payment_methods`, a balance-due scheduler, failed-payment recovery and a
  buyer view of what is owed. The cancellation flow from 3.1 must then refund deposits.
- **SMS alerts.** Provider contract, per-country pricing, consent and opt-out rules.
- **Other channels.** POS, B2B catalogs, Shop. Today requiring a selling plan can
  unpublish a product elsewhere, so this starts with a design that does not need
  `requiresSellingPlan`.
- **Markets.** Market-specific offers, dates and messages.
- **Bundles and Combined Listings.** Currently excluded outright.
- **Omnisend, Mailchimp, Slack support channel, AI-assisted setup.**

## 6. How to run this with agent teams

### 6.1 Why the repo needs one preparatory step

Almost everything funnels through four files: `server.js` (one `POST /admin` handler with
a 40-value action enum), `db.js` (migration list), `admin.html` (panel list) and the two
Dockerfiles (explicit `COPY` file lists). Ten teams editing those at once will spend their
time on merge conflicts. Wave 0 fixes that before anyone else starts.

### 6.2 Waves

**Wave 0. Foundation. One team, serial, about half a day.**

- F0: add `shopify.app.toml`. Change both Dockerfiles to copy by directory or glob rather
  than a file list. Add a small registry so a feature module registers its admin actions,
  proxy routes, webhook topics, migrations and admin panel from its own file. No behaviour
  change, all 952 tests still pass.

**Wave 1. M1. Six teams in parallel.**

| Team | Owns | Delivers | Depends on |
|---|---|---|---|
| A1 Cancellation engine | new `cancellations.js`, its tests | Eligibility, `orderCancel` path, order-edit path, refund proof, reconciliation worker | F0 |
| A2 Buyer portal | new `portal.js`, proxy page, token module | Token, portal page in en/fr/es, accessible confirm flow, end states | F0, A1 interface |
| A3 Customer account extension | new `extensions/prestockit-account/` | Order status page action that calls A1 | F0, A1 interface |
| A4 Order mail | `delays.js`, mail templates, new confirmation mail | Confirmation email on `orders/paid`, cancel link in confirmation and delay mail, over-30-day consent copy | F0, A2 token |
| A5 Billing | `billing.js`, usage in `reports.js`, dashboard usage card | Plan tiers, metering, limit warnings | F0 |
| A6 Compliance sweep | `help-admin.html`, `agreement.js`, `preorder.liquid` settings, locales, scope justifications | Remove every "contact the store to cancel" instruction, update merchant terms, write the review notes | A2 for final URLs |

A1 publishes its function signatures in the first hour so A2, A3 and A4 can build against
a stub.

**Wave 2. M1 hardening. Three teams.**

- V1: end-to-end run on the dev store, both order shapes, both entry points, desktop and
  mobile, with Playwright against the storefront.
- V2: adversarial review of the cancellation path: token forgery, replay, double submit,
  cancelling someone else's order, race with fulfillment, lost Shopify responses.
- V3: production readiness list in 3.4.

**Wave 3. M2. Up to eight teams in parallel**, one per row C1 to C12, pairing the small
ones. C2 gets its own verifier because it is the one that can oversell.

### 6.3 Rules every team follows

These match how the codebase is already written.

- Work in a separate worktree and branch. One integrator merges into
  `claude/practical-johnson-x5dxie`.
- New feature goes in a new module with its own `*.test.mjs`. Touch shared files only
  through the Wave 0 registry.
- Every Shopify write records intent first, is confirmed by a read, and is never repeated
  on an uncertain response.
- Validate every request body with zod. Authorize from the session or signed token, never
  from the request body.
- No buyer email, name or order number in logs. Use `vault.audit` for personal-data access.
- Every buyer-facing string ships in English, French and Spanish.
- New capability sits behind an environment flag until its verification passes.
- `node --test` passes before merge. The one known failure needs a private fixture and is
  expected.

### 6.4 Work only a person can do

Agents cannot do these, and several are on the critical path:

1. Request the new access scopes and protected customer data access in the Partner
   Dashboard.
2. Create the pricing plans in managed pricing.
3. Decide D1 to D6.
4. Record the review screencasts.
5. Verify a sending domain in Resend.
6. Complete the App Store listing and submit.

## 7. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Order edit does not auto-refund | Mixed-order cancel leaves the buyer unpaid | A1's first task is the dev-store proof. Add `refundCreate` if needed |
| Review rejects a new scope | Resubmission cycle | Request only `write_orders`, `write_order_edits`, `read_all_orders`, each with a one-paragraph justification tied to 5.4.8 |
| Buyer cancels as the warehouse ships | Refund and shipment both happen | Eligibility re-read at confirm time, and order edits fail on fulfilled lines. Document the residual race for merchants |
| Wave 0 refactor breaks behaviour | Every later team is blocked | No behaviour change allowed, full test suite as the gate |
| Parallel teams diverge on strings and style | Inconsistent buyer experience | A6 owns final copy for all cancellation text |
| Review does not pre-approve designs | 5.4.8 could still fail on details | Provide both entry points and a screencast of each |
