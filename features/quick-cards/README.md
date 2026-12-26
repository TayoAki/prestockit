# quick-cards

Flag: `FEATURE_QUICK_CARDS` (off by default). Parity rows 46, 87, 88.

Preorder purchase and restock signup from collection cards, the home page
featured product and the theme's quick add or quick view, with a variant
choice, without editing theme code.

## Parts

| Part                         | Where                                                         |
| ---------------------------- | ------------------------------------------------------------- |
| Hint routes (this directory) | `POST /apps/stock-options/f/quick-cards/state` and `/options` |
| Card block                   | `extensions/preorder/blocks/quick-cards.liquid`               |
| Single product block         | `extensions/preorder/blocks/quick-featured.liquid`            |
| Script source                | `extensions/storefront-source/quick.js`                       |
| Styles                       | `extensions/preorder/assets/quick.css`                        |
| Buyer and editor text        | `extensions/preorder/locales/*.json`, `*.schema.json`         |

`extensions/preorder/assets/quick.js` is a build output and is not committed
by this team. Run `node extensions/storefront-source/build.mjs` once after
merging. The tests here evaluate the source file.

## How it behaves

- Both blocks are off until the merchant enables them in the theme editor.
- The card block finds product cards with a CSS selector (a block setting
  with a default that covers common themes) and keeps a card only when it
  links to exactly one product. It appends one app-owned button to the card.
  It never changes a theme control.
- A button shows only after `/state` says the product has a live preorder or
  a sold-out variant with alerts. With the flag off the route answers 404
  and the theme is unchanged.
- The button opens an app-owned modal dialog: variant choice, then either
  the preorder terms with a required acknowledgement, or the alert form.
- The hint never authorizes anything. The dialog asks the built-in
  `/proxy/cart` for each variant's mode, `/proxy/status` again right before
  the cart write, and uses `/proxy/subscribe` for signups, so eligibility,
  rate limits, sealing and retention are the existing ones.
- The price shown is the one Shopify formatted in Liquid: from the featured
  block itself, or from the Preorder block on the product page (fetched and
  parsed in an inert template). No verified price, no sale from the card.
- "Open this dialog from the theme's quick add and quick view" is a separate
  opt-in. It applies only to products with a live preorder, which the theme's
  own quick add cannot add to the cart without a selling plan.

Nothing is stored by this feature, so it has no `erase` or `expire` hook.
