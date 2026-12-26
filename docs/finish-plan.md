# PreStockIt: plan to finish and ship

Written 2026-12-26. Sources: the code in this repo, the Railway deployment, the STOQ
case-study spreadsheet, Shopify Developer Support's reply on requirement 5.4.8, and the
Shopify docs read on the same day.

## Status (2026-12-26, after integration)

This section is newer than the rest of the plan. Where they disagree, this is current.

**Merged into `claude/practical-johnson-x5dxie`: 22 of 24 team branches**, then wired
together. Nothing has been pushed or deployed.

- Wave 0 (feature registry) and all six Wave 1 teams: cancellation, order mail, account
  extension, plans, compliance, and enabling the existing flags.
- Parity teams: inventory, deposits, catalog, signup, messaging, languages, triggers,
  fulfillment, reporting, developer, Flow, marketing sync, channels, SMS, AI assist,
  support.
- Cross-feature wiring: in-process events between features, one plan tier map, the sender
  on every mail path, Klaviyo as a sending channel, the privacy export and erasure for
  every feature, and the shared `server.js` edits the teams asked for.
- Tests: 1,691, with the one known failure.

**Pending: `team/markets` and `team/placement`.** They are not ready and are not merged.
Rows 23, 47, 62, 75 and 46, 87, 88 wait on them, as does the scheduled storefront check.

**Parity matrix now:** of 110 rows, 34 Built, 52 Flagged, 15 Partial, 2 Missing (staffing)
and 7 Pending merge. Before this work it was 33, 9, 21 and 47.

**What this does not mean.** Every new feature is off behind a flag, and none has been
run on a real store or against a real provider. Wave 2 (the dev-store run and the
adversarial review of cancellation on a store) has not happened. M1 is not reached until
the owner tasks are done and a buyer cancellation has been proven with a real refund.

**Still open in code,** with the reason for each in `parity-matrix.md`:

- Deposits: the Preorder block, cart review and headless SDK now sell a deposit plan with the deposit, balance and date stated, in tests only. `DEPOSITS_STOREFRONT` stays unset until a store check.
- Presale from stock has no path through the dashboard screens.
- Timed launch still needs an operator channel review per product.
- The text-message signup block is in the theme extension (script loaded only where text messages are on); it was never rendered in a real theme.
- The quantity-cap checkout Function is source only.
- Delay emails fall back to the old "contact the store" wording when cancellation is off,
  and are not sent in the buyer's language.

**Where to go next:**

- `owner-tasks.md`: everything only the owner can do, ordered by what blocks submission.
- `verification.md`: the dev-store checks each feature needs before its flag goes on.
- `parity-matrix.md`: status of every row, with what is missing and why.
- `flags.md` section 7 and `review-notes.md` for flags and the review checklist.

## 1. Goal and milestones

The target is **full parity with every row of STOQ's published feature map, and a
product that earns better reviews than STOQ's**. `parity-matrix.md` lists all 110 rows
(106 features and 4 billing rows). Today 33 are built, 9 exist behind flags, 21 are
partial and 47 are missing, so 77 rows are open. Every open row is assigned to a
workstream in section 4.

| Milestone                       | Outcome                                                            | Gate to exit                                   |
| ------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------- |
| **M1 Submit**                   | App passes App Store review and production opens to merchants      | Every item in section 3 done, review submitted |
| **M2 Free and Lite parity**     | Every row STOQ includes on Free or Lite is built                   | Matrix shows no open Free or Lite row          |
| **M3 Pro and Unlimited parity** | Every remaining row is built                                       | Matrix shows no open row                       |
| **Quality bar**                 | Each workstream meets the "better than STOQ" criteria in section 5 | Runs through M1 to M3, not after them          |

M1 is the only milestone with a hard external blocker. Build it first. M2 and M3
workstreams can start as soon as Wave 0 lands, in parallel with M1.

## 2. Decisions needed from the owner

Recommendations are in bold. Only D1 is needed before teams start.

| #   | Decision                      | Options                                                           | Recommendation                                                                                                                                               |
| --- | ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Buyer cancellation window     | Until fulfillment starts / until N days before ship date / always | **Until any preorder unit on the line is fulfilled**                                                                                                         |
| D2  | Refund method on buyer cancel | Original payment method / store credit / merchant chooses         | **Original payment method** in M1, merchant setting for store credit in M2                                                                                   |
| D3  | Plan prices and limits        | Match STOQ / undercut / more generous free tier                   | **Match STOQ's tiers and give Free more room** (for example 25 orders and 100 alerts). Several STOQ complaints are about the free tier and required upgrades |
| D4  | SMS provider                  | Twilio / other                                                    | **Twilio.** Needs a contract and sender registration, which takes weeks, so start early                                                                      |
| D5  | Support cover                 | Founder only / hired / outsourced                                 | **Decide before launch.** 59% of STOQ's written reviews mention support and 43% mention speed. See section 5.3                                               |
| D6  | AI-assisted setup model       | Any                                                               | **Claude through the Anthropic API**, scoped to drafting offer copy and settings the merchant then confirms                                                  |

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

| Req            | Requirement                                            | State                                       | Work                                                                                                            |
| -------------- | ------------------------------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 5.4.1, 5.4.4   | Buyer-view screencasts on all supported browsers       | Missing                                     | Record after 3.1 lands. Human task                                                                              |
| 5.4.3          | Scopes match purchase-option use                       | Unknown, no `shopify.app.toml` in repo      | Commit the app config, audit scopes, write justifications                                                       |
| 5.4.6          | Manage plans from the Admin product page               | Built                                       | Verify on a clean install                                                                                       |
| 5.4.9          | Portal link on order status page and in an email       | Missing                                     | Delivered by 3.1                                                                                                |
| 5.4.10, 5.4.16 | Price, charge timing and plan name on product and cart | Built                                       | Screenshot evidence                                                                                             |
| 5.4.17         | Tell buyers about delays                               | Built (`delays.js`)                         | Add the cancel link. Add consent handling for delays over 30 days: the delay email must offer cancel-and-refund |
| 5.4.19         | Variant-level selection                                | Built                                       | None                                                                                                            |
| 1.2.1 to 1.2.3 | Shopify billing, plan changes work                     | Partly. `billing.js` only accepts a $0 plan | See 3.3                                                                                                         |
| 5.1.1 to 5.1.3 | Theme app extension, onboarding with deep link         | Built                                       | Verify deep link on a fresh theme                                                                               |
| 5.1.5          | Data collected on the storefront reaches the merchant  | Built for owners                            | Confirm non-owner staff with the right permission can see signups                                               |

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

## 4. Parity workstreams

Every open matrix row belongs to exactly one workstream. Row numbers refer to
`parity-matrix.md`. Size is S (days for one team), M (about a week), L (multiple weeks
or an external dependency).

### 4.1 M2: Free and Lite parity

| ID     | Workstream                    | Rows                    | What gets built                                                                                                                                                                                                      | Size |
| ------ | ----------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| ENABLE | Turn on what exists           | 9, 37, 40, 55, 67, 95   | QA each flagged feature, remove pilot-only limits, make them default on. The 25-product caps move to CAT                                                                                                             | S    |
| BIL    | Plans and metering            | 1, 2, 63, B1, B2, B3    | Tiered plans, 14-day trial, monthly order and alert metering, optional overage. Overage needs usage charges, so confirm whether managed pricing supports them or move to the Billing API                             | M    |
| INV    | Quantity caps and stock modes | 18, 29                  | Per-offer cap, preorder on mixed-stock products, presell from existing stock. Needs an oversell-safe counter proven under concurrent checkouts                                                                       | L    |
| PAY    | Deposits and promotions       | 12, 13, 14, 15, 16      | Deposit plans, balance collection at fulfillment or on a date, balance date changes, preorder discount, savings in cart. Needs payment-mandate and payment-method scopes. Cancellation from 3.1 must refund deposits | L    |
| FUL    | Fulfillment control           | 21, 22, 34              | Hold and release preorder fulfillments, split shipments, bulk release from the worksheet, order actions                                                                                                              | M    |
| CAT    | Catalog-scale rules           | 30, 31, 32, 33          | Vendor, type, collection, CSV and whole-catalog rules without the 25-product limit, using bulk operations                                                                                                            | M    |
| MKT    | Markets                       | 23, 47, 62, 75          | Per-market offers, dates, presentation, signup and alerts                                                                                                                                                            | M    |
| CHN    | Other channels                | 25, 26, 84              | B2B catalogs, POS preorders, in-person waitlist signup. Starts with a design that does not depend on `requiresSellingPlan`, which unpublishes products elsewhere                                                     | L    |
| MSG    | Messaging                     | 39, 41, 71              | Editable preorder confirmation, per-store sender domain with authentication check                                                                                                                                    | M    |
| L10N   | Languages                     | 10, 43, 58, 73, 99, 106 | Translate & Adapt integration and 24 languages for widget, emails and portal                                                                                                                                         | M    |
| SIGN   | Signup quality                | 54, 57, 59, 60, 97      | Double opt-in, marketing consent, subscriber name, one-click rejoin, save as Shopify customer                                                                                                                        | M    |
| TRG    | Alert triggers                | 70, 74                  | Follow-up reminders, alerts limited to chosen inventory locations                                                                                                                                                    | M    |
| INT    | Integrations                  | 44, 76, 96, 98, 100     | Flow triggers and actions, Klaviyo sync and messaging for both workflows, Omnisend and Mailchimp list sync                                                                                                           | L    |
| RPT    | Reporting                     | 36, 90, 92, 93, 94      | Emailed weekly and monthly digests, editable subscriber records, recovered-order attribution, waitlist import with consent provenance                                                                                | M    |
| WID    | Placement                     | 46, 87, 88              | Signup and preorder from collection cards, home page and quick view                                                                                                                                                  | M    |
| DEV    | Developer surface             | 85, 101, 102, 103       | Public API with docs, headless signup, product and variant metafields, advanced theme mode                                                                                                                           | M    |
| SMS    | Text messaging                | 39, 65, 66              | SMS alerts and confirmations with per-segment billing, consent and opt-out                                                                                                                                           | L    |
| AI     | AI-assisted setup             | 11                      | Draft offer and message copy from a prompt, merchant confirms before anything is saved                                                                                                                               | S    |
| SUP    | Support                       | 104                     | Not code. See section 5.3                                                                                                                                                                                            | n/a  |

### 4.2 M3: Pro and Unlimited parity

| ID      | Workstream        | Rows       | What gets built                                                                     | Size |
| ------- | ----------------- | ---------- | ----------------------------------------------------------------------------------- | ---- |
| MSG-PRO | HTML templates    | 78         | Raw HTML template authoring with safe preview                                       | S    |
| SMS-PRO | Branded links     | 79         | Merchant's own domain in SMS links                                                  | S    |
| TRG-PRO | Advanced triggers | 80, 81, 82 | Alert on first publication, release in timed groups, alert when any variant returns | M    |
| INT-PRO | Klaviyo delivery  | 77         | Klaviyo as the sending channel for email and SMS alerts                             | S    |
| SUP-PRO | Slack support     | 105        | Not code                                                                            | n/a  |

### 4.3 External dependencies on the critical path

| Dependency                                                          | Blocks | Lead time                                                    |
| ------------------------------------------------------------------- | ------ | ------------------------------------------------------------ |
| Shopify approval of payment-mandate and payment-method scopes       | PAY    | Unknown, request at once                                     |
| SMS provider contract and sender registration                       | SMS    | Weeks                                                        |
| Klaviyo, Omnisend and Mailchimp developer accounts and app approval | INT    | Days to weeks                                                |
| Flow extension review                                               | INT    | Part of app review                                           |
| Translations for 21 more languages                                  | L10N   | Machine translation first, native review for the top markets |

## 5. Being better than STOQ, not just equal

STOQ holds 4,087 reviews, 97% of them five stars. Matching features will not beat that.
The spreadsheet shows where its unhappy and lukewarm merchants are, and what the happy
ones praise. Each item below is an acceptance criterion for the named workstream.

### 5.1 Fix what STOQ's low-star reviews complain about

| STOQ complaint (from the Cases sheet)                            | Our commitment                                                                                                                  | Workstream          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Preorder cap failed, overselling, cancellations                  | Cap enforced server-side and stress-tested with concurrent checkouts before release. Published explanation of how the cap works | INV                 |
| Unexpected plan changes at limits                                | Never change a plan automatically. Warn at 80% and 100%, show the exact next charge, let the merchant choose pause or overage   | BIL                 |
| Too many basics need an upgrade; cost unclear before setup       | Show the minimum plan next to every setting and the total monthly cost before the merchant configures anything                  | BIL                 |
| Trouble recovering the remaining balance after a deposit         | Per-order payment timeline: what was paid, what is owed, when it will be charged, what failed and the next action               | PAY                 |
| Button appears inconsistently; widgets missing on custom themes  | Live storefront check on every variant and template, run on a schedule and after each theme publish, with a plain-language fix  | WID, ENABLE         |
| Unexpected changes to theme appearance and prices                | We never edit theme code. Every visual change is previewable and reversible in the theme editor                                 | all storefront work |
| Inventory taken from the wrong locations                         | Show the inventory source for each variant in the offer and in alerts                                                           | TRG                 |
| Sales from another channel arrive without preorder details       | Detect active channels and warn before an offer goes live. Then support those channels properly                                 | CHN                 |
| Alerts not sent after a hard setup; spam and sender worries      | A "send me a test" step in onboarding that walks the full path, plus a sender authentication check with the DNS records to add  | MSG                 |
| Needs support for everyday tasks; layout changes done by support | Everything support would do is a setting. Guided self-repair from the diagnostics panel                                         | WID, DEV            |
| Interface hard to navigate                                       | One short task list on the home screen: what needs attention, in order                                                          | ENABLE              |
| Privacy review blocked adoption (German merchant)                | Published data-processing terms, a consent guide, double opt-in on by default in the EU, retention shown in the app             | SIGN                |
| Bundle app compatibility                                         | Published compatibility table per bundle app, and detection with a clear warning                                                | CHN                 |
| Wanted waitlist sorting and filtering                            | Sort and filter by item, age and demand                                                                                         | RPT                 |
| Small shop wanted translations and own sender on the entry tier  | Put translations and sender identity on the lowest paid tier or Free                                                            | BIL, L10N           |

### 5.2 Advantages we already have and must keep

- **Buyer self-cancellation with automatic refund.** Required by Shopify, and something
  buyers and merchants will both notice.
- **No uncertain writes.** Every Shopify change is recorded, confirmed and never repeated
  blindly. This is why the preorder cap and balance collection can be trusted.
- **Privacy by default.** Encrypted tokens, retention limits, access audit, no marketing
  use of alert addresses unless the buyer consents.
- **Accessibility.** Keyboard and screen-reader paths are already tested for the cart
  review. Hold every new buyer surface to the same bar.

### 5.3 What actually drives review counts

- **Support speed is the main driver, and it is not code.** 2,060 of STOQ's 3,496 written
  reviews mention service and 1,504 mention speed. To compete you need a named support
  process: live chat in the app, a response-time target, and cover across time zones.
  Agent teams can build the tooling (in-app chat hook, diagnostics attached to every
  ticket, saved configuration for escalation), but someone has to answer.
- **Time to first success.** Measure install to first preorder order and install to first
  alert sent. Onboarding is finished when a new merchant gets there without help.
- **Ask at the right moment.** Request a review inside Shopify admin after a first
  success such as the first recovered sale, using Shopify's own review prompt. Never
  offer anything in exchange for a review; Shopify prohibits it.
- **Switching.** A guided import from STOQ and other apps with a side-by-side cost
  comparison. STOQ's own five-star reviews mention switching for savings and usability.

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

| Team                          | Owns                                                                                         | Delivers                                                                                                  | Depends on        |
| ----------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------- |
| A1 Cancellation engine        | new `cancellations.js`, its tests                                                            | Eligibility, `orderCancel` path, order-edit path, refund proof, reconciliation worker                     | F0                |
| A2 Buyer portal               | new `portal.js`, proxy page, token module                                                    | Token, portal page in en/fr/es, accessible confirm flow, end states                                       | F0, A1 interface  |
| A3 Customer account extension | new `extensions/prestockit-account/`                                                         | Order status page action that calls A1                                                                    | F0, A1 interface  |
| A4 Order mail                 | `delays.js`, mail templates, new confirmation mail                                           | Confirmation email on `orders/paid`, cancel link in confirmation and delay mail, over-30-day consent copy | F0, A2 token      |
| A5 Billing                    | `billing.js`, usage in `reports.js`, dashboard usage card                                    | Plan tiers, metering, limit warnings                                                                      | F0                |
| A6 Compliance sweep           | `help-admin.html`, `agreement.js`, `preorder.liquid` settings, locales, scope justifications | Remove every "contact the store to cancel" instruction, update merchant terms, write the review notes     | A2 for final URLs |

A1 publishes its function signatures in the first hour so A2, A3 and A4 can build against
a stub.

**Wave 2. M1 hardening. Three teams.**

- V1: end-to-end run on the dev store, both order shapes, both entry points, desktop and
  mobile, with Playwright against the storefront.
- V2: adversarial review of the cancellation path: token forgery, replay, double submit,
  cancelling someone else's order, race with fulfillment, lost Shopify responses.
- V3: production readiness list in 3.4.

**Wave 3. M2 and M3 parity. Runs alongside Waves 1 and 2 once Wave 0 lands.**

One team per workstream in section 4, in three batches so that no more than eight build
at once:

- Batch 1 (no external dependency): ENABLE, BIL, CAT, SIGN, RPT, TRG, WID, L10N.
- Batch 2: INV, FUL, MSG, MKT, DEV, AI, INT (Flow first), CHN (design first).
- Batch 3 (external approvals needed): PAY, SMS, INT (Klaviyo, Omnisend, Mailchimp), then
  the M3 workstreams.

INV and PAY each get a dedicated adversarial verifier, because those are the two that can
oversell or mishandle money. Every team updates its rows in `parity-matrix.md` when its
verification passes, so the matrix is the progress report.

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
7. Sign the SMS provider contract and register senders.
8. Open developer accounts with Klaviyo, Omnisend and Mailchimp.
9. Set up and staff support (section 5.3).

## 7. Risks

| Risk                                        | Effect                                     | Mitigation                                                                                                                 |
| ------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Order edit does not auto-refund             | Mixed-order cancel leaves the buyer unpaid | A1's first task is the dev-store proof. Add `refundCreate` if needed                                                       |
| Review rejects a new scope                  | Resubmission cycle                         | Request only `write_orders`, `write_order_edits`, `read_all_orders`, each with a one-paragraph justification tied to 5.4.8 |
| Buyer cancels as the warehouse ships        | Refund and shipment both happen            | Eligibility re-read at confirm time, and order edits fail on fulfilled lines. Document the residual race for merchants     |
| Wave 0 refactor breaks behaviour            | Every later team is blocked                | No behaviour change allowed, full test suite as the gate                                                                   |
| Parallel teams diverge on strings and style | Inconsistent buyer experience              | A6 owns final copy for all cancellation text                                                                               |
| Review does not pre-approve designs         | 5.4.8 could still fail on details          | Provide both entry points and a screencast of each                                                                         |
