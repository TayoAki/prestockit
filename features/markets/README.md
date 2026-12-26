# Markets (`FEATURE_MARKETS`, off by default)

Per-market rules for preorders and restock alerts (parity rows 23, 47, 62, 75).

A market here is a named set of countries with its own switches: preorders
offered or not, extra days on the ship date, buyer wording in English, French
and Spanish, restock signup allowed or not, alert language, alerts sent or
not, currency and storefront address. Merchants type markets in by hand or
import them from Shopify Markets (read only, needs `read_markets`). A variant
can have an exception inside one market (opened, closed, or its own later
ship date). Countries in no market follow three shop-wide defaults.

## How the storefront reaches it

The Preorder and Cart review blocks gained one setting, **Apply market rules**
(the two badge blocks did not: collection and featured badges are the same in
every market, although the `/badges` route is market-aware on the server). When it is
on, the block's proxy path becomes
`<proxy>/f/markets/c/{{ localization.country.iso_code }}`, so every request
the widget already makes (`/status`, `/cart`, `/badges`, `/subscribe`,
`/withdraw`) arrives at `POST /proxy/f/markets/c/<country>/<route>`. The
feature resolves the market from the country, then hands the request to the
built-in route and narrows its answer. It never widens it: validation, rate
limits and every other rule of the built-in route still apply. The widget
scripts are unchanged.

The new **Market notice** block shows the market wording and tells the buyer
when preorders or alerts are not offered in their region. It reads the answer
the Preorder block already received (`state.market`) and makes no request.

## What is enforced, and what is presentation

| Rule                                                | Where it is applied                                                                                                                                      | Strength                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preorder closed for a market or variant             | Checkout validation function `extensions/prestockit-market-guard`, reading the rules this feature publishes to the shop metafield `$app:markets`/`guard` | **Enforced at checkout**, for the buyer's country and every delivery country, whatever path put the line in the cart. Only once the owner deploys the function and the merchant activates the rule (see that directory's README). Until then: not enforced                                                       |
| Preorder closed for a market or variant             | Market proxy path: `/status` answers `blocked`, `/cart` answers `blocked`, `/badges` is empty                                                            | Presentation. The country is whatever the browser says, and the built-in `/proxy/status` and Shopify's own `/cart/add` are still reachable                                                                                                                                                                       |
| Market ship date                                    | Market proxy path replaces `eta` in `/status` and `/cart`                                                                                                | Presentation and order record: the buyer sees it on the product page, in the cart review and as the "Expected shipment" line property. It can only be later than the offer's date. Shopify's purchase option label and fulfillment schedule keep the offer's date, because there is one selling plan per variant |
| Market wording                                      | `state.market.notes`, shown by the Market notice block                                                                                                   | Presentation                                                                                                                                                                                                                                                                                                     |
| Signup closed for a market                          | Market proxy path: `/status` hides the form, `/subscribe` answers 409                                                                                    | Presentation. A buyer who posts to the built-in `/proxy/subscribe`, or claims another country, can still sign up                                                                                                                                                                                                 |
| Alert language per market                           | Market proxy path sets the signup's `locale` before the built-in route stores it                                                                         | Applied on the server for signups through the market path                                                                                                                                                                                                                                                        |
| Market of each signup                               | `markets_signups` (alert code, market, country)                                                                                                          | Recorded for signups through the market path                                                                                                                                                                                                                                                                     |
| Which markets are alerted, market link and currency | `alertPlan(d, shop, code)` in `index.js`                                                                                                                 | **Computed and tested, not applied.** `alerts.js` sends every alert with the shop's own link until it calls `alertPlan` (see below)                                                                                                                                                                              |

## Checkout rules: one write, confirmed

With "Publish market rules for checkout" on, the worker computes a small JSON
document (selling plan ID to closed countries) and stores it with
`metafieldsSet`. `guard.js` records the intent first, sends once, and confirms
by reading. A lost response is resolved by reading only. After five minutes
without confirmation the write is parked as `unconfirmed` and is sent again
only when the owner presses "Publish again" or the rules change. Every six
hours the stored value is compared again. Switching the option off publishes
an empty document, which lifts every block.

## Integration points for shared files (not edited by this feature)

1. `alerts.js`, before a restock alert is claimed: call
   `alertPlan(d, shop, code)`. Skip (do not consume) the alert when `send` is
   false, and use `url` in place of `items.url` for the product link. `currency`
   and `language` are available for the message design.
2. `server.js` `/proxy` agreement gate: treat
   `/f/markets/c/<country>/withdraw` like `/withdraw`, and
   `/f/markets/c/<country>/status` like `/status`. Today a shop that has not
   accepted the current agreement answers 403 on the market path where the
   built-in paths answer 202 and `{}`.
3. `privacy-export.mjs`: include `markets_signups` rows (market and country)
   for the alert codes of the requested customer.
4. Optional hardening, so that the built-in `/proxy/status`, `/proxy/cart`
   and `/proxy/subscribe` apply market rules too when a shop has markets
   configured: call `marketDecision(d, shop, country, id)` there once the
   widget sends the country in the body.

## Data and privacy

`markets_signups` holds the alert code, the market key and the two-letter
country. No address, no name. It is removed with the alert: on
`customers/redact` (after the built-in erasure), by `expire` when the alert
is gone or after 400 days, and by the cascade when the shop is removed. The
other tables hold merchant configuration only. Nothing about a buyer is
logged.

## Not verified against a live shop

- The `markets` import query (`conditions.regionsCondition`, `webPresences`,
  `currencySettings.baseCurrency`) follows the 2026-10 reference.
- The app-owned shop metafield (`$app:markets`) written by `metafieldsSet`
  and read by a function input query.
- Shopify's `country` storefront URL parameter, which `alertPlan` adds to a
  link when the market has no storefront address of its own.
