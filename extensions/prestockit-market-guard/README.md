# PreStockIt market rule (checkout validation function)

This is the part of Markets support that is **enforced**. The storefront
blocks only decide what a buyer is shown. This function runs in Shopify's
cart and checkout (`cart.validations.generate.run`) and refuses a checkout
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

## Status: source only, not deployed

The directory is not picked up by the Shopify CLI because the
configuration file is named `shopify.extension.toml.example`. To ship it,
the owner has to:

1. Run `npm install` in this directory (`package.json` declares
   `@shopify/shopify_function`; never installed or built here) and generate a
   function with `shopify app generate extension --template
cart_checkout_validation --flavor vanilla-js` in a scratch app, then
   compare its `shopify.extension.toml`, `package.json` and `src/index.js`
   with the files here. The layout here follows the 2026-10 reference but
   was never run through the CLI.
2. Rename `shopify.extension.toml.example` to `shopify.extension.toml`
   (the CLI assigns the `uid` on first deploy) and deploy.
3. On a development store, switch on "Publish market rules for checkout"
   in the app, wait for "Published and confirmed", then activate the rule
   in Settings, Checkout, Checkout rules.
4. Verify with a cart that contains a preorder line: an open country
   passes, a closed country is refused at checkout with the message from
   `src/cart_validations_generate_run.js`, and changing the delivery
   country to a closed one is refused as well.

Not verified against a live shop: that a function input query may read an
app-owned shop metafield with `namespace: "$app:markets"`, and that
`metafieldsSet` on the shop with that namespace needs no extra scope.

The logic is covered by `features/markets/markets.test.mjs`, which runs
this file and the server's `guardBlocks` against the same cases.
