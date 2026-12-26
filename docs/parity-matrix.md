# STOQ parity matrix

Every row of the Features sheet in the STOQ case study (December 2026), with where
PreStockIt stands today and which workstream in `finish-plan.md` closes it.

**Status** comes from reading the code, theme blocks and help text, not from exercising
the app in a store. STOQ's column is its published capability list, not a tested one.

- **Built**: works today.
- **Flagged**: code exists but is off, or limited to the pilot store.
- **Partial**: some of the capability exists.
- **Missing**: nothing in the repo.

**Tier** is the lowest STOQ plan that includes the row.

## Preorders

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 1 | Monthly orders included (10/100/400/∞) | Free | Missing | Only a $0 plan is recognised, no order metering | BIL |
| 2 | Cost per extra order | Lite | Missing | No usage billing | BIL |
| 3 | No campaign count cap | Free | Built | Any number of per-variant offers | none |
| 4 | Preview design changes | Free | Built | Theme editor preview, placement check against a preview theme | none |
| 5 | Waitlist alongside a preorder | Free | Built | Optional buyer selector between paid preorder and free alert | none |
| 6 | Storefront preorder control | Free | Built | Preorder app block | none |
| 7 | Product label | Free | Built | Badge, countdown, collection and featured badges | none |
| 8 | Require acceptance of terms | Lite | Built | Acknowledgment checkbox setting | none |
| 9 | Schedule the selling window | Lite | Flagged | End cutoff and timed launch exist behind `CAMPAIGN_TOOLS` and `LAUNCH_SCHEDULER` | ENABLE |
| 10 | Localize offer | Lite | Partial | English, French, Spanish only | L10N |
| 11 | AI-assisted changes | Lite | Missing | | AI |
| 12 | Charge now or take a deposit | Free | Partial | Full payment only | PAY |
| 13 | Apply a promotion | Free | Missing | No preorder discount on the selling plan | PAY |
| 14 | Display savings and payment terms in cart | Lite | Partial | Cart review shows terms and existing discounts, no preorder saving | PAY |
| 15 | Change the balance date | Lite | Missing | | PAY |
| 16 | Collect balance at fulfillment or on a date | Lite | Missing | | PAY |
| 17 | Communicate shipping details | Free | Built | Ship date on product page, cart and emails | none |
| 18 | Cap sales quantity | Free | Missing | Launch flow requires "no quantity cap" | INV |
| 19 | Display shipping and payment in cart | Free | Built | Cart review and line property | none |
| 20 | Add cart metadata | Free | Built | Line item reminder property | none |
| 21 | Separate dispatches or hold them | Lite | Partial | Shopify schedules fulfillment from the plan; the app cannot hold or release | FUL |
| 22 | Process shipments in bulk | Lite | Missing | Batch worksheet is read-only | FUL |
| 23 | Target markets | Lite | Missing | | MKT |
| 24 | Require buyer acknowledgment | Lite | Built | Same setting as row 8 | none |
| 25 | Retail and wholesale orders | Free | Missing | Online Store retail only | CHN |
| 26 | Sell in person | Free | Missing | No POS support | CHN |
| 27 | No product count cap | Free | Built | | none |
| 28 | Accept orders at zero stock | Free | Built | This is the only mode today | none |
| 29 | Presell from existing stock | Free | Missing | Product must be fully sold out | INV |
| 30 | Match by vendor or product type | Free | Flagged | Batch drafts by vendor or type, small stores only | CAT |
| 31 | Load items from a CSV | Free | Flagged | CSV drafts, 25 rows maximum | CAT |
| 32 | Select a collection | Lite | Flagged | Up to 25 products per review | CAT |
| 33 | Apply across catalog | Lite | Partial | Whole catalog only when it has 25 products or fewer | CAT |
| 34 | Order administration | Free | Partial | Reports are read-only; no actions on orders | FUL |
| 35 | Performance overview | Free | Built | Dashboard stats and order report | none |
| 36 | Weekly and monthly summaries | Free | Partial | Weekly and monthly views in the app, no emailed digest | RPT |
| 37 | Download report data | Lite | Flagged | CSV export behind `ENABLE_ORDER_EXPORTS` | ENABLE |
| 38 | Send revised shipping information | Free | Built | Delay email on fulfillment reschedule | none |
| 39 | Text or email an order confirmation | Lite | Missing | Email arrives with M1 cancellation work, SMS later | MSG, SMS |
| 40 | Edit message content | Lite | Flagged | Template editor behind `MAIL_TEMPLATES` | ENABLE |
| 41 | Brand the sender address | Lite | Missing | One global sender | MSG |
| 42 | Hide vendor branding | Lite | Built | Buyer emails carry no PreStockIt branding | none |
| 43 | Translate messages | Lite | Partial | Three languages | L10N |
| 44 | Route preorder messages through Klaviyo | Lite | Missing | | INT |
| 45 | Shopify web store | Free | Built | | none |
| 46 | Featured items and quick purchase | Lite | Partial | Featured badge and quick-add redirect, no purchase from the card | WID |
| 47 | Market-specific presentation | Lite | Missing | | MKT |

## Back in stock

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 48 | Restock request control | Free | Built | Notify-me signup in the product block | none |
| 49 | No signup cap | Free | Built | | none |
| 50 | Choose items or variants | Free | Built | Per-variant waitlist on or off | none |
| 51 | Change signup messaging | Free | Built | Custom messages and labels | none |
| 52 | Adjust styling and behavior | Free | Built | Colours, fonts, button rules | none |
| 53 | Offer signup when one option sells out | Free | Built | Works per variant | none |
| 54 | Verify consent in two steps | Free | Missing | No double opt-in | SIGN |
| 55 | Collect quantity wanted | Lite | Flagged | Works only for one designated QA shop | ENABLE |
| 56 | Remove widget attribution | Lite | Built | Widget has no attribution | none |
| 57 | Capture marketing consent | Lite | Missing | Addresses are single-use by design | SIGN |
| 58 | Translate signup experience | Lite | Partial | Three languages | L10N |
| 59 | Rejoin in one action | Lite | Partial | Signup renewal by receipt exists, no one-click rejoin from the email | SIGN |
| 60 | Collect subscriber name | Lite | Missing | | SIGN |
| 61 | Inline registration | Lite | Built | Form is inline in the block | none |
| 62 | Market-specific registration | Lite | Missing | | MKT |
| 63 | Included alerts per month (30/1000/3000/∞) | Free | Missing | Mail jobs are counted but no limit applies | BIL |
| 64 | Email delivery | Free | Built | Resend | none |
| 65 | Text delivery | Lite | Missing | | SMS |
| 66 | Per-segment SMS pricing | Lite | Missing | | SMS |
| 67 | Edit restock messages | Free | Flagged | Template editor behind `MAIL_TEMPLATES` | ENABLE |
| 68 | Send on replenishment | Free | Built | Inventory webhook and worker | none |
| 69 | Set inventory threshold | Free | Built | Minimum stock per variant | none |
| 70 | Send follow-up reminders | Free | Missing | One notice per request | TRG |
| 71 | Set store sender address | Lite | Missing | | MSG |
| 72 | Remove email attribution | Lite | Built | No attribution in emails | none |
| 73 | Localize messages | Lite | Partial | Three languages | L10N |
| 74 | Restrict inventory locations | Lite | Missing | Location report is read-only; alerts use the online total | TRG |
| 75 | Market-specific alerts | Lite | Missing | | MKT |
| 76 | Use Flow for delivery | Lite | Missing | | INT |
| 77 | Klaviyo email and text delivery | Lite/Pro | Missing | | INT-PRO |
| 78 | Write HTML email templates | Pro | Missing | Editor changes copy, not HTML | MSG-PRO |
| 79 | Use own domain in text links | Pro | Missing | | SMS-PRO |
| 80 | Trigger on first product publication | Pro | Missing | | TRG-PRO |
| 81 | Release alerts in groups | Pro | Partial | "Limit emails to units in stock" is a form of batching | TRG-PRO |
| 82 | Trigger when any option returns | Pro | Missing | | TRG-PRO |
| 83 | Web storefront | Free | Built | | none |
| 84 | In-person registration | Free | Missing | | CHN |
| 85 | Custom storefront | Free | Partial | SDK can show offers and check alert availability; signup path unverified | DEV |
| 86 | Item detail pages | Free | Built | | none |
| 87 | Collection and homepage placement | Free | Partial | Badges only, no signup from a card | WID |
| 88 | Quick purchase and featured items | Lite | Partial | Same as row 46 | WID |
| 89 | Performance overview | Free | Built | Alert stats and delivery history | none |
| 90 | Weekly and monthly summaries | Free | Partial | In-app periods, no emailed digest | RPT |
| 91 | Live item demand | Free | Built | Watchboard and "waiting now" | none |
| 92 | Edit subscriber records | Free | Partial | Owner can view and stop a request, not edit | RPT |
| 93 | Attribute recovered orders | Free | Missing | Code states there is no order-to-alert match | RPT |
| 94 | Upload waiting list | Free | Missing | Migration panel validates a CSV but imports nothing | RPT |
| 95 | Download CSV data | Lite | Flagged | Waitlist CSV export behind a flag | ENABLE |

## Integrations, developer, support, other, billing

| # | STOQ capability | Tier | Status | What we have / what is missing | Workstream |
|---|---|---|---|---|---|
| 96 | Flow integration | Free | Missing | | INT |
| 97 | Save signups as Shopify customers | Lite | Missing | | SIGN |
| 98 | Klaviyo, Omnisend and Mailchimp list sync | Lite | Missing | | INT |
| 99 | Shopify translation integration | Lite | Missing | | L10N |
| 100 | Klaviyo messaging for both workflows | Lite | Missing | | INT |
| 101 | Developer interfaces and client library | Free | Partial | Storefront SDK exists, no public API or docs site | DEV |
| 102 | Shopify metadata | Free | Missing | No metafields written | DEV |
| 103 | Advanced theme mode | Free | Partial | Advanced button rules only | DEV |
| 104 | Round-the-clock human help | Free | Missing | Staffing, not code | SUP |
| 105 | Slack access | Unlimited | Missing | Staffing, not code | SUP-PRO |
| 106 | 24 languages | Free | Partial | Three | L10N |
| B1 | Monthly subscription tiers | n/a | Missing | | BIL |
| B2 | Optional charge per excess alert | Lite | Missing | | BIL |
| B3 | 14-day trial | Lite | Missing | | BIL |
| B4 | 0% revenue commission | Free | Built | | none |
