# PreStockIt market rule (checkout validation function)

The storefront blocks decide what a buyer sees. When Shopify invokes this
Function (`cart.validations.generate.run`), it refuses a checkout
that holds a PreStockIt preorder selling plan when the buyer's country, or
any delivery country, is closed for that plan. It does not matter how the
line reached the cart: the app block, a direct `/cart/add` request, a
permalink or another app.

## How it gets its rules

`features/markets` publishes one JSON document to the shop metafield
`$app:markets` / `guard` (see `features/markets/guard.js`). The function
reads it through `src/cart_validations_generate_run.graphql`. It never
calls the app server.

Functions do not return a metafield above 10,000 bytes, and a function
that reads no document blocks nothing. The server therefore measures the
document and never publishes more than 9,500 bytes. When the rules do not
fit, it publishes nothing new and the app panel says so.

The function only looks at selling plan IDs listed in that document, so
subscription plans from other apps are never blocked. A missing or
malformed document blocks nothing.

## Verification and activation boundary

[Shopify's compatibility table](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces)
lists preorders as unsupported. Leave the checkout guarantee disabled.
The manifest remains a template. The [offline verifier](../prestockit-cap-guard/README.md#reproduce-both-guard-checks-offline)
activates its filename only inside a disposable local build and exercises the
compiled Wasm export on synthetic inputs. No settings on a shop change.

The validation first checks each country group against the origin and
delivery countries. For applicable groups it scans the sorted cart IDs and
compressed IDs together. Equally spaced IDs use an arithmetic membership
check. Gaps, duplicate lines, unrelated plans, allow lists, multiple delivery
addresses and cross-country-code boundaries have regression coverage.

A 4,651-plan constant-step document with 200 unrelated cart lines took
8,069,914 instructions on Shopify CLI 5.2.9. The optional stress case
using 9 KB of irregular deltas exceeded the 11 million instruction budget.
A small enough metafield can still be too expensive to evaluate.

A separate development-store check would need to verify shop metafield read
and write permissions, Function invocation for an actual preorder, and the
effect of changing the shipping country. The local run cannot establish
Shopify support for this checkout surface.
