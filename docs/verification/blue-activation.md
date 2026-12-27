# PreStockIt staging verification

The [versions 34 and 35 evidence](beta-ticket-review.md) supersedes the affected checks below. Keep the original inventory counts as history.

December 26, 2026 · Shopify version 32 · ThemeLizard development store only · Merchant access closed

The original inventory listed 43 features as Off and 12 as Enabled. This record tracks those same 55 IDs. The other 55 inventory rows and the separate 318-requirement roadmap are outside these counts.

| Result | Rows | What the evidence establishes |
|---|---:|---|
| Verified | 15 | The named buyer or operator path passed against the restricted staging app. Each row states the boundary. |
| Partial | 26 | A component was deployed, a provider responded or a store-backed check passed. The listed end-to-end check remains open. |
| Local | 2 | Tests or schema checks passed without a live transaction for this path. |
| Gated | 7 | A platform limitation, missing approval or provider configuration blocks the feature. |
| Deferred | 5 | The owner postponed these external provider tests. |

These are evidence levels. A successful test of an optional setting does not leave the setting enabled. Shared tests, such as the Cedar lifecycle, cover several rows. Keep staging isolated, restrict preorders to sold-out QA products with fulfillable demand, and exclude finite runs and mixed-stock products.

## What changed

- Version 29 added eleven Flow definitions and two validation Functions. Version 31 added the four-target POS extension, POS embedding and location and market reads. Version 32 changed only the quick-action theme asset. All 18 extension identities and the staging permissions were preserved on the last release.
- The effective installation grants include locale, translation, market and location reads plus merchant-managed fulfillment writes. No translation-write permission was needed. Language publication, checkout rules, register installation, deposits, paid billing and marketing connectors stayed off. A temporary log-only Flow workflow was activated and removed.
- The Railway package uses 194 selected build inputs. Its 190 deployed runtime files matched the tested source after applying the approved build substitutions. The server initialized with 32 features, 30 panels and 92 feature modules, with optional flags both on and off. Shipping a new Shopify version and updating the server are separate operations.
- The isolated tests used fresh in-memory databases. Only approved catalog, stock and market reads informed those checks. A separate disposable test wrote a real Shopify selling plan through the pricing engine. It used no merchant campaign publication, persisted subscriber imports or recurring schedules. The SDK, widget, buyer confirmation, editor previews, provider sends and temporary metadata checks below are identified separately.

## Five checks to prioritize

1. **Checkout safety.** Shopify marks preorders unsupported for [Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces). The two dashboards display this limit in English, French and Spanish. Both Functions passed 25 ordinary runner cases combined. Separate stress cases exceeded the [11 million instruction limit at 200 lines](https://shopify.dev/docs/api/functions/latest#dynamic-limits), at roughly 19.77 million for distinct caps and 53.16 million for the irregular market rule. Keep both rules inactive. Releasing a Function cannot justify a hard availability claim.
2. **Order and pricing tests.** Use new authorized test payments for discounted checkout, balances, a shared-group split and interrupted fulfillment batches. Do not edit existing orders. Keep paid subscription changes separate from purchase-option tests.
3. **Buyer surfaces.** Verify quick cart lines on a second theme, the embedded download on a supported desktop browser, restricted staff and a native POS register. The signed-in order status block remains a separate release check.
4. **Workflow and delivery.** Use a dedicated delivery workflow to verify fallback and no duplicate email. Verify an actual scheduled boundary, opt-out and inventory suppression before recurring sends.
5. **External setup.** Keep paid tiers, event billing, merchant-owned sender domains, SMS and external marketing off until each provider can be checked with the necessary account, authorization and test recipients.

## ThemeLizard follow-up on version 32

### Collection signup and Shopify Flow

The development store had no Flow installation. The temporary workflow **PreStockIt QA Cedar** linked **Restock signup created** to Shopify's [Log output](https://help.shopify.com/en/manual/shopify-flow/reference/actions/log-output). Its message included only the variant ID, variant title and waiting count. The activation callback enabled the topic and the scanner had a cursor before the signup.

Dawn showed Cedar and Pine on the All products grid. One Cedar submission produced one delivered confirmation. Before confirmation, the request was pending with no active alert or Flow event. After explicit confirmation, Shopify showed one completed run with the expected Cedar variant and a waiting count of one. PreStockIt recorded one accepted submission, one attempt and a cleared payload. The log step ran inside Shopify. This does not exercise the separate PreStockIt delivery action.

Withdrawal removed the alert. The deactivation callback disabled the trigger. The workflow was deleted, Shopify confirmed uninstall and the draft editor showed both Save and Undo disabled. Shopify indicated it retains recent run history for 14 days. No workflow remains active.

### Targeting and discounted cart

One new tracked, zero-stock product, one variant and one manual collection were used. The product was published only to Online Store. The small and bulk targeting paths each ran vendor, type, tag, collection and catalog selection. The bulk path also ran a CSV case. The 11 cases saved exactly one eligible draft apiece in isolated memory databases. All five changed selections rejected the earlier review. The tests used 56 live Shopify reads, limited to that product and collection. This does not measure an entire large store.

The dedicated product required a selling plan before continued selling was enabled. The production pricing engine used an isolated journal and the real Shopify Admin API for this synthetic test. The merchant launch screen and operator enrollment were outside the test. No launch approval was created. Background deposits and paid billing stayed off.

Shopify confirmed one variant-specific, full-payment preorder scheduled for February 15, 2027 at noon UTC. The original $50 allocation carried 15% off, with $42.50 due today and no later balance. The unpublished Dawn product block contained exactly one matching full-charge element and no partial-payment element. Shopify rejected a no-plan request with 422 and left the disposable cart empty. The [Shopify Ajax Cart API](https://shopify.dev/docs/api/ajax/reference/cart) accepted the approved plan, returned one matching unit and reported $42.50 for both the line and the cart. The rendered Dawn cart showed the product, date and price. No checkout was submitted.

The test removed its exact cart line and confirmed an empty cart, retired its owned plan group, reverted inventory policy to DENY, restored normal product sales and removed the collection and product. Fresh Shopify reads confirmed all three resources absent. The first catalog check still showed the fixture. The next completed sync cleared its active URL. No pending plan, active test offer or usage charge remained.

### Disagreement between Shopify group reads

Shopify returned a product count of zero while the product and variant connections showed the newly created group. A read-only recovery confirmed the exact recorded merchant code, variant, group and price without repeating the mutation. QA Duo reproduced this discrepancy after the deployment. Each selected variant had one group, the product connection showed two and the product count reported zero. The alert-only product showed zero on all three reads.

Protection and restoration now check the product connection in addition to the count and variant data before changing product-wide checkout behavior. A new or unreadable sibling group stops the operation. This was checked against the 2026-10 schema, synthetic conflicting responses and live, read-only QA product queries. No existing product was changed.

### First publication and any-option delivery

Both signups used the real Waitlist signup block in unsaved Dawn previews. The temporary product started in draft with two tracked, sold-out variants. Confirmation was set to all shoppers during the rehearsal. The first signup stayed pending through the link GET. An explicit confirmation showed one waiting buyer in the dashboard. Publishing to Online Store with one Sky unit sent one publication email. The second signup recorded the already available Sky option and waited while Ocean had no stock. Adding one Ocean unit triggered one availability email with the correct Ocean link.

Resend reported all four messages delivered to the approved inbox. Each of the two confirmation messages and two alerts had one provider attempt. Both alert records cleared the email and sealed messages after acceptance. Signed removal links deleted the two requests. The launch and any-option setting were disabled, regional confirmation restored, no reminders or marketing enabled, and the product deleted. Shopify confirmed absence and the next sync removed both active URLs. Both editors showed Save and Undo disabled after reverting changes.

Two problems appeared in this rehearsal.

- The initial catalog refresh showed Sky alone. A manual sync showed both variants. The new scanner counts distinct siblings across pages, including untracked variants, and makes at most one direct lookup per scan for an incomplete product with up to 100 variants. A count smaller than the observed family cannot qualify a product for single-variant protection. The direct query returned both QA Duo variants on ThemeLizard. Tests cover simulated indexing lag and incomplete responses.
- The confirmation instructions incorrectly implied that opening the link alone sufficed. The any-option confirmation named the already available Sky variant. The new English, French and Spanish instructions require the confirmation button, distinguish publication from an option returning and avoid arbitrary variant names. The notification itself identified Ocean correctly. Automated tests passed and the staging service rendered the revised confirmation in all three languages. No fifth waitlist email was sent.

### Mixed-order fulfillment

The Dawn product page and [Shopify test gateway](https://help.shopify.com/en/manual/checkout-settings/test-orders/payments-test-mode) produced **#1011** with one Amber preorder at USD 12 and one ordinary Standard unit at USD 2. Shopify marked the order as a test. Its subtotal was USD 14, tax USD 1.25 and simulated total USD 15.25. Shopify had already separated the lines. The split operation returned “already” with zero mutations. This does not prove a split mutation on a shared fulfillment order.

The deployed fulfillment engine used an isolated job journal and the actual store API. It moved Amber from January 5 to January 7 at noon UTC. The standard item initially stayed open and unchanged. The rescheduled webhook was processed. Resend reported delivery of the original confirmation and date-change notice to the QA inbox. Both contained management links. The second email included both dates.

**Safety finding.** Shopify offered only [mark as open](https://shopify.dev/docs/api/admin-graphql/latest/mutations/fulfillmentOrderOpen) for the scheduled group. Opening it closed the ordinary group. A [line-specific hold](https://shopify.dev/docs/api/admin-graphql/latest/mutations/fulfillmentOrderHold) created a replacement open group for Standard with Amber’s January 7 timestamp. The QA comparison caught the change. A [targeted release](https://shopify.dev/docs/api/admin-graphql/latest/mutations/fulfillmentOrderReleaseHold) removed the app’s hold and returned Amber to scheduled. The QA harness prevented a second open from reaching Shopify. No shipment was created.

Shopify Admin canceled only #1011, restocked both items and refunded the full test payment to the original test method. The Admin API confirmed a successful test refund, zero net payment, no shipments and all three fulfillment groups closed with zero remaining units. The new guard checks all outstanding lines before allowing a scheduled group to open.

### Fulfillment retest after the guard

The retest used two new test-gateway checkouts through the unpublished Dawn theme. The deployed engine ran against ThemeLizard with an isolated job journal. These checks exercise the engine and Shopify API. They do not establish that staff can complete every dashboard step.

- **#1012, mixed, USD 15.25.** Shopify assigned Standard to an open group and Amber to a separate group scheduled for January 5. The engine refused both hold and release with `open_merge_risk`. A separate test safeguard would have stopped an unexpected write. There was no mutation attempt or job step. Both fulfillment IDs, dates, quantities and statuses stayed unchanged. Split already had the requested result.
- **#1013, Amber only, USD 13.07.** The scheduled group opened and moved to `ON_HOLD` with one app-owned hold. Targeted release removed that hold. Shopify returned the group to scheduled, then the app safely opened it. A fresh read showed `OPEN`, zero holds and no shipment.

Resend confirmed both preorder emails. Shopify Admin canceled the two test orders with restocking and refunds to the original test method. The Admin API confirmed successful test refunds, USD 0 net, no shipments, all three groups closed and zero units remaining across these two orders. Amber and Slate were back at zero tracked units. Standard remained untracked with its original counter. All three confirmation jobs, including #1011, cleared their order references and messages. There were no pending plans or usage charges.

The staging deployment matched the tested build on all 190 runtime files. Only ThemeLizard was present. Production reported closed merchant access and anonymous requests to the protected staging endpoints returned 401.

## Evidence by original row

| Row | Feature | Result | Observed result and next check |
|---|---|---|---|
| 1 | Plan-specific order limits | Partial | The live Free subscription matched the 25-order allowance. Usage enforcement is off. Test a period rollover and stop new orders at the threshold without touching existing orders. |
| 2 | Extra order fees | Gated | Consent, caps and replay checks passed locally. Shopify usage events need configured meters and a test subscription. No charges were sent. |
| 13 | Preorder discounts | Verified | The production pricing engine created a pay-in-full plan with 15% off $50. Dawn displayed $42.50 USD, the no-plan request failed and the exact plan survived a $42.50 cart. No payment, admin launch, fixed-amount sale or live deposit was tested. |
| 16 | Balance collection | Gated | Collection and retry tests passed locally. Deferred payments need payment permissions and an eligible test gateway. Prove settlement and recovery before enabling. |
| 18 | Quantity caps | Gated | Counting and reconciliation are available. The dashboard warns that validation cannot guarantee a hard limit on preorders. Keep finite runs out of the pilot. |
| 21 | Separate or hold shipments | Partial | Rescheduling and notification passed on #1011. The new guard refused both risky operations on #1012. Hold and release passed on #1013. Shopify had already separated the mixed orders. A real split of a shared group remains unverified. |
| 22 | Bulk fulfillment actions | Partial | The controls are available. Test a dedicated batch, interruption and resume. Jobs still rely on the staff browser. |
| 23 | Target by market | Partial | Imported two active markets into memory with 236 regions and one region respectively. Widget filtering is separate from checkout. Shopify does not support this validation target on preorders. |
| 30 | Vendor, type and tag targeting | Verified | The small and bulk targeting engines each selected the sole matching variant by vendor, product type and tag using live Shopify responses. The isolated drafts and stale-review checks passed. Large-catalog performance remains separate. |
| 31 | Product CSV import | Partial | Replaying a variant CSV and processing the new product through the catalog import handler each saved one in-memory draft. Still verify the merchant file picker and persistent application before a large import. |
| 32 | Collection targeting | Verified | Both targeting engines rechecked live membership of the dedicated one-product collection. Each saved the correct isolated draft. The bulk engine refused confirmation after exclusion invalidated the prior selection. |
| 33 | Catalog-wide targeting | Partial | The full 13-product scan saved two eligible drafts in memory. A live ID filter returned the expected ten products after the third. A cursor after the fifth returned the expected eight. All counts were present. Test large-store performance and interruption recovery. |
| 36 | Scheduled preorder reports | Partial | Both QA report formats reached the inbox. Generated prior-week and prior-month previews on staging and verified that all nine current-week test orders were excluded. Check automatic delivery across a real schedule boundary. Recurrence is off. |
| 37 | Order report CSV | Partial | A dated filter produced 445 CSV bytes with test orders #1009 and #1010. A wider range without plan identity stopped. Verify a file saved from embedded admin and repeat as restricted staff. |
| 40 | Preorder message editor | Partial | Staging mail templates are enabled. Test saving, previewing and reverting a preorder template with a dedicated order. The delivered HTML check did not override buyer order mail. |
| 41 | Merchant email sender | Gated | The approved default sender worked. A merchant-owned domain, domain verification and reply-to checks need authorized provider setup. |
| 43 | Email translation | Partial | Expanded locales and templates are enabled. French HTML reached the QA inbox. Check fallback and recipient language selection on actual notifications. |
| 44 | Klaviyo preorder messaging | Deferred | Klaviyo tests were postponed. Verify event deduplication, profile mapping and suppression in an isolated account before enabling. |
| 46 | Quick purchase and featured products | Partial | Dawn showed Amber and Slate at USD 12 with distinct January 5 and 12 estimates and an unchecked acknowledgment. Verify cart contents and changed prices on each target theme before enabling purchases. |
| 54 | Double opt-in | Verified | A real Cedar signup stayed pending through the email link GET. Explicit confirmation activated it. The SDK and quick signup also required confirmation. |
| 55 | Requested quantity | Verified | The Cedar form stored three requested units. The SDK test subscriber was edited to two. The shop setting was restored. Requested quantity does not reserve stock. |
| 57 | Marketing consent | Verified | The optional box began unchecked. A checked signup saved consent evidence. No external marketing sync ran. |
| 59 | One-click rejoin | Verified | A delivered alert allowed rejoining using its signed link. The new alert could be withdrawn. Disabling rejoin prevented further use. |
| 60 | Subscriber names | Verified | The synthetic first name survived the opt-in flow and was removed with the signup. The optional field was switched back off. |
| 63 | Notification allowances | Partial | Free mapped to 100 alerts. Tests now count the first accepted publication or any-variant alert once, excluding retries, confirmations and reminders. Usage limits and charges remain off. Verify a live meter before activation. |
| 65 | SMS delivery | Deferred | Twilio testing was deferred. A registered sender and an authorized test number are needed for opt-in, delivery and STOP. |
| 67 | Restock email editor | Partial | The editor is enabled and the standard restock email arrived. Prove a saved custom template through a full signup and restock, then restore it. |
| 70 | Follow-up reminders | Local | Consent, purchase suppression and cleanup tests passed. No follow-up emails were scheduled. Verify timing, suppression and withdrawal in a controlled send. |
| 71 | Custom sender for alerts | Gated | The shared sender delivered restock mail. Verify sending and reply-to with an authorized merchant domain before enabling custom identity. |
| 74 | Location-specific alerts | Partial | Shopify returned two locations. Cedar was linked to one. Both location filters and the combined view correctly held the zero-stock request. Verify positive-stock filtering and delivery with isolated inventory. |
| 75 | Market-specific alert delivery | Partial | Live market data drove isolated checks for blocked Canada, allowed US and a restored Canadian link. Confirm actual delivery to eligible regions only. |
| 76 | Shopify Flow delivery | Partial | The separate signup trigger passed. Alert delivery stayed on email. Verify the delivery handoff and failure fallback with no duplicate email before routing notifications through Flow. |
| 78 | HTML email editor | Partial | The sanitized French HTML template rendered and reached the approved inbox. Verify saved editor changes and rendering across email clients. |
| 79 | Custom domains in SMS links | Deferred | SMS domain testing is postponed with Twilio. Verify domain ownership, redirects and opt-out links before enabling. |
| 80 | First publication alerts | Verified | A confirmed signup in a Dawn homepage draft triggered one delivered alert on first Online Store publication. Buyer removal and cleanup passed. Scheduled publication and republication remain separate cases. |
| 81 | Alert batches | Partial | An isolated stock transition released the oldest subscriber with a one-per-15-minute rule. Check the next real interval and stock depletion before sending a second batch. |
| 82 | Any variant returns | Verified | The product-page signup ignored in-stock Sky. A single Ocean restock triggered one delivered email linked to Ocean. Removal passed. The revised confirmation passed automated checks and rendered on staging in English, French and Spanish without another send. |
| 84 | POS waitlist | Partial | The staging POS extension bundles four targets. A real POS device still needs to add the tile, test identity and confirm a signup. No register changed. |
| 85 | Headless signups | Verified | The headless SDK created one live Cedar request and the buyer confirmed it. Eight isolated Hydrogen checks passed. A deployed Hydrogen storefront remains a separate compatibility check. |
| 87 | Collection and homepage signup | Verified | Dawn submitted confirmed Cedar signups from a collection card and a standalone homepage product. Both supported withdrawal. Neither preview was saved. Other themes still need their own compatibility checks. |
| 88 | Quick signup | Verified | On version 32 the standalone Dawn button appeared, submitted Cedar, delivered the opt-in link and allowed confirmation and withdrawal. All preview edits were undone. |
| 90 | Scheduled waitlist reports | Partial | Both QA summaries included waitlist reporting. Both live previews rendered without scheduling mail. Prove scheduled delivery with a nonempty period. |
| 92 | Subscriber management | Verified | The owner changed the confirmed SDK signup to two units and French, verified persistence and withdrew it. This test does not establish email-address editing or a live variant move. |
| 93 | Recovered sales attribution | Local | Paid-line allocation, duplicate events, discount and refund tests passed. Regression coverage asserts the exact protected record even when digits of an order number recur inside a timestamp. No live recovered sale is claimed. |
| 94 | Subscriber CSV import | Partial | Ran the deployed import handlers in memory using Cedar. One request awaited confirmation. Three invalid rows were rejected. Identical retries were stable and changed content on the same line was refused. No email was sent. Verify the full file picker and approval path. |
| 95 | Waitlist CSV export | Partial | Cedar generated 600 waitlist CSV bytes. The export excluded addresses and credentials. Complete embedded download and staff checks as for row 37. |
| 96 | Shopify Flow integration | Partial | The Restock signup created trigger and its activation and deactivation callbacks worked in Shopify Flow. One confirmed signup resulted in one successful Log output action. Six other triggers, three PreStockIt actions, replay and delivery fallback still need live coverage. |
| 98 | Marketing list sync | Deferred | Klaviyo, Mailchimp and Omnisend tests are postponed. Validate confirmed opt-ins, suppression and withdrawal separately for each provider. |
| 99 | Translate & Adapt | Partial | Two temporary sources were marked translatable, read back and removed. Only English was available. Verify a second language and translation readback. No language was published. |
| 100 | Klaviyo lifecycle events | Deferred | Klaviyo lifecycle tests were postponed. Check preorder and restock event payloads and replay against a test account. |
| 101 | Public API and SDK | Verified | A temporary read key returned QA catalog data, denied a write with 403 and returned 401 after revocation. A separate key completed the approved signup. Both were revoked. |
| 102 | Shopify metafields | Partial | Wrote and read an app-owned Cedar field, then verified its deletion. Bulk sync, reconciliation after changes and cleanup on opt-out still need a store rehearsal. |
| B1 | Subscription tiers | Partial | The Partner API returned Free with a 30-day billing period and no trial. Paid plan handles, tier transitions and entitlements remain unverified. |
| B2 | Charge per extra alert | Gated | Allowance tracking was corrected. No billable event was submitted. Configure the approved meter and prove consent, spending caps, reconciliation and retry on a test plan. |
| B3 | 14-day trial | Gated | Shopify controls trial duration. Verify the 14-day dates, cancellation, expiry and no usage charges during a trial on a paid test tier. |

## Cleanup and reproducibility

- Cedar went from zero to one and back to zero. Both inventory events were processed and the eligible alert sent once. The restored shop policy uses regional confirmation. Quantity, first name, consent, rejoin and customer synchronization are off. No active or pending test signup, consent profile, follow-up, customer sync, active API key, pending Flow handoff or usage charge remained.
- For Dawn, the standalone block previously waited for an intersection even though its only child was hidden. The fix immediately looks up the single selected product and keeps lazy lookup for card lists. The buyer confirmed and withdrew the new signup. The editor showed disabled Save and Undo controls after cleanup. No theme was saved or published.
- The CSV fallback offers an explicit save link for 60 seconds when automatic downloads are blocked. A local Chromium test saved the expected bytes. The embedded test produced the CSV but supplied no saved file or download event, so both exports remain partial.
- Two source fields and one QA metafield were removed, with absence verified by a fresh read. The two temporary API keys are revoked. The two report previews and the French HTML sample went only to the approved QA recipient. Do not replay the one-time mail rehearsal.
- Use [the local test instructions](../../TESTING.md), [the release checklist](../../TASKS.md) and [the feature runbooks](../verification.md) for follow-up. Keep private deployment settings, API keys, buyer links and inbox details outside Git.
