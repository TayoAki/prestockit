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

The Preorder block gained one setting, **Apply market rules** (the two badge
blocks did not: collection and featured badges are the same in every market,
although the `/badges` route is market-aware on the server). When it is on,
the block's proxy path becomes
`<proxy>/f/markets/c/{{ localization.country.iso_code }}`, so every request
the widget already makes (`/status`, `/subscribe`, `/withdraw`) arrives at
`POST /proxy/f/markets/c/<country>/<route>`. The feature resolves the market
from the country, then hands the request to the built-in route and narrows
its answer. It never widens it: validation, rate limits and every other rule
of the built-in route still apply. The widget scripts are unchanged.

### The Cart review block does not apply market rules

The shipped `review.js` accepts a proxy path only when it matches
`/^\/(apps|a|tools|community)\/[\w-]+$/`. The market path fails that check,
and the dialog would show its error text and never offer checkout, so the
Cart review block has no "Apply market rules" setting and always calls the
built-in `/proxy/cart`. Consequences:

- **A market with extra ship days, or a variant with its own market ship
  date, is incompatible with the Cart review block.** The Preorder block
  writes the market date into the "Expected shipment" line property, the
  cart review compares it with the offer's own date from `/proxy/cart`, and
  the line is reported as changed. Use one or the other. The panel and the
  block setting say so.
- Markets that only open or close preorders or signups work with the Cart
  review block: the ship date is the offer's own.
- The server's `/proxy/f/markets/c/<country>/cart` route exists and is
  tested, but no shipped block calls it. To use it, `review.js` has to
  accept an optional `/f/markets/c/<2 letters>` suffix (a change to the
  script source and a rebuild of the asset), after which the setting can
  return to `cart-review.liquid`. `markets.test.mjs` reads the check from
  the shipped asset and fails if a block sends the market path to a script
  that refuses it.

The new **Market notice** block shows the market wording and tells the buyer
when preorders or alerts are not offered in their region. It reads the answer
the Preorder block already received (`state.market`) and makes no request.

## What is enforced, and what is presentation

| Rule                                                | Where it is applied                                                                                                                                      | Strength                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preorder closed for a market or variant             | Checkout validation function `extensions/prestockit-market-guard`, reading the rules this feature publishes to the shop metafield `$app:markets`/`guard` | **Enforced at checkout**, for the buyer's country and every delivery country, whatever path put the line in the cart. Only once the owner deploys the function and the merchant activates the rule (see that directory's README). Until then: not enforced                                                                                      |
| Preorder closed for a market or variant             | Market proxy path: `/status` answers `blocked` (`/cart` and `/badges` too, for a caller that uses them)                                                  | Presentation. The country is whatever the browser says, and the built-in `/proxy/status` and Shopify's own `/cart/add` are still reachable                                                                                                                                                                                                      |
| Market ship date                                    | Market proxy path replaces `eta` in `/status`                                                                                                            | Presentation and order record: the buyer sees it on the product page and as the "Expected shipment" line property. Not compatible with the Cart review block (above). It can only be later than the offer's date. Shopify's purchase option label and fulfillment schedule keep the offer's date, because there is one selling plan per variant |
| Market wording                                      | `state.market.notes`, shown by the Market notice block                                                                                                   | Presentation                                                                                                                                                                                                                                                                                                                                    |
| Signup closed for a market                          | Market proxy path: `/status` hides the form, `/subscribe` answers 409                                                                                    | Presentation. A buyer who posts to the built-in `/proxy/subscribe`, or claims another country, can still sign up                                                                                                                                                                                                                                |
| Alert language per market                           | Market proxy path sets the signup's `locale` before the built-in route stores it                                                                         | Applied on the server for signups through the market path                                                                                                                                                                                                                                                                                       |
| Market of each signup                               | `markets_signups` (alert code, market, country)                                                                                                          | Recorded for signups through the market path                                                                                                                                                                                                                                                                                                    |
| Which markets are alerted, market link and currency | `alertPlan(d, shop, code)` in `index.js`                                                                                                                 | **Computed and tested, not applied.** `alerts.js` sends every alert with the shop's own link until it calls `alertPlan` (see below). The panel marks these controls "Not applied yet" while `alertRulesApplied` in `index.js` is false                                                                                                          |

## Checkout rules: one write, confirmed

With "Publish market rules for checkout" on, the worker computes a small JSON
document (closed countries per group of selling plan IDs) and stores it with
`metafieldsSet`. `guard.js` records the intent first, sends once, and confirms
by reading. A lost response is resolved by reading only. After five minutes
without confirmation the write is parked as `unconfirmed` and is sent again
only when the owner presses "Publish again" or the rules change. Every six
hours the stored value is compared again. Switching the option off publishes
an empty document, which lifts every block.

### Size limit

Shopify Functions do not return a metafield whose value is above 10,000
bytes. The function would then read nothing and block nothing, so the
document is measured before it is published and never exceeds 9,500 bytes
(`guardBytes` in `rules.js`). Plans are grouped by their set of closed
countries and their IDs are stored as base 36 differences, which fits
roughly 1,300 to 4,500 restricted plans depending on how far apart the IDs
are (the first format stopped at about 500). Beyond that the state is
`oversize`: nothing is sent, the last published rules stay active, and the
panel says "Too many preorder offers for one checkout rule". Splitting the
rules across several metafields would lift the limit and is not built.

## Import from Shopify Markets

Shopify refuses a single query whose requested cost is above 1,000 points,
sized from the `first` arguments before it runs. The import lists markets 25
at a time without regions (about 200 points) and reads each market's regions
on its own, 250 at a time (about 500 points), following `pageInfo` for both.
Everything is read before anything is stored. An access-denied answer is
reported as `scope` (the app lacks `read_markets`), anything else as
`unavailable`.

## Integration points for shared files (not edited by this feature)

1. `alerts.js`, before a restock alert is claimed, when `FEATURE_MARKETS` is
   on: call `alertPlan(d, shop, code)`. Skip (do not consume) the alert when
   `send` is false, and use `url` in place of `items.url` for the product
   link. The link already carries the market's storefront address (or the
   buyer's country) and the market's currency. `language` is available for
   the message design. In the same change set `alertRulesApplied` to `true`
   in `index.js`: the panel then stops marking the controls as not applied.
   A test fails if only one of the two is done. Until then row 75 is
   partial: signups are refused and recorded per market, emails are not
   market-aware.
2. `server.js` `/proxy` agreement gate: treat
   `/f/markets/c/<country>/withdraw` like `/withdraw`, and
   `/f/markets/c/<country>/status` like `/status`. Today a shop that has not
   accepted the current agreement answers 403 on the market path where the
   built-in paths answer 202 and `{}`. `markets.test.mjs` holds this case as a
   `todo` test that passes once the gate is changed.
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

- The `markets` and `market(id:)` import queries (`conditions.regionsCondition`, `webPresences`,
  `currencySettings.baseCurrency`) follows the 2026-10 reference.
- The app-owned shop metafield (`$app:markets`) written by `metafieldsSet`
  and read by a function input query.
- Shopify's `country` storefront URL parameter, which `alertPlan` adds to a
  link when the market has no storefront address of its own, and the
  `currency` parameter it adds when the market has a currency.
- The 10,000 byte limit on metafields read by a function is taken from the
  Shopify Functions documentation.
