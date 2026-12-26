# Open items reported by team markets

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Purchase enforcement is not active. The checkout function is source only: never built with the Shopify CLI, never deployed, and its toml layout and missing uid are unverified. Until it ships, a buyer in an excluded market can still buy on preorder terms by posting to /cart/add or the built-in proxy route.
- Per-market alert rules are not applied when alerts are sent. alertPlan is implemented and tested, but alerts.js (a shared file) does not call it.
- Signup availability per market is presentation-grade: the built-in /proxy/subscribe ignores it, and the country is the browser's claim.
- The market ship date is shown to the buyer and recorded as the 'Expected shipment' line property, but Shopify's purchase option label at checkout and the fulfillment schedule keep the offer's date, because there is one selling plan per variant. A true per-market date needs per-market selling plans in shop.js.
- Collection and featured badges are not market-aware in the theme.
- Unverified API details, written from the 2026-10 reference and memory: the markets import query fields (conditions.regionsCondition.regions, MarketRegionCountry.code, currencySettings.baseCurrency, webPresences.rootUrls); the $app:markets shop metafield being writable without extra scope and readable by a function input query; Shopify's `country` storefront URL parameter that alertPlan adds to links.
- Only region markets defined by countries are supported. B2B and retail-location markets are skipped on import.
- Nothing was exercised in a real store or theme editor. The Liquid changes and the Market notice block are covered by JSDOM and string tests only, including the `{% echo %}` tag used for the proxy suffix.
- The proxy forwarding re-enters the Express app (req.app.handle) to reuse built-in routes without editing server.js. It is tested, but the integrator should be aware of the technique.
- No order-level audit of preorders from excluded markets was built as a backstop for stores that have not activated the checkout rule.
