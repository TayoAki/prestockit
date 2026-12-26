# Verification: markets (`FEATURE_MARKETS`)

Code: `features/markets/`, the "Apply market rules" setting of the Preorder block, the
"Market notice" block and the checkout Function source in
`extensions/prestockit-market-guard/`. Design and limits: `features/markets/README.md`.

## 1. Verify the checkout warning and publication status

[Shopify lists preorder checkout as unsupported for Cart and Checkout Validation](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces).
Treat market visibility and signup eligibility separately from checkout.
An excluded buyer may still place a preorder. Keep the checkout rule disabled.

1. Run `node --test features/markets/markets.test.mjs`. The panel test renders
   English, French and Spanish across the publication states. The checkout warning
   must remain visible after Shopify confirms the country data.
2. Check that the dashboard payload has `preorderValidationSupported: false`.
   A confirmed publication refers only to the country rules saved in the shop
   metafield `$app:markets` / `guard`. The checkbox controls publication.
3. Run the [offline Wasm checks](../../extensions/prestockit-cap-guard/README.md#reproduce-both-guard-checks-offline).
   The local run evaluates synthetic carts under the 2026-10 schema. One
   stress case with irregular plan IDs exceeds Shopify’s instruction budget.
   These tests do not establish support or invocation on a real store.

For the remaining development-store checks, use at least two Shopify
markets, the app with `FEATURE_MARKETS=1`, a QA preorder variant and the
Preorder block setting “Apply market rules”. Keep merchant access closed.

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
- The report does not identify purchases from excluded markets. Review the QA order in Shopify when checking the buyer and delivery countries.
