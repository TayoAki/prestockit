# PreStockIt preorder limit (checkout validation Function)

Shopify Function, target `cart.validations.generate.run`. It refuses a cart or
checkout whose preorder lines for a capped variant exceed what the offer has
left, or the per-order limit. The server side is `features/quantity-caps/`
(flag `FEATURE_QUANTITY_CAPS`); the reasoning is in
`features/quantity-caps/DESIGN.md`.

The logic is plain JavaScript in `src/cart_validations_generate_run.js` and is
unit-tested from `features/quantity-caps/guard.test.mjs`.

## Not done here. Owner tasks

- **Build.** A JavaScript Function is compiled to Wasm by the Shopify CLI
  (Javy) and needs the `@shopify/shopify_function` package. No dependency was
  added to this repository. Add it, set `[extensions.build] command`, and let
  the CLI assign `uid` in `shopify.extension.toml`.
- **Deploy** with the rest of the app.
- **Activate per store.** A validation runs only once it is enabled, either by
  the merchant under Settings → Checkout → Checkout rules or by the app with
  the `validationCreate` mutation. Enable "block checkout if the rule fails to
  run" only as a deliberate choice: the default lets checkout continue when a
  run errors.

Until all three are done the cap is enforced by the counter and the automatic
pause alone, a single order can exceed what is left, and the per-order limit
is not enforced. The dashboard panel says so until the deployment sets
`QUANTITY_CAPS_CHECKOUT_RULE=1`. Set it only once the validation is active on
the stores that use limits: the server does not check each store.
