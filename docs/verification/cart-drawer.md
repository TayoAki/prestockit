# Cart drawer terms: verification

The cart payment breakdown inside cart drawers, cart notifications and ajax
carts (parity matrix row 14). It is the "Cart drawer terms" **app embed** of
the theme extension. It has no server part, no flag and no app request: it is
off until a merchant switches it on under Theme settings, App embeds, and with
it off no script loads and nothing changes.

| Part   | File                                                                        |
| ------ | --------------------------------------------------------------------------- |
| Embed  | `extensions/preorder/blocks/cart-drawer-terms.liquid`                       |
| Script | `extensions/storefront-source/terms.js`, built to `assets/terms.js`         |
| Style  | `extensions/preorder/assets/terms.css`                                      |
| Tests  | `storefront-drawer-terms.test.mjs` (JSDOM), `storefront-budget.test.mjs`    |
| Budget | `terms` in `extensions/storefront-source/budget.mjs`: 5,997 raw, 2,921 gzip |

## What it does

Under each cart line sold through a PreStockIt preorder plan, in the line the
theme drew, it adds one `<prestockit-line-terms>` element with up to four
sentences: charged today, remaining balance and when it is charged, expected
shipment, preorder saving. Above the checkout control of the same drawer it
adds one summary with the totals for the preorder lines and the sentence
about the payment method. It writes nothing: no cart change, no storage, no
app route. Lines of other apps' selling plans (subscriptions) are ignored.

Where each value comes from:

| Value                    | Source                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Charged today, balance   | `selling_plan_allocation.checkout_charge_amount` and `remaining_balance_charge_amount`: from `/cart.js` if present, otherwise from the embed's Liquid |
| Balance date and trigger | The plan description the app wrote ("... balance due YYYY-MM-DD", "balance at shipping")                                                              |
| Ship date                | The `Expected shipment` line property, otherwise the plan name                                                                                        |
| Preorder saving          | `/cart.js`: `(compare_at_price - price) × quantity` of the line's selling plan allocation, only when the compare-at price is higher                   |
| Currency                 | `/cart.js` `currency`, formatted by the browser for the page language                                                                                 |

Shopify's reference for `/cart.js` lists `price`, `compare_at_price` and
`per_delivery_price` in `selling_plan_allocation` but not the two deposit
amounts; the Liquid object has them. So the embed's Liquid prints them per
line key, and the script reads a fresh cart page (one GET of `/cart`) when a
deposit line appears that the page was not rendered with. The amounts are
shown only when all of these hold; otherwise the line says only when the
balance is charged, and the summary shows no totals:

- both amounts are whole numbers, the balance is above zero, and they add up
  to the allocation price in `/cart.js`;
- the Liquid amounts were printed for the same price `/cart.js` now states;
- the line has no discount (`final_line_price` equals price × quantity),
  because the deposit Shopify charges on a discounted line is not stated
  anywhere the storefront can read.

How a cart line is matched to the theme's markup, in order: the line key
found in the line's own markup; else the product title in its text and its
position, when the theme drew as many lines as the cart has; else the single
line with that product title, or, of several, the one just added (a cart
notification). A line that cannot be matched gets nothing.

When it runs again: the events `cart:updated`, `cart:update`, `cart:refresh`,
`cart:change`, `cart:changed`, `cart:build`, `cart-updated`,
`ajaxCart:updated`, `product:added` and `prestockit:cart`; Dawn's `cart-update`
publication; any request to `/cart/add`, `/cart/change`, `/cart/update` or
`/cart/clear` seen in the browser's resource timeline; and line markup it has
not seen before (drawer replaced or re-rendered). All debounced by 80 ms.

## What the tests prove (JSDOM, not a theme)

1. Dawn-family `<cart-drawer>` (rows by index, no key): notes in the details
   cell, summary above `.cart__ctas`, one cart read, no loop; survives the
   drawer's inner markup being replaced; removal of a line; removing the
   embed removes every note and listener.
2. Dawn `<cart-notification>` (one product, no key, no index): the line just
   added is the one annotated, with amounts read from a fresh cart page.
3. A drawer that prints line keys and is replaced on every change, with no
   event at all.
4. An unknown theme: nothing without selectors; correct with the four
   merchant settings; a mistyped selector draws nothing.
5. Ten cases in which an amount is or is not stated.
6. French and Spanish wording, euros, and a cart write seen on the network.

## Not verified: do these on the real store

Use a draft copy of the theme. Have one product with a deposit plan with a
balance date, one with "balance at fulfillment", one pay-in-full preorder
with a preorder discount, and one ordinary product.

1. **Deploy and enable.** Deploy the theme extension. In the theme editor,
   App embeds, switch on "Cart drawer terms". Expect `terms.js` and
   `terms.css` in the network tab on every page, once, and neither with the
   embed off.
2. **Does `/cart.js` state the deposit amounts?** With a deposit line in the
   cart open `/cart.js`. Note whether `selling_plan_allocation` has
   `checkout_charge_amount` and `remaining_balance_charge_amount`, and
   whether `price` is per unit. If the two amounts are absent (expected), a
   GET of `/cart` must follow the first cart read after adding the line
   without a page load, and only once.
3. **Amounts equal checkout.** For each deposit product, quantity 1 and 3:
   the "Due today" and "Remaining balance" in the drawer equal Shopify's
   checkout for that line. If Shopify's per-unit amounts do not multiply
   exactly (rounding of a percentage on an odd price), report it: the script
   multiplies the per-unit amount by the quantity, as `cart-terms.liquid`
   does.
4. **Dawn cart drawer** (Theme settings, Cart type: drawer): add from the
   product page, change the quantity in the drawer, remove a line, reopen
   the drawer. The notes follow every change within about a second and are
   never duplicated. The row layout is not broken at 320 px and 1366 px.
5. **Dawn cart notification** (Cart type: notification): add a deposit
   product while another variant of the same product is in the cart. The
   notification shows the terms of the line just added.
6. **Dawn cart page** (Cart type: page): the notes appear on `/cart` and
   follow quantity changes. With the "Cart payment terms" block also on the
   template the information appears twice: keep one.
7. **Two more themes**, one of which replaces its drawer markup (Vaquxy on
   the staging store, and one free theme from the theme store such as Sense,
   Craft or Refresh). If nothing appears, set "Cart line selector" (and, if
   the summary is missing, "Cart container selector") in the embed's
   settings and record the values that worked.
8. **Discount code** on a deposit line: the amounts disappear and the line
   says only when the balance is charged.
9. **Markets**: a second currency and a French or Spanish storefront. The
   wording is translated; amounts are in the cart's currency. The script
   formats money with the browser (`Intl.NumberFormat`), not with the
   theme's money format: confirm the merchant accepts the difference (for
   example "$50.00" beside the theme's "$50.00 USD").
10. **Another app's subscription** line, if the store has one: no note.
11. **Theme editor**: with the embed on, the editor preview of the drawer
    shows the notes and saving the theme does not store them in any file.
12. **Developer mode** (`developer.liquid`) does not cover this embed. Its
    element is `prestockit-line-terms` (summary: `[data-summary]`), styled by
    `terms.css`; a theme can restyle it with ordinary CSS.

## Limits

- English, French and Spanish, like the "Cart payment terms" block. Other
  storefront languages get English.
- A theme that draws only some of the cart's lines without printing line
  keys (a paginated or truncated drawer) gets notes only where the product
  title identifies one line.
- A theme that changes a quantity in place, sends none of the listed events
  and makes its cart request through a channel the resource timeline does
  not report would keep the old amounts until the next redraw. The merchant
  can name the theme's event in "Cart change events", or the theme can
  dispatch `prestockit:cart` on `document`.
- The market ship date (`FEATURE_MARKETS`) is shown as far as it is in the
  `Expected shipment` line property, which the market code writes.
