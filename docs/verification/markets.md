# Verification: markets (`FEATURE_MARKETS`)

Code: `features/markets/`, the "Apply market rules" setting of the Preorder block, the
"Market notice" block and the checkout Function source in
`extensions/prestockit-market-guard/`. Design and limits: `features/markets/README.md`.

Nothing here has run on a store, in a theme or through the Shopify CLI. The Liquid changes
are covered by JSDOM and string tests only. Most important first.

Setup: a development store with Shopify Markets and at least two markets (for example
Canada and Germany), the app with `FEATURE_MARKETS=1`, a live preorder on one variant, the
theme extension deployed, and the Preorder block setting "Apply market rules" on.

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
4. Close signups for Germany. The alert form is hidden. Note that a request posted to the
   built-in `/proxy/subscribe` still signs up: the rule is presentation only.
5. Add the Cart review block on a store where a market has extra ship days. Expect the
   review to report the line as changed. The two are incompatible, and the panel and the
   block setting say so.
6. Check the `{% echo %}` tag used for the proxy suffix renders in the theme.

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

- Collection and featured badges are the same in every market.
- A country in no market follows the three shop-wide defaults.
- The published checkout rules stop at about 9,500 bytes (roughly 1,300 to 4,500
  restricted plans). Beyond that nothing new is published and the panel says so.
- No report lists preorders that came from an excluded market on a store that has not
  activated the checkout rule.
