# PreStockIt staging verification

December 26, 2026 · Shopify version 32 · ThemeLizard development store only · Merchant access closed

The original inventory listed 43 features as Off and 12 as Enabled. This record tracks those same 55 IDs. The other 55 inventory rows and the separate 318-requirement roadmap are outside these counts.

| Result | Rows | What the evidence establishes |
|---|---:|---|
| Verified | 9 | The named buyer or operator path passed against the restricted staging app. Each row states the boundary. |
| Partial | 29 | A component was deployed, a provider responded or a store-backed check passed. The listed end-to-end check remains open. |
| Local | 5 | Tests or schema checks passed without a live transaction for this path. |
| Gated | 7 | A platform limitation, missing approval or provider configuration blocks the feature. |
| Deferred | 5 | The owner postponed these external provider tests. |

These are evidence levels. A successful test of an optional setting does not leave the setting enabled. Shared tests, such as the Cedar lifecycle, cover several rows. Keep staging isolated, restrict preorders to sold-out QA products with fulfillable demand, and exclude finite runs and mixed-stock products.

## What changed

- Version 29 added eleven Flow definitions and two validation Functions. Version 31 added the four-target POS extension, POS embedding and location and market reads. Version 32 changed only the quick-action theme asset. All 18 extension identities and the staging permissions were preserved on the last release.
- The effective installation grants include locale, translation, market and location reads plus merchant-managed fulfillment writes. No translation-write permission was needed. Language publication, checkout rules, Flow workflows, register installation, deposits, paid billing and marketing connectors stayed off.
- The Railway package uses 194 selected build inputs. Its 190 deployed runtime files matched the tested source after applying the approved build substitutions. The server initialized with 32 features, 30 panels and 92 feature modules, with optional flags both on and off. Shipping a new Shopify version and updating the server are separate operations.
- The isolated tests used fresh in-memory databases. Only approved catalog, stock and market reads informed those checks. They did not publish campaigns, write real subscriber imports or schedule automatic sends. The SDK, widget, buyer confirmation, editor previews, provider sends and temporary metadata checks below are identified separately.

## Five checks to prioritize

1. **Checkout safety.** Shopify marks preorders unsupported for [Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces). The two dashboards display this limit in English, French and Spanish. Both Functions passed 25 ordinary runner cases combined. Separate stress cases exceeded the [11 million instruction limit at 200 lines](https://shopify.dev/docs/api/functions/latest#dynamic-limits), at roughly 19.77 million for distinct caps and 53.16 million for the irregular market rule. Keep both rules inactive. Releasing a Function cannot justify a hard availability claim.
2. **Order and pricing tests.** Use new payment-authorized test fixtures for discounts, balances and fulfillment actions. Do not edit existing orders. Keep paid subscription changes separate from purchase-option tests.
3. **Buyer surfaces.** Verify quick cart lines on a second theme, the embedded download on a supported desktop browser, restricted staff and a native POS register. The signed-in order status block remains a separate release check.
4. **Workflow and delivery.** Use a dedicated Flow workflow and disposable alerts to verify one trigger, a fallback and no duplicate email. Verify an actual scheduled boundary, opt-out and inventory suppression before recurring sends.
5. **External setup.** Keep paid tiers, event billing, merchant-owned sender domains, SMS and external marketing off until each provider can be checked with the necessary account, authorization and test recipients.

## Evidence by original row

| Row | Feature | Result | Observed result and next check |
|---|---|---|---|
| 1 | Plan-specific order limits | Partial | The live Free subscription matched the 25-order allowance. Usage enforcement is off. Test a period rollover and stop new orders at the threshold without touching existing orders. |
| 2 | Extra order fees | Gated | Consent, caps and replay checks passed locally. Shopify usage events need configured meters and a test subscription. No charges were sent. |
| 13 | Preorder discounts | Local | The 2026-10 mutations validated. A $50 base yielded $42.50 after 15% off and $40 after $10 off. Verify a dedicated offer through price display, cart and test checkout. The deposits module is off. |
| 16 | Balance collection | Gated | Collection and retry tests passed locally. Deferred payments need payment permissions and an eligible test gateway. Prove settlement and recovery before enabling. |
| 18 | Quantity caps | Gated | Counting and reconciliation are available. The dashboard warns that validation cannot guarantee a hard limit on preorders. Keep finite runs out of the pilot. |
| 21 | Separate or hold shipments | Partial | The staging app has merchant-managed fulfillment write access. No existing fulfillment was changed. Hold, split and release a dedicated test fulfillment and verify Shopify state. |
| 22 | Bulk fulfillment actions | Partial | The controls are available. Test a dedicated batch, interruption and resume. Jobs still rely on the staff browser. |
| 23 | Target by market | Partial | Imported two active markets into memory with 236 regions and one region respectively. Widget filtering is separate from checkout. Shopify does not support this validation target on preorders. |
| 30 | Vendor, type and tag targeting | Partial | The live vendor scan matched 13 products and produced two eligible drafts in memory. Check a known type, tag and a large store before bulk use. |
| 31 | Product CSV import | Partial | Replaying the Cedar targeting CSV produced one draft in memory. Verify file selection, review and persistence in a disposable shop before a large import. |
| 32 | Collection targeting | Partial | A live collection returned one match but no eligible draft. Repeat on a collection with an eligible product and change membership before applying. |
| 33 | Catalog-wide targeting | Partial | A live 13-product catalog scan produced two eligible drafts in memory. No offers were published. Measure a large catalog and recovery from interruption. |
| 36 | Scheduled preorder reports | Partial | Resend delivered both weekly and monthly QA summaries using empty test data. Verify a scheduled boundary with approved nonempty data. Recurrence is off. |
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
| 74 | Location-specific alerts | Partial | Shopify returned two locations and Cedar was linked to one. The isolated filter distinguished linked and excluded locations and held zero stock. Verify positive stock and delivery at each location. |
| 75 | Market-specific alert delivery | Partial | Live market data drove isolated checks for blocked Canada, allowed US and a restored Canadian link. Confirm actual delivery to eligible regions only. |
| 76 | Shopify Flow delivery | Partial | Released the Flow handoff definitions with no workflows active. Prove one triggered handoff and fallback after a failed delivery with no duplicate email. |
| 78 | HTML email editor | Partial | The sanitized French HTML template rendered and reached the approved inbox. Verify saved editor changes and rendering across email clients. |
| 79 | Custom domains in SMS links | Deferred | SMS domain testing is postponed with Twilio. Verify domain ownership, redirects and opt-out links before enabling. |
| 80 | First publication alerts | Local | Publication transition and duplicate-suppression tests passed. Verify first publication of a dedicated unpublished product and exactly one delivery. |
| 81 | Alert batches | Partial | An isolated stock transition released the oldest subscriber with a one-per-15-minute rule. Check the next real interval and stock depletion before sending a second batch. |
| 82 | Any variant returns | Local | Any-variant registration, delivery and counting are covered by tests. Exercise the separate signup block through a sibling variant restock and withdrawal on a real theme. |
| 84 | POS waitlist | Partial | The staging POS extension bundles four targets. A real POS device still needs to add the tile, test identity and confirm a signup. No register changed. |
| 85 | Headless signups | Verified | The headless SDK created one live Cedar request and the buyer confirmed it. Eight isolated Hydrogen checks passed. A deployed Hydrogen storefront remains a separate compatibility check. |
| 87 | Collection and homepage signup | Partial | Dawn collection and homepage cards displayed both alert variants. The standalone homepage product block completed signup and withdrawal. Verify submission from a collection and on other supported themes. |
| 88 | Quick signup | Verified | On version 32 the standalone Dawn button appeared, submitted Cedar, delivered the opt-in link and allowed confirmation and withdrawal. All preview edits were undone. |
| 90 | Scheduled waitlist reports | Partial | The same two QA summaries included waitlist reporting. Prove a scheduled nonempty report. No recurring delivery was left enabled. |
| 92 | Subscriber management | Verified | The owner changed the confirmed SDK signup to two units and French, verified persistence and withdrew it. This test does not establish email-address editing or a live variant move. |
| 93 | Recovered sales attribution | Local | Tests cover paid-line allocation, duplicate events, discounts and refund adjustments. Test orders are deliberately excluded from revenue. No live recovered sale is claimed. |
| 94 | Subscriber CSV import | Partial | Ran the deployed import handlers in memory using Cedar. One request awaited confirmation. Three invalid rows were rejected. Identical retries were stable and changed content on the same line was refused. No email was sent. Verify the full file picker and approval path. |
| 95 | Waitlist CSV export | Partial | Cedar generated 600 waitlist CSV bytes. The export excluded addresses and credentials. Complete embedded download and staff checks as for row 37. |
| 96 | Shopify Flow integration | Partial | Released seven triggers, three actions and lifecycle support. Workflow execution, retries and deactivation still need a disposable workflow. |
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
