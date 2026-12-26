# STOQ parity matrix

Every row of the Features sheet in the STOQ case study (December 2026), with where
PreStockIt stands and which workstream in `finish-plan.md` owns it.

Updated 2026-12-26 from the code on `claude/practical-johnson-x5dxie`, after all 24 team
branches, the six hardening branches and the two shared-edit passes were merged. Each
status was set by reading the code, not the earlier notes.

## Summary

110 rows: 106 features and 4 billing rows.

| Status | Rows | Meaning |
| --- | --- | --- |
| Built | 34 | Works with no flag |
| Flagged | 61 | Code complete behind a flag; needs dev-store verification or owner setup |
| Partial | 13 | Some of the capability exists. The row says what is missing and why |
| Missing | 2 | Rows 104 and 105 are staffing, not code |

Partial rows: 9, 11, 15, 25, 26, 29, 34, 47, 66, 73, 77, 103, 106.

Before the feature work the counts were 33 Built, 9 Flagged, 21 Partial and 47 Missing.

Read the numbers with these limits in mind:

- **Nothing has been run on a real store.** Every Shopify, Resend, Twilio, Klaviyo,
  Omnisend, Mailchimp and Anthropic call is tested against a stand-in written from
  documentation, every theme block in JSDOM, and no extension was built by the Shopify
  CLI. "Built" means no flag is needed, not that a store has proven it.
- **Flagged is not done.** No Flagged row may be counted as shipped until its checks in
  `verification.md` pass and its owner tasks in `owner-tasks.md` are complete. Several
  Flagged rows carry limits that code cannot remove; the row says so.
- **Limits set by Shopify**, which no amount of work here changes:
  - A pre-order selling plan cannot be sold in POS, in B2B checkout or on a draft order
    (rows 25, 26).
  - Shopify's reference lists preorders as not supported for checkout validation
    Functions. Until a store test shows otherwise, the per-order quantity limit and the
    market rule cannot be enforced at checkout (rows 18, 23).
  - A custom amount on a saved-payment charge is allowed only on Shopify Plus, so a
    deposit balance is always collected in full (row 16).
  - An app cannot write theme editor settings (row 11) and app-owned metafields are not
    readable by other apps or the Storefront API (row 102).
  - There is one selling plan per variant, so a per-market ship date cannot change
    Shopify's own purchase option label (row 47).
- **Plan tiers** are enforced only with `FEATURE_PLANS=1`, from the one map in
  `features/plans/gates.js`. A test reads the Tier column of this file row by row, so
  keep the table format and do not run a formatter on it.
- STOQ's column is its published capability list, not a tested one. **Tier** is the lowest
  STOQ plan that includes the row.

## Preorders

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 1 | Monthly orders included (10/100/400/∞) | Free | Flagged | `FEATURE_PLANS`: orders counted per month with limits 25/100/400/none, warnings at 80% and 100%, and at the limit the storefront stops offering new preorders (existing orders untouched). Needs the plans created in Shopify App Pricing. How a live subscription and its usage meters look in the Partner API is from the reference only; a shape the code does not expect leaves the plan unrecognised, in which case nothing is paused and nothing is billed | BIL |
| 2 | Cost per extra order | Lite | Flagged | `FEATURE_PLANS`: overage reported through App Events usage meters, only if the owner opts in, with an optional cap. Offered for a kind only when its Shopify meter is flat with no included units; otherwise that kind pauses at the limit. Needs the meters created in the Partner Dashboard and the unit prices decided. A 202 from Shopify is treated as accepted; charges are not reconciled, and no real usage event was ever sent | BIL |
| 3 | No campaign count cap | Free | Built | Any number of per-variant offers | none |
| 4 | Preview design changes | Free | Built | Theme editor preview, placement check against a preview theme | none |
| 5 | Waitlist alongside a preorder | Free | Built | Optional buyer selector between paid preorder and free alert | none |
| 6 | Storefront preorder control | Free | Built | Preorder app block | none |
| 7 | Product label | Free | Built | Badge, countdown, collection and featured badges | none |
| 8 | Require acceptance of terms | Lite | Built | Acknowledgment checkbox setting | none |
| 9 | Schedule the selling window | Lite | Flagged | End cutoff works for any production shop behind `CAMPAIGN_TOOLS`. Timed launch (`LAUNCH_SCHEDULER`) is self-serve when `FEATURE_CHANNELS` is also on: the owner schedules a start with the product's own channel check (under 24 hours old, warnings confirmed) in place of the operator review, and the worker makes that check again right before the start and publishes with no operator. A new unconfirmed warning, or a check that cannot be completed, holds the launch: nothing is published, the merchant gets one email and a dashboard notice, and can schedule the same draft again. Every other launch check is unchanged (billing, agreement, draft and timezone binding, two-minute window, product structure, live storefront inspection, read-back). With `FEATURE_CHANNELS` off the operator review (`PILOT_CHANNEL_REVIEWS`) is required as before. An immediate first publication still needs the operator review in both cases. Not run on a store: `verification/channels.md` step 10 | ENABLE |
| 10 | Localize offer | Lite | Built | Storefront strings ship in 24 languages in the theme extension, no flag. 21 of them are machine translated with no native review, and nine keys added last (deposit wording among them) are machine translated in French and Spanish too. The scripts still join three strings to a value (ship date, price each, countdown), which can read in the wrong order in some languages. Theme editor labels are English, with French and Spanish for some blocks | L10N |
| 11 | AI-assisted changes | Lite | Flagged | `FEATURE_ASSIST`: drafts offer and message wording through the Anthropic API; the merchant reviews, edits and confirms. Confirmed wording is then applied directly, each time after a before/after comparison, on the merchant's own click and with an undo: the offer name and ship date to a variant's offer draft (built-in draft validation), the storefront notes and button labels to app-owned wording that the Preorder block uses when set (the block's own settings stay the fallback, since an app cannot write theme editor settings), and email wording to a template draft. The proposed block behaviour settings stay in the theme editor. Never run against the live API or a live storefront; needs the owner's key and the store checks in `verification/ai-assist.md` | AI |
| 12 | Charge now or take a deposit | Free | Flagged | Charge now is built. Deposit: `FEATURE_DEPOSITS` puts deposit terms (percentage or fixed) on an offer and confirms them in Shopify; the Preorder block, the cart review and `storefront-sdk/headless.js` sell the plan and state the deposit, the balance and its date. All against fakes and JSDOM, never in a real theme. Deposit terms are refused unless `DEPOSITS_STOREFRONT=1`, the owner's switch after a store check. Limits: the quick-view dialog sends a deposit buyer to the product page; terms cannot be removed or changed once applied; a deferred balance needs Shopify Payments, PayPal Express or Adyen; three payment scopes need Shopify's approval first | PAY |
| 13 | Apply a promotion | Free | Flagged | `FEATURE_DEPOSITS`: percentage or fixed discount as a selling plan pricing policy on a pay-in-full plan. The Preorder block sells it but does not show the saving; the headless SDK may refuse a discounted plan (untested). Not proven on a store | PAY |
| 14 | Display savings and payment terms in cart | Lite | Flagged | Liquid-only "Cart payment terms" block for the cart template, and an opt-in "Cart drawer terms" app embed (`terms.js`, 2,921 gzip bytes, its own budget) that puts the same breakdown (charged today, balance and its date, ship date, preorder saving) under each preorder line in cart drawers, cart notifications and ajax carts, and a summary above checkout. It re-applies after cart events, section re-renders and replaced drawer markup, with merchant-settable selectors for unknown themes. It only reads the cart: every amount is one Shopify states, and one it does not state is left out. Tested in JSDOM with Dawn-family drawer and notification markup, a key-based drawer and an unknown theme; never rendered in a real theme (steps in `docs/verification/cart-drawer.md`). The existing cart review dialog is unchanged | PAY |
| 15 | Change the balance date | Lite | Flagged | `FEATURE_DEPOSITS`: the balance date on the plan can be changed and is confirmed by reading. With "also move unpaid orders", each open order then follows one at a time from the worker: the due date on the Shopify order's payment terms is moved (`paymentTermsUpdate`, intent recorded, confirmed by reading, an unconfirmed write is never repeated automatically), and the buyer is emailed once in English, French or Spanish, with the cancellation link when `FEATURE_CANCELLATION` is on. A later date postpones the app's charge at once. An earlier date is refused with less than 7 days' notice and is charged only after Shopify shows it and the buyer was told; an order with a pending cancellation is never moved. The panel states the rule and shows orders moved, buyers told and failures, with a retry. Tested against fakes only: `paymentTermsUpdate` on an order sold with a deferred purchase option, its fixed-date template and the stored time of day are from documentation (`verification/deposits.md` section 11). Needs the `write_payment_terms` scope, which is not yet in the app configuration. A postponed ship date still moves only the app's charge date for a balance due at shipping | PAY |
| 16 | Collect balance at fulfillment or on a date | Lite | Flagged | `FEATURE_DEPOSITS`: scheduler, retries, buyer notice, merchant timeline and "Collect now", guarded against a pending buyer cancellation. Tested against fakes only: the mandate source, the payment-terms fields and the failed-payment shape are from documentation. Needs Shopify's approval of the payment mandate scopes, `read_payment_terms`, and `orders/fulfilled` for a balance due at fulfillment. Shopify allows a custom amount only on Plus stores, so the app always collects the full remaining balance. An order with several deposit plans is collected as one balance | PAY |
| 17 | Communicate shipping details | Free | Built | Ship date on product page, cart and emails | none |
| 18 | Cap sales quantity | Free | Flagged | `FEATURE_QUANTITY_CAPS`: server-side counter, reconciliation, automatic pause, overage report and Flow trigger. Exact only for presale from stock. A cap on a sold-out variant can be overshot by units Shopify has sold but not yet reported (disclosed). The per-order limit is a checkout validation Function that was never built or deployed, and Shopify's reference lists preorders as not supported for those Functions: until a store test shows it runs on a preorder checkout, one order can take any quantity. No "N left" on the storefront | INV |
| 19 | Display shipping and payment in cart | Free | Built | Cart review and line property | none |
| 20 | Add cart metadata | Free | Built | Line item reminder property | none |
| 21 | Separate dispatches or hold them | Lite | Flagged | `FEATURE_FULFILLMENT`: hold, release and split against a mocked API. Whether Shopify lets a still-scheduled fulfillment order be held is unknown; the code follows `supportedActions` and otherwise tells the merchant to reschedule. Needs `write_merchant_managed_fulfillment_orders` | FUL |
| 22 | Process shipments in bulk | Lite | Flagged | `FEATURE_FULFILLMENT`: bulk release, hold, split and reschedule by batch or by selected orders, with per-order results. A job only advances while a staff member's browser drives it. Marking as shipped and tracking numbers are not included | FUL |
| 23 | Target markets | Lite | Flagged | `FEATURE_MARKETS`: preorders open or closed per market, with per-variant exceptions, applied on the storefront when the Preorder block's "Apply market rules" setting is on. Enforcement at purchase is a checkout validation Function that is source only (its TOML is an example file) and may not run on preorder checkouts at all (same Shopify limit as row 18). Until it does, a buyer in a closed market can still buy by posting to the cart. The country is the browser's claim. Only region markets defined by countries; B2B and retail-location markets are skipped. Never run on a store | MKT |
| 24 | Require buyer acknowledgment | Lite | Built | Same setting as row 8 | none |
| 25 | Retail and wholesale orders | Free | Partial | `FEATURE_CHANNELS`: B2B catalogs are detected and warned about, with a per-product choice: excluded with a storefront notice, or a wholesale preorder as a draft order with the ship date as attributes. Shopify does not allow a pre-order selling plan in B2B checkout or on a draft order, so wholesale preorders get no preorder reports, delay notices or buyer self-cancellation. With the flag on, a first publication is refused until the product's channel check is under 24 hours old and its warnings are confirmed. Whether Shopify accepts a draft line for a plan-only product is unverified | CHN |
| 26 | Sell in person | Free | Partial | `FEATURE_CHANNELS`: Shopify POS cannot process a pre-order selling plan or a plan-only product. The POS extension emails or shows a link so the customer completes the preorder online; POS takes no payment. Never run on a device | CHN |
| 27 | No product count cap | Free | Built |  | none |
| 28 | Accept orders at zero stock | Free | Built | Still the default mode | none |
| 29 | Presell from existing stock | Free | Flagged | `FEATURE_QUANTITY_CAPS`: in the Preorder limits panel a merchant declares an in-stock variant as "stock on hand" (it must deny overselling and hold stock; a limit cannot exceed its stock), and the main dashboard then offers it as a draft candidate through protect and publish, with its sold-out siblings beside it. The plan reserves inventory at sale, so Shopify's own stock is the limit; a changed policy pauses the offer. In-stock variants that keep selling as ordinary items on the same product are deliberately refused, in the panel and the catalog list: the product is plan-only, so every in-stock variant must be declared too or moved to its own product. It rests on Shopify refusing, atomically, the sale that would pass zero, which is unverified; nothing was run on a store (`docs/verification/quantity-caps.md` sections 2 and 10) | INV |
| 30 | Match by vendor or product type | Free | Flagged | `FEATURE_CATALOG_RULES` (with `CAMPAIGN_TOOLS`): drafts by vendor, type or tag with no 25-product cap, as paginated jobs. Tested with mocks only; throughput on a large store is unmeasured | CAT |
| 31 | Load items from a CSV | Free | Flagged | `FEATURE_CATALOG_RULES`: CSV up to 50,000 rows by chunked upload with retry. Mocks only | CAT |
| 32 | Select a collection | Lite | Flagged | `FEATURE_CATALOG_RULES`: paginated, membership rechecked when applied. Mocks only; `Product.inCollection` is unverified | CAT |
| 33 | Apply across catalog | Lite | Flagged | `FEATURE_CATALOG_RULES`: paginated whole-catalog scan with local pre-screening. Shopify bulk operations are not used, so a very large catalog can take tens of minutes | CAT |
| 34 | Order administration | Free | Flagged | `FEATURE_FULFILLMENT`: hold, release, split, reschedule and mark as fulfilled (optional tracking and buyer notification) per order or in bulk from the feature's own panel, and, with `FEATURE_CANCELLATION` also on, cancel with refund and full-amount line refund from the order row there, through the buyer cancellation engine with source "merchant". The order list in the reports stays read-only. Not run against a store yet: `docs/verification/fulfillment.md` steps 14 and 15 | FUL |
| 35 | Performance overview | Free | Built | Dashboard stats and order report | none |
| 36 | Weekly and monthly summaries | Free | Flagged | `FEATURE_DIGESTS`: weekly and monthly summary emails to the store owner. UTC periods, owner's address only, no test send. Never sent through real Resend | RPT |
| 37 | Download report data | Lite | Flagged | CSV export behind `ENABLE_ORDER_EXPORTS`, usable by any production shop. Off by default | ENABLE |
| 38 | Send revised shipping information | Free | Built | Delay email on fulfillment reschedule. With `FEATURE_CANCELLATION` it carries the cancel link, and past 30 days the cancel-and-refund offer | none |
| 39 | Text or email an order confirmation | Lite | Flagged | Email: `FEATURE_ORDER_MAIL` sends a confirmation on `orders/paid`, or on `orders/create` for an order not paid at checkout, with the cancellation link, in English, French and Spanish, and through the merchant's HTML template when one is published. Text: `FEATURE_SMS` sends a confirmation text to buyers with Shopify SMS consent (US and Canada only); with `FEATURE_ORDER_MAIL` on as well the text carries the ship date and a short link to the cancel page, is also sent for an order not paid at checkout, and a delay notice is texted once per notice after its email. Complete in code; what remains is the live check with a Twilio account and a store (`verification/sms.md`, steps 11 to 15). Both tested with stand-ins only. The confirmation does not appear in the mail log | MSG, SMS |
| 40 | Edit message content | Lite | Flagged | Template editor behind `MAIL_TEMPLATES`, usable by any production shop. Off by default | ENABLE |
| 41 | Brand the sender address | Lite | Flagged | `FEATURE_SENDER`: merchant sender name, reply-to and own sending domain with DNS records and an ownership check. Every mail path carries the resolved sender. Never run against the live Resend domains API; DMARC is not checked | MSG |
| 42 | Hide vendor branding | Lite | Built | Buyer emails carry no PreStockIt branding | none |
| 43 | Translate messages | Lite | Flagged | `FEATURE_I18N` with `MAIL_TEMPLATES`: designs can be published in 24 languages and the editor's language picker offers all 24. 21 languages are machine translated. Delay emails are not sent in the buyer's language (row 73) | L10N |
| 44 | Route preorder messages through Klaviyo | Lite | Flagged | `FEATURE_KLAVIYO` with `KLAVIYO_DELIVERY=1`: the delay notice and the order confirmation can be handed to Klaviyo as events. The merchant must build a Klaviyo flow per metric or buyers receive nothing. Never run against a Klaviyo account; the delay path is tested at the hook, not through a full production worker pass | INT |
| 45 | Shopify web store | Free | Built |  | none |
| 46 | Featured items and quick purchase | Lite | Flagged | `FEATURE_QUICK_CARDS`: preorder and restock signup from a featured product block and from collection cards, in an app dialog with a variant choice, and optionally in place of the theme's quick add. JSDOM only, never on Dawn, Horizon or a custom theme; card detection is a selector heuristic. Needs the Preorder block on the product template. The dialog does not sell deposit plans or products with more than 50 variants (it links to the product page) and does not show the selling plan's name | WID |
| 47 | Market-specific presentation | Lite | Partial | `FEATURE_MARKETS`: a "Market notice" block, market wording in English, French and Spanish, and a later ship date per market on the product page and in the cart line property. Not market-aware: collection and featured badges, and quick cards. The market ship date does not change Shopify's purchase option label or fulfillment schedule (one selling plan per variant), and a market with extra ship days cannot be combined with the Cart review block | MKT |

## Back in stock

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 48 | Restock request control | Free | Built | Notify-me signup in the product block | none |
| 49 | No signup cap | Free | Built |  | none |
| 50 | Choose items or variants | Free | Built | Per-variant waitlist on or off | none |
| 51 | Change signup messaging | Free | Built | Custom messages and labels | none |
| 52 | Adjust styling and behavior | Free | Built | Colours, fonts, button rules | none |
| 53 | Offer signup when one option sells out | Free | Built | Works per variant | none |
| 54 | Verify consent in two steps | Free | Flagged | `FEATURE_SIGNUP`: confirmation email before a signup counts, on by default for EU, EEA, UK, Switzerland and unknown country, and always when marketing consent is given. Also applied to the waitlist block and the waitlist import. The country is the storefront's unverified claim. Tested with mocked mail | SIGN |
| 55 | Collect quantity wanted | Lite | Flagged | Behind `REQUESTED_UNITS`, and per shop only after the owner ticks the dashboard switch; the server refuses a quantity for any other shop. Off by default | ENABLE |
| 56 | Remove widget attribution | Lite | Built | Widget has no attribution | none |
| 57 | Capture marketing consent | Lite | Flagged | `FEATURE_SIGNUP`: consent checkbox with recorded text, time, source and opt-in level. Addresses stay single-use without consent. The integrations read this record | SIGN |
| 58 | Translate signup experience | Lite | Flagged | The signup form strings ship in 24 languages in the theme extension (21 machine translated). The withdrawal page in 24 languages needs `FEATURE_I18N`. The confirm and rejoin pages are English, French and Spanish, with other languages falling back | L10N |
| 59 | Rejoin in one action | Lite | Flagged | `FEATURE_SIGNUP`: signed rejoin link in the restock email, one button press. Appended below the designed template as a plain paragraph | SIGN |
| 60 | Collect subscriber name | Lite | Flagged | `FEATURE_SIGNUP`: optional first name, sealed, used in the confirmation email and the Shopify customer. The merchant sees the name only for subscribers who gave marketing consent | SIGN |
| 61 | Inline registration | Lite | Built | Form is inline in the block | none |
| 62 | Market-specific registration | Lite | Flagged | `FEATURE_MARKETS`: signup allowed or not per market, and the alert language per market, for signups made through the market path. Presentation only: the built-in signup route ignores the rule and the country is the browser's claim. Never run on a store | MKT |
| 63 | Included alerts per month (30/1000/3000/∞) | Free | Flagged | `FEATURE_PLANS`: emailed alerts counted per month with limits 100/1000/3000/none; a text counts as one alert per carrier segment. At the limit new signups pause; queued alerts still go out. Delay notices are not counted | BIL |
| 64 | Email delivery | Free | Built | Resend | none |
| 65 | Text delivery | Lite | Flagged | `FEATURE_SMS`: Twilio sending, consent wording, STOP and HELP handling, quiet hours and resend safety, tested with mocks. Buyers sign up through the "Restock text alerts" theme block, whose script loads only on stores with text messages on; never rendered in a real theme. Limits: only US and Canada are priced, so only they can be texted; the consent text is English, French and Spanish only. Needs the Twilio account and sender registration, which takes weeks | SMS |
| 66 | Per-segment SMS pricing | Lite | Flagged | `FEATURE_SMS`: per-segment ledger, price table and budget, with the carrier's own segment count. Texts count toward the plan's alert allowance. With `FEATURE_PLANS` and a flat `sms_segment` usage meter on the subscription, segments are billed through Shopify App Events in batches (one event per batch, quantity = segments, one idempotency key, each text in one batch only), after the owner accepts the price by saving the SMS settings. Sending stops at the SMS budget within the billing cycle and at the owner's usage cap; the panel shows billed, waiting and unbilled segments. Shopify App Pricing has no Billing API usage records and no capped amount, so the cap is the app's own. Needs the meter created in the Partner Dashboard at the price in `features/sms/prices.json`; no real usage event with a quantity above 1 was ever sent | SMS |
| 67 | Edit restock messages | Free | Flagged | Template editor behind `MAIL_TEMPLATES`. Off by default | ENABLE |
| 68 | Send on replenishment | Free | Built | Inventory webhook and worker | none |
| 69 | Set inventory threshold | Free | Built | Minimum stock per variant | none |
| 70 | Send follow-up reminders | Free | Flagged | `FEATURE_ALERT_TRIGGERS`: up to 3 reminders, stopped when the subscriber buys (needs `orders/create` or `orders/paid`). Matching is by email, so a buyer who orders with another address still gets reminders. Storefront copy still promises "one restock email" | TRG |
| 71 | Set store sender address | Lite | Flagged | `FEATURE_SENDER`: reply-to works at once on the global sender; the merchant's own From address after DNS verification | MSG |
| 72 | Remove email attribution | Lite | Built | No attribution in emails | none |
| 73 | Localize messages | Lite | Partial | Restock emails use the buyer's language for the required lines, and merchant translations when designs are on (`FEATURE_I18N`). Delay emails and the built-in emails without a design are not localized per buyer: no buyer language is read from Shopify for delay mail, and changing that was left as a product and privacy decision | L10N |
| 74 | Restrict inventory locations | Lite | Flagged | `FEATURE_ALERT_TRIGGERS`: alerts restricted to chosen inventory locations, with the source shown per variant. Whether location names can be read with the scopes the app has is unverified; IDs are shown otherwise | TRG |
| 75 | Market-specific alerts | Lite | Flagged | `FEATURE_MARKETS`: the restock sender asks the market rules before it sends: a market with alerts off is held back without being consumed, the others get the market's storefront link and currency. The message keeps the language stored with the signup. Shopify's `country` link parameter is unverified. Never run on a store | MKT |
| 76 | Use Flow for delivery | Lite | Flagged | `FEATURE_FLOW`: Flow as a per-shop delivery channel with a delivery trigger and fallback to email when the hand-over provably failed. Email pacing and stock-limited sending do not apply to Flow delivery. Flow has no receipt, so an unanswered send is held for the merchant to decide. Extensions never deployed | INT |
| 77 | Klaviyo email and text delivery | Lite/Pro | Flagged | Email: with `KLAVIYO_DELIVERY=1` restock alerts are handed to Klaviyo from the real send point. Text: `FEATURE_KLAVIYO` with the owner's "SMS marketing consent" setting (Pro) and the Restock text alerts block (`FEATURE_SMS`): a separate unticked box records consent (time, wording version, language, source), the number is subscribed to SMS marketing in Klaviyo once and confirmed by reading the profile back, STOP is mirrored both ways, and a restock is handed to Klaviyo as a `Back In Stock` event (`Channel: sms`) only for a number Klaviyo reports as subscribed. Klaviyo sends the text from the merchant's flow; the app's own Twilio restock text is still sent as well. The key needs `profiles:read`. Tested with a mocked Klaviyo only: live steps 9 to 16 in `docs/verification/marketing-sync.md` | INT-PRO |
| 78 | Write HTML email templates | Pro | Flagged | `FEATURE_HTML_TEMPLATES` (with `MAIL_TEMPLATES`): HTML authoring with a hand-written sanitiser, safe preview, required elements and fallback. Restock, delay and confirmation emails go through it. Inline styles only. The sanitiser has had no independent security review | MSG-PRO |
| 79 | Use own domain in text links | Pro | Flagged | `FEATURE_SMS`: links on the storefront domain or a merchant domain. The storefront mode relies on the app proxy passing a redirect through, which is unverified. A custom domain must also be added at the host for its certificate | SMS-PRO |
| 80 | Trigger on first product publication | Pro | Flagged | `FEATURE_ALERT_TRIGGERS`: coming-soon waitlist alerted on first publication, through the new Waitlist signup block. How `publishedAt` behaves for scheduled publication and password-protected stores is unverified | TRG-PRO |
| 81 | Release alerts in groups | Pro | Flagged | `FEATURE_ALERT_TRIGGERS`: timed groups of a chosen size and interval. "Limit emails to units in stock" still applies on top | TRG-PRO |
| 82 | Trigger when any option returns | Pro | Flagged | `FEATURE_ALERT_TRIGGERS`: any-option signup as a separate block and proxy route, not a checkbox in the existing form | TRG-PRO |
| 83 | Web storefront | Free | Built |  | none |
| 84 | In-person registration | Free | Flagged | `FEATURE_CHANNELS`: staff register a customer for a restock alert from the POS extension. Type-checked, never bundled or run on a device; assumes a POS session token has the same claims as an admin one | CHN |
| 85 | Custom storefront | Free | Flagged | `FEATURE_PUBLIC_API`: headless signup in the SDK and the API, any well-formed language tag accepted. Tests only; needs one run under Hydrogen. Two browser SDK modules still send `redirect: "error"`, which older Oxygen runtimes reject | DEV |
| 86 | Item detail pages | Free | Built |  | none |
| 87 | Collection and homepage placement | Free | Flagged | `FEATURE_QUICK_CARDS`: restock signup and preorder from collection cards and a home page featured block. Same limits as row 46. Badges without the flag are unchanged | WID |
| 88 | Quick purchase and featured items | Lite | Flagged | `FEATURE_QUICK_CARDS`: same feature as row 46 | WID |
| 89 | Performance overview | Free | Built | Alert stats and delivery history | none |
| 90 | Weekly and monthly summaries | Free | Flagged | `FEATURE_DIGESTS`: same feature as row 36 | RPT |
| 91 | Live item demand | Free | Built | Watchboard and "waiting now" | none |
| 92 | Edit subscriber records | Free | Flagged | `FEATURE_SUBSCRIBERS`: owner edits variant, quantity and language, with sort and filter by item, age and demand. The email address cannot be changed | RPT |
| 93 | Attribute recovered orders | Free | Flagged | `FEATURE_ATTRIBUTION`: matches a paid order to an alert by email within a window of up to 30 days. A refund takes the refunded units and their amount out; a cancellation removes the match. Needs `orders/paid`, `orders/cancelled`, `refunds/create` and protected customer data (email). Order-level discounts, tax and shipping are not allocated. Webhook payload fields are from the reference, never from a real order | RPT |
| 94 | Upload waiting list | Free | Flagged | `FEATURE_WAITLIST_IMPORT`: chunked server-side import with consent provenance, dedupe, withdrawal handling and reject reasons. Standard CSV columns only in the UI | RPT |
| 95 | Download CSV data | Lite | Flagged | Waitlist CSV export behind `ENABLE_ORDER_EXPORTS`. Off by default | ENABLE |

## Integrations, developer, support, other, billing

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 96 | Flow integration | Free | Flagged | `FEATURE_FLOW`: seven triggers (signup created, alert sent, alert delivery, preorder placed, ship date changed, cancelled by buyer for whole and partial cancellations, cap reached) and three actions. The eleven extensions have never been deployed; TOML and payload details are from documentation. The action field key is `variant` | INT |
| 97 | Save signups as Shopify customers | Lite | Flagged | `FEATURE_SIGNUP`: with `write_customers` granted, each consenting, confirmed signup is created or matched as a Shopify customer (by email, then phone), its email or SMS marketing consent is written with state, opt-in level and time, and the `PreStockIt` tag is added. Intent is recorded before each write and every write is confirmed by reading; a duplicate refused by Shopify is matched instead. An unsubscribe in either system wins and is mirrored (webhooks `customers_email_marketing_consent/update`, `customers_marketing_consent/update`). Without the scope the sync does nothing and the panel says so. The panel shows synced, pending and failed. Mocked Shopify only: live steps in `docs/verification/signup.md`. No form collects SMS marketing consent yet, so the SMS path has no caller. Needs `read_customers`, `write_customers` and protected customer data (email, name, phone) | SIGN |
| 98 | Klaviyo, Omnisend and Mailchimp list sync | Lite | Flagged | `FEATURE_KLAVIYO`, `FEATURE_OMNISEND`, `FEATURE_MAILCHIMP`: consenting restock signups from the last 30 days are synced, reading the signup feature's consent record, so nobody is synced without `FEATURE_SIGNUP`. API keys, not OAuth. A later withdrawal is not passed on to the provider. Never run against a real account | INT |
| 99 | Shopify translation integration | Lite | Flagged | `FEATURE_I18N`: email wording is published as shop metafields for Translate & Adapt and translations are read back hourly. Unproven: Shopify may not offer these metafields for translation, in which case the panel says so and nothing is used. Needs `read_translations` and `read_locales` | L10N |
| 100 | Klaviyo messaging for both workflows | Lite | Flagged | `FEATURE_KLAVIYO`: flow events for restock (Restock Signup, Back In Stock) and preorder (Placed, Delayed, Cancelled, including partial cancellations). Preorder Delayed uses its own rule and can disagree with the built-in delay notice. Never run against a Klaviyo account | INT |
| 101 | Developer interfaces and client library | Free | Flagged | `FEATURE_PUBLIC_API`: REST API with keys, `docs/api.md` and a server client library. No webhooks; clients poll. The docs are markdown in the repo, not a hosted site | DEV |
| 102 | Shopify metadata | Free | Flagged | `FEATURE_METAFIELDS`: product and variant metafields in the app-owned namespace, kept in step by the worker. Readable by themes only: Shopify no longer lets other apps or Storefront API clients read app-owned metafields. API shapes written from memory, not proven | DEV |
| 103 | Advanced theme mode | Free | Flagged | Opt-in "PreStockIt developer mode" app embed in the theme extension (unstyled mode, custom properties, state attributes, events, commands), plus the advanced button rules. No env flag: the embed is off until a merchant enables it in the theme editor. Covers the Preorder block, badge and timer, collection and featured badges, quick cards and the cart review. Cart terms, market, wholesale, standalone waitlist and text alert blocks are not covered. Tested in JSDOM only: `:has()`, CSS specificity against a real theme and the embed's schema in the theme editor are unverified (`docs/verification/theme-developer.md`) | DEV |
| 104 | Round-the-clock human help | Free | Missing | Staffing, not code. Tooling is built behind `FEATURE_SUPPORT`: self-repair, tickets by email with diagnostics attached, and a chat script hook with no provider chosen. Someone still has to answer | SUP |
| 105 | Slack access | Unlimited | Missing | Staffing, not code. Nothing built | SUP-PRO |
| 106 | 24 languages | Free | Partial | Storefront widget, order status block and POS extension: 24 languages. Restock and delay emails, the cancellation page, and the signup confirm and rejoin pages with their confirmation mail: 24 with `FEATURE_I18N`. 21 of the 24 are machine translated and unreviewed. Still English, French and Spanish: the preorder confirmation, balance, till and follow-up alert emails, four small storefront blocks (cart terms, waitlist, text-alert signup, wholesale notice), and by design the two consent wordings (text message and email marketing); other languages fall back by language family, then to English. Extension deploy size with 24 locale files is unverified on a store | L10N |
| B1 | Monthly subscription tiers | n/a | Flagged | `FEATURE_PLANS`: Free, Lite, Pro and Unlimited recognised from Shopify App Pricing, with a central tier map that gates paid capabilities. The plans must be created in the Partner Dashboard. Fails closed on an unverified plan | BIL |
| B2 | Optional charge per excess alert | Lite | Flagged | `FEATURE_PLANS`: owner opt-in with a cap. Needs the alert meter in the Partner Dashboard | BIL |
| B3 | 14-day trial | Lite | Flagged | The trial is a setting on each plan in the Partner Dashboard, not code. With `FEATURE_PLANS` the app shows the trial and first charge and bills no overage during it | BIL |
| B4 | 0% revenue commission | Free | Built |  | none |

## Shopify review requirements that have no matrix row

These block App Store submission (finish-plan section 3) and are tracked here because the
matrix has no row for them.

| Requirement | Status | What we have / what is missing |
|---|---|---|
| 5.4.8 Buyer self-cancellation | Flagged | `FEATURE_CANCELLATION`: signed link portal and order status page action, whole-order cancel and mixed-order edit with an explicit refund step, intent recorded before every write. Tested against a fake Shopify only. The mixed-order refund is the main unproven point: Shopify's docs do not say whether an order edit refunds by itself, and if it does a buyer could be refunded twice (`verification.md`, check 1) |
| 5.4.9 Portal link on the order status page and in an email | Flagged | Email: `FEATURE_ORDER_MAIL` with `FEATURE_CANCELLATION`, including orders not paid at checkout (`orders/create`). Order status page: `extensions/prestockit-account`, which has never run inside Shopify, needs network access approval, its app URL set, and the block placed by the merchant |
| 5.4.17 Tell buyers about delays | Flagged | The delay email carries the cancel link and, past 30 days, the cancel-and-refund offer while `FEATURE_CANCELLATION` is on, which production requires. With it off (staging, development) the email falls back to the old "contact the store" sentence. Delay emails are not sent in the buyer's language |
| 5.4.3 Scopes justified | Partial | Paragraphs for the eleven requested scopes are in `review-notes.md` section 2. Requesting them is an owner task. Scopes of switched-off features have a one-line justification in `owner-tasks.md` section 2.2 and no paragraph yet |
| 5.4.1, 5.4.4 Screencasts | Missing | Shot list in `review-notes.md` section 5. Recording is an owner task |
| 1.2.1 to 1.2.3 Billing | Flagged | Tiers behind `FEATURE_PLANS`. Needs at least two plans in Shopify App Pricing |
| 5.1.5 Collected data reaches the merchant | Partial | Only the store owner can open restock requests. Whether permitted staff must also see them is an open decision |

Production does not start without `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`,
because the storefront text and the merchant terms already promise the cancel link.

Other work outside the matrix, all Flagged and unverified: the home-screen task list
(`TASK_LIST`), the scheduled storefront check (`FEATURE_STOREFRONT_CHECK`), first-success
milestones and the review prompt (`FEATURE_MILESTONES`), the switching checklist with cost
comparison (`FEATURE_SWITCH`), sales channel and bundle warnings (`FEATURE_CHANNELS`,
`docs/compatibility.md`), and the privacy export and erasure of every feature's buyer
data (`features/_privacy/`).
