# Open shared-file edits

The six hardening sessions were not allowed to edit shared files, so each wrote the edits
it needed into a request file. Two later passes (backend, then extensions and storefront)
applied most of them. Those request files are deleted. This file holds every request that
was **not** applied, with the reason, and the follow-ups the two passes left behind.

Written 2026-12-26. IDs keep the old numbering (S2-7 is item 7 of session 2) so that
commit messages and code comments that mention them still make sense. Nothing here blocks
App Store submission. Each entry says what it blocks.

Where a request was a decision and not an edit, it is in `../owner-tasks.md` section 12
and only named here.

## 1. Dashboard pages (`admin.html` and the other admin pages)

No pass covered the dashboard pages. These are the next engineer's.

| ID | File | Change | What it blocks |
| --- | --- | --- | --- |
| S2-7 | `admin.html`, the candidate filter and `family.safe` (around line 714: `v.stock>0` and `policy==="CONTINUE"`) | Accept a variant that has a stock rule with policy DENY and stock above zero. Today a declared stock variant is left out of the draft list, and a live stock offer shows as inconsistent | Parity row 29: presale from stock has no path through the main dashboard screens |
| S4-4 | `admin.html`, home attention list | Show `features.flow.undelivered` when it is above zero ("restock alerts are waiting for your decision") with a link to the Flow card, in English, French and Spanish. Today only the Flow card shows it | A merchant using Flow delivery can miss held alerts |
| S5-1 (part) | `admin.html`, publish error table | French and Spanish for `channels_check_required`. English is in. fr: "Vérifiez ce produit dans « Canaux, vente en gros et lots » ci-dessous et confirmez ses avertissements avant de publier. La vérification est valable 24 heures." es: "Revise este producto en «Canales, venta mayorista y packs» más abajo y confirme sus avisos antes de publicar. La revisión es válida durante 24 horas." `admin.html` has no translation table for that error list yet | French and Spanish merchants read the refusal in English |
| S5-11 | `targeting-admin.html`, `campaign-admin.html` | The two "use Catalog-scale drafts on the dashboard" pointer sentences are English only and neither file has a language choice. fr (targeting): " Pour une source plus importante, utilisez « Brouillons à l’échelle du catalogue » dans le tableau de bord." es: " Para un origen más grande, usa «Borradores a escala de catálogo» en el panel." fr (campaign): " Pour un fichier plus volumineux, utilisez « Brouillons à l’échelle du catalogue » dans le tableau de bord." es: " Para un archivo más grande, usa «Borradores a escala de catálogo» en el panel." | Three-language rule only |
| New | `admin.html` (or the deposits panel) | A control that sends deposit `terms` with the publish action. The server accepts `terms` on publish with `FEATURE_DEPOSITS=1` (`features/_wiring/deposit-publish.js`), but no screen sends it. Deposit terms can still be applied to a live offer from the deposits panel | One-step publish with a deposit |

Already done, although older notes say otherwise: the language picker of `mail-admin.html`
offers all 24 languages when `FEATURE_I18N=1` (it reads `features.i18n.locales`).

## 2. Buyer emails (`mail.js`, `delays.js`, `alerts.js`)

Each of these changes what a buyer receives with every flag off, so they were refused as
wiring edits. They need the owner's decision first (`../owner-tasks.md` section 12).

| ID | File | Change | Why not applied |
| --- | --- | --- | --- |
| S5-4 | `mail.js`, `compose()` | Build the `[stock]`, `[delay]` and `[items]` lines from the full-sentence templates in `features/i18n/t.js` (`mail.stock_line`, `mail.delay_line`, `mail.item_line`) and add `dir` and `<bdi>` to the HTML. Exact code in `i18n.md`, part B, items 1 and 2 | It changes the English delay line with every flag off ("Your preorder has been delayed. Order #1001") and switches mail to 72 machine-composed strings no native speaker has read. Until then Polish, Czech, Romanian and Japanese restock mail joins a fragment to the product title, which can read wrongly |
| S5-7 | `delays.js` | Pass the buyer's language to `applyMailDesign`, then add `"delay"` to `kinds` in `features/i18n/adapt.js` | `delays.js` reads no buyer language from Shopify today. It needs a new order field, a rule for a design that is missing in that language, and a privacy decision. Parity row 73 |
| S5-8 | `alerts.js`, `subscribe` | Optional 50 ms floor so a suppressed address and a new one answer in the same time. The public API already has it | Optional, and it slows a built-in route with every flag off |

## 3. Storefront and extensions

| ID | File | Change | Why not applied |
| --- | --- | --- | --- |
| S5-6 (part) | `extensions/storefront-source/stock.js`, `review.js`, `blocks/preorder.liquid`, `blocks/cart-review.liquid` | Switch the scripts from joining `preorder.terms` + date, price + `preorder.each`, `preorder.countdown` + time to the full-sentence keys `preorder.terms_date`, `preorder.each_price`, `preorder.countdown_time`. The keys exist in all 24 locale files with `[date]`, `[price]`, `[time]` markers | `review.js` has 2 gzip bytes of budget left. The switch needs the size decision in `../owner-tasks.md` section 10, or more trimming |
| S6-P5 | every `extensions/*/shopify.extension.toml` without a `uid` | Commit the `uid` lines the CLI writes on the first `shopify app dev` or `shopify app deploy` | Nothing to commit before the first deploy. Without the commit, the next deploy from a clean checkout creates new extensions |
| S6-P3 (follow-up) | `extensions/prestockit-cap-guard/shopify.extension.toml`, `extensions/prestockit-market-guard` | The build section now has no `command` and `path = "dist/index.wasm"`, and each Function has a `package.json` declaring `@shopify/shopify_function` `^2.0.1`. None of it was installed or built. Confirm the output file name and that `description = "t:description"` is accepted on the first CLI build; use a plain string if it is refused | Needs the Shopify CLI |
| New | `extensions/storefront-source/quick.js` | Teach the quick-view dialog to sell a deposit plan. Today it sends that buyer to the product page | Follow-up of S2-8, not requested by a session |
| New | `extensions/storefront-source/review.js`, `blocks/cart-review.liquid` | Accept the market proxy path (`/f/markets/c/<2 letters>`), then give the Cart review block the "Apply market rules" setting. Today a market with extra ship days is incompatible with the Cart review block (`features/markets/README.md`) | Script change and budget |
| New | `extensions/preorder/blocks/sms-signup.liquid` | The consent text exists in English, French and Spanish only, because those are the three wordings the server records consent in. The other 21 storefront languages see English | Needs the server's consent wording in each language first, with legal review |

## 4. Server and shared modules

| ID | File | Change | Why not applied |
| --- | --- | --- | --- |
| S3-4 | `features/waitlist-import`, `features/plans` | Decide whether an import stops at a plan's alert limit, and what the rejected rows are told. Storefront signups stop; an import does not | A product decision (`../owner-tasks.md` section 12) |
| S3-2 (follow-up) | `features/signup` | The confirmation page could show the buyer the removal link after double opt-in. `privateAlertLink(env, shop, code)` in `alert-link.js` is the supported link and needs no shared edit. Nobody has made the change. Until then withdrawal after double opt-in is through the link in the restock email | Feature-level follow-up |
| S6-S1 (follow-up) | `features/support/index.js` | `sendMail` now accepts `replyTo`. The support ticket does not pass it yet: adding it to a ticket already in flight would turn its retry into "changed". Add it for new tickets only | Feature-level follow-up |
| S5-10 | `shop.js` | `SellingPlanGroupInput.preservesTransformations` (bundles that keep their selling plan) exists from Admin API 2027-01, not 2026-10. Using it means raising the API version in `shop.js` and a store test | API version change |
| S5-12 | `campaigns.js`, `batchFact` and `snapshot` | Decision: the batch check accepts a variant whose sibling has a pending offer, while the rule path refuses the whole product. Optional: a per-batch cache of `snapshot` by `product_gid` (a 2,000-variant product costs about 37 s today) | Decision first. The catalog engine spreads the cost over short steps, so it does not block |
| S5-13 | `targeting.js`, `targetProduct` | Tolerate `Product.variantsCount` being null | Only if `catalog-rules.md` step 9 finds a null on a store |
| S2-11 | `features/_wiring/fixture.mjs` | Add `displayFinancialStatus`, `displayFulfillmentStatus`, `paymentTerms.paymentTermsType` and two handlers to the deposits fixture | Optional. The wiring tests pass without it |
| S2-12 (part) | `docs/data-processing.md` | Mention that a deposit order row holds, while a charge is in flight, the payment mandate ID (cleared when the attempt is decided), Shopify's payment reference and transaction IDs | That document lists no feature tables today. Add it if the document ever lists stored fields per feature |
| Integration | `features/metafields/index.js` | It keeps its own `withinPlan` helper around `planGate` instead of the registry's `ctx.withinPlan`. Same behaviour while plans is loaded | Cleanup only |
| Markets | `server.js` built-in `/proxy/status`, `/proxy/cart`, `/proxy/subscribe` | Optional hardening: apply market rules on the built-in routes too (`marketDecision` in `features/markets`), so a hand-made request cannot skip the market path | Optional. The checkout Function is the enforcement point once it is deployed |
| Plans | `billing.js`, `planCharge()` | Optional: Shopify's guide now says a Dev Dashboard discount applies "starting on the next billing cycle", which may let the next-charge figure include discounts | Not needed for correctness |
| i18n | `alert-link.js`, `withdrawalStyle` | Add the `:lang()` rule for Hindi, Thai, Japanese, Korean and Chinese headings | Only if `i18n.md` step A.6.2 shows colliding marks |

## 5. Owner questions that came in as shared-edit requests

- **S6-P1, the production image.** `production/Dockerfile` cannot build from this
  repository as it stands. Not edited, because the real build uses a private bundle whose
  layout is not in the repository. Both layouts and the two-line fix are in
  `../owner-tasks.md` section 7.
- **The trust-proxy default, requested units per shop, and unconfirmed deposit terms.**
  Applied, but each changed behaviour in a way the owner should confirm:
  `../owner-tasks.md` section 13. **`price.active`** is accepted as any boolean only with
  `FEATURE_PLANS=1`; with the flag off the check is unchanged (`=== true`), same section.

## 6. Requests that were applied

For the record, so nobody re-applies them: `orders/create` registered for order mail; CORS
header on a refused body for the account routes; `TRUST_PROXY_HOPS`; 413 for an oversize
body on feature routes; `price.active` accepted as any boolean (tiered branch only, `FEATURE_PLANS=1`); overage only for a flat
meter; pending plan handle; `publicPlans` binding one JSON list; `terms` on publish with
deposits on; `canFulfill` on the staff session; the channel check before a first
publication; the market `withdraw` and `status` paths in the agreement gate; `alertPlan`
called by `alerts.js`; the attribution refund handler and its privacy coverage;
`awaitingConfirmation` in the privacy export; the optional scopes in
`shopify.app.example.toml`; the per-shop switch for requested units; the production start
check for an agreement gate; `.dockerignore` for test helpers; `replyTo` in `sendMail`;
`withdrawalPage` taking `env`; nine extension names shortened; the waitlist block's
confirmation text and country; French and Spanish theme-editor labels; the text alert
block moved into the theme extension; deposit plans in the Preorder block, cart review
and headless SDK; one Spanish name for the cancel link; the full-sentence locale keys.
