# Markets (`FEATURE_MARKETS`, off by default)

Per-market rules for preorders and restock alerts (parity rows 23, 47, 62, 75).

A market here is a named set of countries with its own switches: preorders
offered or not, extra days on the ship date, buyer wording in English, French
and Spanish, restock signup allowed or not, alert language, alerts sent or
not, currency and storefront address. One shop-wide setting names the country
of in-person signups (Shopify POS). Merchants type markets in by hand or
import them from Shopify Markets (read only, needs `read_markets`). A variant
can have an exception inside one market (opened, closed, or its own later
ship date). Countries in no market follow three shop-wide defaults.

## How the storefront reaches it

Every PreStockIt block that calls the app has one setting, **Apply market
rules** (Preorder, Collection badges, Featured badge, Quick cards, Quick
featured, Cart review, Waitlist, Restock text alerts). When it is on, the
block's proxy path becomes
`<proxy>/f/markets/c/{{ localization.country.iso_code }}`, so every request
the block already makes arrives at
`/proxy/f/markets/c/<country>/<route>`. The feature resolves the market from
the country, hands the request to the route it stands in front of, and
narrows its answer. It never widens it: validation, rate limits and every
other rule of that route still apply.

One path means one answer. For a buyer in one country:

| Block                         | Route behind the market path                         | What the market changes                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preorder (product page)       | `status`, `subscribe`, `withdraw`                    | Market ship date, market wording (`market.notes`), no offer where preorders are closed, no alert form where signups are closed                                                  |
| Collection and featured badge | `badges`                                             | Rebuilt per variant: no badge when every preorder variant is closed in the market, "partial" when some are, and the badge lasts until the market ship date                      |
| Quick cards, quick featured   | `f/quick-cards/state`, `cart`, `status`, `subscribe` | No quick button for a product the market cannot preorder (or sign up for); the dialog states the market ship date and the market wording, and writes that date on the cart line |
| Cart review                   | `cart`                                               | Compares each line with the market ship date; a line of a closed market is not current                                                                                          |
| Waitlist (any option, launch) | `f/alert-triggers/join`                              | Refused where signups are closed                                                                                                                                                |
| Restock text alerts           | `f/sms/config`, `f/sms/subscribe`                    | Refused where signups are closed, for the storefront country and for the country of the number                                                                                  |

Any other feature route is forwarded unchanged with the country attached
(`/c/<country>/f/<feature>/<route>`); the path never leads back into
`markets`, to an unknown feature or out of the feature routes.

**Prices are never computed.** The badges show no price. The quick dialog
shows the charge Shopify itself rendered for the product in the buyer's
market (it fetches the product section from the storefront's own
market-contextual URL and refuses to sell when there is not exactly one
price), and the Cart review block prints the amounts of Shopify's cart.
Nothing in the app converts or formats a market price.

**Turn the setting on in every block.** A block without it gets the offer's
own answer: its badge or date can then differ from the product page, and in
a shop that restricts signups its signup form is refused (below).

The scripts needed one change each: `cards.js`, `quick.js` and `review.js`
check the proxy path against a fixed pattern, which now also accepts
`/f/markets/c/<two letters>`. `quick.js` also prints the market wording
after the terms. Sizes and the two budgets that rose are in
`extensions/storefront-source/budget.mjs`.

### The Cart review block and a market ship date

Until this change the Cart review block could not use the market path, so a
market with extra ship days conflicted with it: the Preorder block wrote the
market date on the cart line and the review compared it with the offer's
own date. With "Apply market rules" on in **both** blocks they read the same
answer and the line is current (`storefront.test.mjs` runs the shipped
script against the real routes). With the setting on in only one of them the
review still reports the line as changed, which is the safe direction.

The **Market notice** block shows the market wording on the product page and
tells the buyer when preorders or alerts are not offered in their region. It
reads the answer the Preorder block already received (`state.market`) and
makes no request.

## Signups: one rule on every route

`gate.js` is the only place that decides whether a signup may be stored, and
every route that can create a signup or alert asks it before storing
anything (`features/_wiring/market-gate.test.mjs` has a test per route, and
fails when a new file stores a signup without asking):

| Route                                          | Country the server uses                                                                                      | Refusal                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| Built-in `/proxy/subscribe`                    | The market path only                                                                                         | 409                                    |
| Signup form, `/proxy/f/signup/subscribe`       | The market path only (`body.country` still only decides double opt-in)                                       | 409                                    |
| Waitlist block, `/proxy/f/alert-triggers/join` | The market path only                                                                                         | 409 `unavailable`                      |
| Text alerts, `/proxy/f/sms/subscribe`          | The country of the number (derived by the server) and, when present, the market path. Both must take signups | 422 `unsupported_country`              |
| Public API, `POST /v1/restock-signups`         | The optional `country` field, stated by the merchant's own server with the store's secret key                | 409 `market_closed` / `market_unknown` |
| Flow action "Add restock subscriber"           | The action's optional "Country code" field, filled in by the merchant's workflow                             | Run refused, `market_closed`           |
| Shopify POS, `/f/channels/pos/alert`           | "Country of in-person signups", saved in the Markets panel. Never a value the device sends                   | 409 `unavailable`                      |
| Waitlist import                                | The file's optional `country` column                                                                         | Row skipped, reason `market_closed`    |

The rule:

1. With the flag off nothing changes on any route.
2. A shop with no signup restriction (every market takes signups, and so do
   "countries in no market") accepts a signup whatever its country, known or
   not. Nothing changes for such a shop.
3. Otherwise a known country gets its market's answer.
4. Otherwise (no country, or a value that is not a country code) the signup
   is **refused**. A shop that restricts signups accepts no signup whose
   country it cannot establish. So once a market is closed: storefront
   blocks need "Apply market rules", API calls, Flow runs and import rows
   must carry the country, and POS needs its country saved.

The rule is asked again when a buyer comes back to a signup that waited:
the confirmation link of a held request (double opt-in) and the rejoin link
of a restock email, each with the country kept with that request or alert.
A market closed in the meantime leaves nothing stored, and the link reads
as no longer valid.

A buyer's request body is never read for this. On the storefront the country
is the one Liquid printed into the block's path. It is still the buyer's
storefront context: a buyer can change it with the store's country selector,
and a crafted request can name another country. Shopify gives an app proxy
no stronger signal. What the gate removes is the bypass that needed no
effort: posting to the built-in route, or to a block without the setting.

Allowed signups keep their market (`markets_signups`, or with the held
request under double opt-in) on every route that creates a restock alert,
so the per-market alert switch, link and currency apply to them. The
waitlist block and text alerts keep their own tables and record no market.

## What is enforced, and what is presentation

| Rule                                                | Where it is applied                                                                                                                                      | Strength                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preorder closed for a market or variant             | Checkout validation function `extensions/prestockit-market-guard`, reading the rules this feature publishes to the shop metafield `$app:markets`/`guard` | **Enforced at checkout**, for the buyer's country and every delivery country, whatever path put the line in the cart. Only once the owner deploys the function and the merchant activates the rule (see that directory's README). Until then: not enforced                                                                            |
| Preorder closed for a market or variant             | Market path: `status`, `cart`, `badges` and the quick card hints answer closed                                                                           | Presentation. The country is the storefront's, and Shopify's own `/cart/add` is still reachable                                                                                                                                                                                                                                       |
| Market ship date                                    | Market path replaces `eta` in `status` and `cart`, and the badge lifetime in `badges`                                                                    | Presentation and order record: the buyer sees it on the product page, in the quick dialog, in the cart review and as the "Expected shipment" line property. It can only be later than the offer's date. Shopify's purchase option label and fulfillment schedule keep the offer's date, because there is one selling plan per variant |
| Market wording                                      | `market.notes` in `status`, `cart` and `badges`                                                                                                          | Presentation: the Market notice block and the quick dialog show it. The badge itself has no room for it                                                                                                                                                                                                                               |
| Signup closed for a market                          | `gate.js`, on every route above                                                                                                                          | **Applied on the server on every route.** As strong as the country: see "Signups" above                                                                                                                                                                                                                                               |
| Alert language per market                           | Market path sets the signup's `locale` before the built-in route stores it                                                                               | Applied on the server for signups through the market path                                                                                                                                                                                                                                                                             |
| Market of each signup                               | `markets_signups` (alert code, market, country)                                                                                                          | Recorded for every allowed signup whose country is known, also when the request first waited for the buyer's confirmation                                                                                                                                                                                                             |
| Which markets are alerted, market link and currency | `alertPlan(d, shop, code)` in `index.js`                                                                                                                 | **Applied.** `alerts.js` calls `alertPlan` before it claims an alert (see below): a market with alerts off is held back, the others get the market link and currency                                                                                                                                                                  |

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

1. Done. `alerts.js` calls `alertPlan(d, shop, code)` before a restock
   alert is claimed, when `FEATURE_MARKETS` is on. An alert whose market has
   alerts off is not sent and not consumed (it moves behind the waiting
   recipients without spending an attempt), and every other alert uses the
   plan's `url`: the market's storefront address (or the buyer's country)
   and the market's currency. `alertRulesApplied` is `true`.
   `features/_wiring/market-alerts.test.mjs` covers it. `language` is not
   used yet: the message keeps the language stored with the signup.
2. Done. The `server.js` `/proxy` agreement gate treats
   `/f/markets/c/<country>/withdraw` like `/withdraw`, and
   `/f/markets/c/<country>/status` like `/status`, while this feature is on:
   a shop that has not accepted the current agreement answers 202 and `{}`
   there, as on the built-in paths (`markets.test.mjs`).
3. `privacy-export.mjs`: include `markets_signups` rows (market and country)
   for the alert codes of the requested customer.
4. Done. `server.js` (`/proxy/subscribe`), `features/signup`,
   `features/alert-triggers`, `features/sms`, `features/public-api`,
   `features/flow`, `features/channels` (POS) and `features/waitlist-import`
   call `signupGate` from `gate.js` before they store a signup.
   `alerts.js` `subscribeOnBehalf` takes the market to keep with a held
   request.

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
- Everything the theme blocks do with the market path. JSDOM runs the
  shipped `quick.js` and `review.js` against the real routes, and the server
  answers are tested, but no theme has rendered the new block setting, and
  `localization.country.iso_code` inside `{% echo %}` has only been checked
  for the Preorder block's markup.
- The Flow action's new optional "Country code" field. Whether Flow omits
  an optional field left empty or sends an empty string is not verified:
  the action accepts both. The extension has not been deployed.
