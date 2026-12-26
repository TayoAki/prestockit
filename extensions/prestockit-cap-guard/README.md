# PreStockIt preorder limit (checkout validation Function)

Shopify Function, target `cart.validations.generate.run`. It refuses a cart or
checkout whose preorder lines for a capped variant exceed what the offer has
left, or the per-order limit. The server side is `features/quantity-caps/`
(flag `FEATURE_QUANTITY_CAPS`); the reasoning is in
`features/quantity-caps/DESIGN.md`.

The logic is plain JavaScript in `src/cart_validations_generate_run.js` and is
unit-tested from `features/quantity-caps/guard.test.mjs`.

## What it reads and returns

Checked against the Function API reference for 2026-10
(`shopify.dev/docs/api/functions/2026-10/cart-and-checkout-validation`).

- Input (`src/cart_validations_generate_run.graphql`): the language, and for
  each cart line its `quantity`, `sellingPlanAllocation.sellingPlan.id` and,
  for a `ProductVariant`, the JSON metafield `$app:prestockit` / `cap`. A
  Function reads an app-owned metafield by writing the reserved namespace
  exactly like that in the input query.
- Output: `{ operations: [{ validationAdd: { errors } }] }`, each error
  `{ message, target: "$.cart" }`. An empty `errors` list lets the checkout
  continue.

## Failing open, on purpose

| Situation                                              | Result                          |
| ------------------------------------------------------ | ------------------------------- |
| No metafield, unreadable JSON, unknown version `v`     | No limit for that line          |
| One limit unreadable (`left` or `max`), the other fine | The readable one applies        |
| Line without the offer's selling plan                  | Never limited                   |
| The Function itself fails or times out                 | Shopify continues, unless the   |
|                                                        | validation has `blockOnFailure` |

The only writer of the metafield is this app's server. A value the Function
cannot read is therefore our own fault or a newer format, and refusing would
stop every checkout that holds the variant, for as long as the fault lasts.
The counter and the automatic pause on the server still limit the offer.
Leave "block checkout if the rule fails to run" (`blockOnFailure`) off for the
same reason, unless the owner decides otherwise.

## Checkout support and current limits

[Shopify's compatibility table](https://shopify.dev/docs/api/functions/latest/cart-and-checkout-validation#compatibility-with-shopify-surfaces)
lists preorders as unsupported. A successful local Function run only proves what
happens **if Shopify supplies the tested input**. Keep
`QUANTITY_CAPS_CHECKOUT_RULE` off. Do not advertise strict enforcement on
preorders. A server counter and automatic pause can still race a second
checkout. See [the development store checklist](../../docs/verification/quantity-caps.md).

The Function parses each variant rule once, totals only matching plan lines
and reports up to five violations. The first violation refuses the checkout.
Titles are formatted only for those violations, keeping the response small.
After a quantity adjustment the Function evaluates the updated cart again.

## Reproduce both guard checks offline

The verifier copies only the Functions' source, locales, package manifests
and extension configurations into a disposable app. It builds both modules,
checks each input query against the 2026-10 Cart and Checkout Validation
schema, and invokes the actual Wasm export with synthetic inputs. It checks
the result schema, exact localized output and the
[Shopify execution limits](https://shopify.dev/docs/api/functions/latest#dynamic-limits).
No store connection, login, activation or deployment is involved.

Run from the repository root under Node 24. Use Shopify CLI 5.2.9 with its
local Javy 9.1.0, Shopify plugin v4, wasm-opt and
[Function Runner 9.2.4](https://github.com/Shopify/function-runner/releases/tag/v9.2.4)
already in the CLI bin directory. The npm cache must contain
`@shopify/shopify_function` 2.0.1 and its dependencies. Missing tools or
packages fail the check. The schema defaults to the local Shopify skill's
Brotli snapshot. Use `--schema` to supply the equivalent 2026-10 SDL file.

```sh
node --test extensions/prestockit-{cap,market}-guard/guard-parity.test.mjs
node extensions/prestockit-cap-guard/verify-wasm.mjs \
  --cli /path/to/node_modules/@shopify/cli/bin/run.js \
  --schema /path/to/2026-10/cart-checkout-validation.graphql
```

The standard suite covers 25 scenarios including 200 ordinary cart lines,
200 split lines for the same capped item, 100 distinct capped variants and
a packed market rule with 4,651 plan IDs. Add `--stress` to include two
known size failures. The verifier exits nonzero for over-budget executions
even when the local runner returns success.

| Additional input | Observed instructions | Shopify limit at 200 lines |
| --- | ---: | ---: |
| 200 distinct valid capped variants | 19,773,719 | 11,000,000 |
| 200 unrelated plans against 9 KB of irregular market deltas | 53,159,586 | 11,000,000 |

These are measured examples, not safe cart size thresholds. Both stress
results matched the expected decisions locally. Shopify may interrupt them
before returning a decision. Larger carts and unbounded market documents
remain a release risk.

## How the server knows

With the `read_validations` scope the server lists the shop's validations
every ten minutes (`detectCheckout` in `features/quantity-caps/engine.js`) and
looks for an enabled one whose Function handle is `prestockit-cap-guard`. If
the checkout declaration is set but this store has no such validation, the panel
tells the merchant where to switch it on. Without the scope the query is
refused, the state is "unknown", and the declaration stands alone.
