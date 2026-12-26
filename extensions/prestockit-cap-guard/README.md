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

## Open question that decides whether this Function is worth deploying

Shopify's reference lists, under "Compatibility with Shopify surfaces" for
this Function API, **"Pre-order and Try Before You Buy: Not supported"**
(also Create Order API, admin order edits, POS and recurring subscription
orders). Read literally, the Function may not run at all for a checkout that
holds a preorder selling plan, which is the only kind of line it limits. This
has not been tried on a store. It is step 1 in
`docs/verification/quantity-caps.md`. If it does not run, do not set
`QUANTITY_CAPS_CHECKOUT_RULE`, and the limit is enforced by the counter and
the automatic pause alone, exactly as the panel then says.

## Not done here. Owner tasks

1. **Dependencies.** A JavaScript Function is compiled to Wasm by the Shopify
   CLI (Javy) and needs the `@shopify/shopify_function` package.
   `package.json` in this directory declares it (version range written from
   the npm registry on 2026-12-26, never installed or built here, no lockfile
   committed). Run `npm install` here, and compare the file with the one
   `shopify app generate extension --template cart_checkout_validation`
   writes if the build complains.
2. **Schema and types.** `shopify app function schema` writes
   `schema.graphql`; `shopify app function typegen` checks the input query
   against it. A field the schema does not know fails here, before deploy.
3. **Build and deploy** with the rest of the app (`shopify app deploy`). The
   CLI writes `uid` into `shopify.extension.toml`: commit it.
4. **Activate per store.** A validation runs only once it is enabled: by the
   merchant under Settings → Checkout → Checkout rules → Add rule →
   "PreStockIt preorder limit" → Activate → Save, or by the app with the
   `validationCreate` mutation (`functionHandle: "prestockit-cap-guard"`,
   `enable: true`), which needs the `write_validations` scope the app does
   not request today. A store can have at most 25 active validations.
5. **Declare it.** Set `QUANTITY_CAPS_CHECKOUT_RULE=1` in the deployment once
   step 1 of the verification document has shown the Function refusing a
   preorder checkout.

Until then the cap is enforced by the counter and the automatic pause alone,
a single order can exceed what is left, and the per-order limit is not
enforced. The dashboard panel says so.

## How the server knows

With the `read_validations` scope the server lists the shop's validations
every ten minutes (`detectCheckout` in `features/quantity-caps/engine.js`) and
looks for an enabled one whose Function handle is `prestockit-cap-guard`. If
the declaration above is set but this store has no such validation, the panel
tells the merchant where to switch it on. Without the scope the query is
refused, the state is "unknown", and the declaration stands alone.
