# Verification: markets (`FEATURE_MARKETS`)

Code: `features/markets/`, the "Apply market rules" setting of every PreStockIt block that
calls the app (Preorder, Collection badges, Featured badge, Quick cards, Quick featured,
Cart review, Waitlist, Restock text alerts), the "Market notice" block, the signup gate
`features/markets/gate.js` that every signup route calls, and the checkout Function source
in `extensions/prestockit-market-guard/`. Design and limits: `features/markets/README.md`.

Nothing here has run on a store, in a theme or through the Shopify CLI. The Liquid changes
are covered by JSDOM and string tests only. Most important first.

Setup: a development store with Shopify Markets and at least two markets (for example
Canada and Germany), the app with `FEATURE_MARKETS=1`, a live preorder on one variant, a
second product with a sold-out variant, the theme extension deployed (it carries rebuilt
`cards.js`, `quick.js` and `review.js`), and "Apply market rules" on in **every**
PreStockIt block on the theme. Use the store's country selector to switch between Canada
and Germany.

## 1. Does the market checkout rule run on a preorder checkout?

This is the same question as step 1 of `quantity-caps.md`: Shopify's reference for the
Cart and Checkout Validation Function API lists "Pre-order and Try Before You Buy: Not
supported". Do that step first. If a validation Function does not run on a preorder
checkout, **nothing enforces a closed market at purchase** and the market rules are
presentation only.

1. Owner: copy `shopify.extension.toml.example` to `shopify.extension.toml` in
   `extensions/prestockit-market-guard/`, run `npm install` there, then
   `shopify app deploy`. Record anything the CLI rejects. The Function has never been
   built.
2. In the store: Settings, Checkout, Checkout rules, add "PreStockIt market rule",
   activate.
3. In the Markets panel close preorders for Germany and switch on "Publish market rules
   for checkout". Expect the panel to show the rules as published. In GraphiQL read the
   shop metafield `$app:markets` / `guard` and confirm it holds the closed country.
4. With the storefront country set to Germany, put the preorder in the cart by posting to
   `/cart/add` directly (the block will not offer it). At checkout expect the rule's
   error. Then choose a Canadian buyer country with a German delivery address: expect the
   same error.
5. Switch the option off. Expect an empty document published and the checkout to pass.

Not proven: that a shop metafield in the app namespace needs no extra scope to write and
that a Function input query can read it; the Function's TOML layout.

## 2. The storefront follows the buyer's country

1. Country Canada: the Preorder block offers the preorder with the offer's ship date.
2. Give Germany 14 extra ship days. Country Germany: the block shows the later date, and
   the "Expected shipment" line property in the cart carries it. Shopify's purchase
   option label at checkout keeps the offer's own date: that is expected, because there
   is one selling plan per variant.
3. Close preorders for Germany. The block does not offer the preorder and the "Market
   notice" block says so.
4. Close signups for Germany. The alert form is hidden.
5. Check the `{% echo %}` tag used for the proxy suffix renders in each block: in the page
   source every PreStockIt element's `data-proxy` ends in `/f/markets/c/DE` (or `CA`).
   This markup has only been string-tested.

## 2a. Collection pages, featured product and quick cards (row 47)

With Germany at 14 extra ship days and Canada closed for preorders:

1. Country Germany, collection page: the preorder product has its badge. Open the quick
   card dialog: the terms state the later (market) date, followed by the market wording if
   the market has any, and the price is the German market price exactly as the product
   page shows it. Add to cart: the "Expected shipment" line property is the market date.
2. Country Canada, same collection page: no badge and no quick preorder button for that
   product. The sold-out product still offers "Notify me" unless signups are closed for
   Canada too.
3. Close one variant of a two-variant preorder product for Germany only (a per-variant
   exception in the Markets panel). Country Germany: the badge shows the "partial" wording
   and the quick dialog lists only the open variant.
4. Featured badge block on the home page: the same as steps 1 and 2.
5. Switch a market's currency or price list in Shopify Markets and confirm the price in
   the quick dialog follows Shopify's price. The app computes no price; this step only
   confirms the theme's product section prints a market price.
6. Turn "Apply market rules" off in the Collection badges block only: the badge then
   follows the offer, not the market (Canada shows a badge). This is the expected result
   of a block without the setting, and the reason to turn it on everywhere.

## 2b. Cart review with a market ship date (the former incompatibility)

1. Germany at 14 extra ship days, "Apply market rules" on in both the Preorder block and
   the Cart review block. Country Germany: preorder from the product page, open the cart
   review. Expect the line listed as current with the market date, and checkout offered.
2. Turn the setting off in the Cart review block only and repeat. Expect the line
   reported as changed and no checkout from the review (native checkout stays). This is
   the old behaviour and the safe direction.
3. With the setting on in both, add the preorder as a German buyer, then switch the
   country selector to Canada (a market with a different date or closed) and open the
   review. Expect the line reported as changed.
4. Cart drawer themes: the review button and the quick dialog were tested in JSDOM only.

## 2c. Signups are refused on every route (row 62)

Close signups for Germany and keep Canada open. For each route expect the refusal for
Germany and a normal signup for Canada. Nothing may be stored for a refused request
(check the subscriber list).

1. Product page alert form, country Germany: the form is hidden. Post the form's request
   by hand to `<proxy>/subscribe` (no market path) with any body, including
   `"country":"CA"`: expect 409. Post to `<proxy>/f/markets/c/DE/subscribe`: expect 409.
   Post to `<proxy>/f/markets/c/CA/subscribe`: expect 202. This last request shows the
   remaining limit: the country is the storefront's claim.
2. With `FEATURE_SIGNUP` on: the same three requests against `.../f/signup/subscribe`.
3. With `FEATURE_ALERT_TRIGGERS` on: the Waitlist block (any option, and coming soon) in
   Germany shows its error text; in Canada it accepts.
4. With `FEATURE_SMS` on: a number of a country whose market is closed is refused with the
   block's "country" message even from a Canadian storefront, and an open number is refused
   from the German storefront.
5. With `FEATURE_PUBLIC_API` on: `POST /v1/restock-signups` without `country` answers
   `409 market_unknown`, with `"country":"DE"` `409 market_closed`, with `"country":"CA"` 202.
6. With `FEATURE_FLOW` on: deploy the changed "Add restock subscriber" action (it has a
   new optional "Country code" field; `shopify app deploy`, record anything the CLI
   rejects). A workflow that leaves the field empty is refused with the market message in
   Flow's run history; with `DE` refused; with `CA` done. Note what Flow sends for an
   empty optional field (omitted or an empty string): both are accepted.
7. With `FEATURE_CHANNELS` on, Shopify POS: with no "Country of in-person signups" saved
   in the Markets panel the in-person alert is refused; saved as `DE` refused; saved as
   `CA` accepted.
8. With `FEATURE_WAITLIST_IMPORT` on: import a CSV with a `country` column holding `DE`,
   `CA` and an empty value. Expect the German and the empty row rejected with "Your
   Markets settings take no restock signups for this country, or the row has no country"
   and the Canadian row imported.
9. Open every market for signups again. Every route accepts a signup without a country,
   as before the feature.

## 3. Alerts per market

1. Sign up for a restock alert from Germany and from Canada through the market path.
2. Switch alerts off for Germany and restock. Expect the Canadian alert only. The German
   one is held, not consumed: switch alerts back on and it goes out on a later pass.
3. Check the link in the alert opens the market's storefront address with the market's
   currency (Shopify's `country` URL parameter is unverified).
4. With `FEATURE_SIGNUP` on and confirmation set to "Everyone": sign up from Canada
   through the market path, confirm from the email, then repeat step 2 for Canada. The
   confirmed alert follows Canada's alert rule and carries Canada's link and currency
   (the market is kept with the waiting request and recorded when the buyer confirms).
5. With `FEATURE_SIGNUP` on and "Apply market rules" on in the Preorder block: the first
   name and marketing consent fields appear on the alert form, the form says "check
   your inbox" when confirmation applies, and the network panel shows
   `<proxy>/f/markets/c/<country>/f/signup/config` and `.../f/signup/subscribe`
   answering 200 and 202. In a market whose signups are closed the form is hidden.

Known limit: the alert keeps the language stored with the signup. The market's alert
language applies only to signups made through the market path.

## 4. Import from Shopify Markets

1. With `read_markets` granted, press Import. Expect each region market with its
   countries. Without the scope expect the panel to say the scope is missing.

Not proven: the query fields (`conditions.regionsCondition.regions`,
`MarketRegionCountry.code`, `currencySettings.baseCurrency`, `webPresences.rootUrls`).
B2B and retail-location markets are skipped by design.

## 5. A shop that has not accepted the agreement

1. On a shop with the new agreement not yet accepted, call the market `status` and
   `withdraw` paths. Expect 202 and `{}`, as on the built-in paths.

## Known limits

- The storefront country is the buyer's storefront context. A buyer can change it with
  the country selector and a crafted request can name another country: the signup rule is
  as strong as that. Purchases are enforced only by the checkout rule (step 1).
- A block with "Apply market rules" off gets the offer's own answer, and in a shop that
  restricts signups its signup form is refused. The setting is per block: Liquid cannot
  read whether the app has Markets on.
- The badge has no room for market wording. It is shown by the Market notice block and in
  the quick dialog.
- The waitlist block and text alerts record no market with the signup, so the per-market
  alert switch (row 75) does not apply to them.
- The `review.js` budget rose by 30 gzip bytes for the market path (3,850 to 3,880).
  `quick.js` was later rebuilt around a shared Liquid dialog template and is 3,988 gzip
  bytes with the market path, under a 3,990 budget (`extensions/storefront-source/budget.mjs`).
- A country in no market follows the three shop-wide defaults.
- The published checkout rules stop at about 9,500 bytes (roughly 1,300 to 4,500
  restricted plans). Beyond that nothing new is published and the panel says so.
- No report lists preorders that came from an excluded market on a store that has not
  activated the checkout rule.
