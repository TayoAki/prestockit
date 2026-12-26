# Advanced theme mode

For theme developers who want to restyle the PreStockIt blocks or drive them from theme code. It extends the existing **Advanced button rules** of the Preorder block. Those keep working exactly as before and need none of this.

Nothing here edits a theme file. Everything is switched on and off in the theme editor, and switching it off restores the standard blocks.

## Switch it on

1. In the theme editor open **Theme settings → App embeds** and enable **PreStockIt developer mode**.
2. Choose **Styling**:
   - **Standard look with custom properties** keeps the blocks as they are. A custom property changes a block only where your theme sets it.
   - **Unstyled** also removes the blocks' own borders, radii, colours and spacing so your CSS decides everything. See [Unstyled](#unstyled).
3. Leave **Send custom events** on unless you only need the attributes and properties.

The embed loads one small inline script and one stylesheet. Without the embed none of the attributes, events or properties below exist.

## What never changes

These are not cosmetic and stay in every mode, so a restyle cannot break a purchase rule:

- Elements with `hidden` stay hidden. The block hides what does not apply to the selected variant.
- While an offer is live or being checked, the theme's own add-to-cart and express checkout buttons for that product form stay suppressed.
- The payment terms (`[data-terms]`), the "no charge, no reservation" notice and the withdrawal section stay in the block. Restyle them. Do not hide them.
- Buttons keep a 44px minimum target and a visible focus outline.
- The quick dialog and the cart review dialog keep their size limits, scrolling and backdrop, and the acknowledgement checkbox in the quick dialog stays required.
- Colours you set through custom properties are yours to check. The block's own colour settings enforce a 4.5:1 contrast ratio. Custom properties do not.

## Data attributes

Set by the embed on each `<stock-options>` element (the Preorder block) and kept current:

| Attribute                   | Values                                                                    |
| --------------------------- | ------------------------------------------------------------------------- |
| `data-prestockit-mode`      | `loading`, `preorder`, `alert`, `native`, `blocked`, `unmanaged`, `error` |
| `data-prestockit-variant`   | ID of the variant the block is showing                                    |
| `data-prestockit-ship-date` | `YYYY-MM-DD` while a preorder is live, otherwise absent                   |
| `data-prestockit-waitlist`  | `true` when a restock signup is offered, otherwise `false`                |
| `data-prestockit-props`     | Space-separated list of the custom properties in effect on this element   |

`preorder`: a live offer for this variant. `alert`: sold out, restock signup offered. `native`: the theme's normal purchase flow applies. `blocked`: an offer exists but cannot be bought right now. `unmanaged`: PreStockIt does not manage this variant. `error`: the check failed and will be retried.

On `<prestockit-offer>` (the badge and timer block): `data-prestockit-active` is `true` while the badge or timer is visible.

`data-prestockit-props` is set on every element the embed follows. The attributes of the badges, the quick blocks and the cart review are listed under [Other blocks](#other-blocks).

Stable hooks inside the Preorder block, present without the embed too:

| Selector                         | Element                                           |
| -------------------------------- | ------------------------------------------------- |
| `[data-panel]`                   | Wrapper around the preorder and signup areas      |
| `[data-sale]`                    | Preorder area                                     |
| `[data-terms]`                   | Charge and ship-date terms                        |
| `[data-buy]`                     | Preorder button                                   |
| `[data-alert]`                   | Restock signup area                               |
| `[data-notify]`                  | Signup button                                     |
| `[data-withdraw]`                | Withdrawal section (`<details>`)                  |
| `[data-receipt]`                 | The buyer's withdrawal code, shown after a signup |
| `[data-loading]`, `[data-retry]` | Availability check message and retry button       |

Example:

```css
stock-options[data-prestockit-mode="preorder"] [data-terms] {
  font-weight: 600;
}
.product:has(stock-options[data-prestockit-mode="alert"]) .price {
  opacity: 0.6;
}
```

## CSS custom properties

Set them anywhere above the block (`:root`, a section, the block itself). They inherit. A property applies only where it has a value, so you can set one and leave the rest to the theme.

| Property                          | Applies to                                          | Example          |
| --------------------------------- | --------------------------------------------------- | ---------------- |
| `--prestockit-panel-border`       | Panel border, quick dialog, cart review dialog      | `0`              |
| `--prestockit-panel-radius`       | Corner radius of the same three                     | `0`              |
| `--prestockit-panel-padding`      | Padding of the same three                           | `1.5rem`         |
| `--prestockit-panel-background`   | Background of the same three                        | `#f6f6f4`        |
| `--prestockit-input-border`       | Email, code, quantity and option fields (see below) | `1px solid #999` |
| `--prestockit-input-radius`       | Same fields                                         | `0`              |
| `--prestockit-input-background`   | Same fields                                         | `#fff`           |
| `--prestockit-button-background`  | All block buttons (see below)                       | `#111`           |
| `--prestockit-button-color`       | Button text                                         | `#fff`           |
| `--prestockit-button-border`      | Button border                                       | `2px solid #111` |
| `--prestockit-button-radius`      | Button corner radius                                | `999px`          |
| `--prestockit-button-font-weight` | Button text weight                                  | `700`            |
| `--prestockit-button-padding`     | Button padding                                      | `1rem 1.5rem`    |
| `--prestockit-badge-border`       | Preorder badge: product page, cards, featured link  | `0`              |
| `--prestockit-badge-radius`       | Badge corner radius                                 | `4px`            |
| `--prestockit-badge-background`   | Badge background                                    | `#111`           |
| `--prestockit-badge-color`        | Badge text                                          | `#fff`           |

```css
:root {
  --prestockit-button-background: #111;
  --prestockit-button-color: #fff;
  --prestockit-button-radius: 999px;
  --prestockit-panel-border: 0;
}
```

Which elements each group reaches:

- **Panel**: the Preorder block's panel (`[data-panel]`), the quick dialog (`dialog.psi-quick-dialog`) and the cart review dialog (`prestockit-cart dialog`).
- **Input**: in the Preorder block the email field, the withdrawal code field and the quantity select. In the quick dialog the email field, the quantity field and the option select.
- **Button**: every button in the Preorder block, the quick button on a card or featured product (`[data-psi-quick]`), every button in the quick dialog, every button in the cart review dialog, and the review button the cart review adds beside the checkout button (`button[data-psi-review]`).
- **Badge**: the badge of the badge and timer block, collection badges (`[data-prestockit-card]`, `<prestockit-cards>`) and the featured product badge.

The quick dialog is added to `<body>`, and the cart review is an app embed at the end of `<body>`. A property set on a section does not reach them: set properties for the dialogs on `:root` or `body`.

Order of precedence for buttons, lowest first: the theme's `.button` style, the block's **Customize buttons** design, the block's **Advanced button rules**, then a custom property. A custom property is the most specific request, so it wins. Remove the property to return to the merchant's settings.

The script reads the properties when a block appears and whenever its state changes. After changing a property from script, call `PreStockIt.restyle()`.

## Unstyled

**Unstyled** removes what the blocks draw themselves and nothing else:

| Block                         | Removed                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| Preorder                      | Panel border, radius, padding and margins. Field borders, colours and padding return to the browser's own |
| Badge and timer               | Badge border, radius, padding and line height. The gap between badge and timer                            |
| Collection and featured badge | Border, radius, padding, margins, font size and weight. The featured link's gap and underline             |
| Quick button on a card        | Margin and padding. The theme's `.button` class stays on it                                               |
| Quick dialog                  | Colours, border, radius, padding, margins, field and button styling, the opening animation                |
| Cart review                   | Dialog colours, border, radius and padding. Line separators. Button colours, borders and radii            |

Both dialogs fall back to the browser's own dialog (a plain border and padding, system colours), so they stay readable before your CSS loads.

The reset rules are deliberately weak. Each one weighs the block's own selector plus one element (`html`), so a rule of yours wins as soon as it starts with `:root` or uses a class or an attribute. You never need `!important`:

```css
:root prestockit-cart dialog {
  border: 2px solid;
  padding: 2rem;
}
:root .psi-quick-dialog button {
  border-radius: 999px;
}
```

Unstyled needs a browser with `:has()`. In a browser without it the standard look stays.

## Custom events

All events bubble from the block element, so one listener on `document` is enough. No event ever contains an email address or a withdrawal code.

| Event                | Fired on                                                     | `event.detail`                                                      |
| -------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| `prestockit:ready`   | `document`, once                                             | `{ version: 1 }`                                                    |
| `prestockit:state`   | `<stock-options>` when its state changes                     | `{ variantId, productId, mode, shipDate, sellingPlanId, waitlist }` |
| `prestockit:signup`  | `<stock-options>` after an accepted restock signup           | `{ variantId }`                                                     |
| `prestockit:message` | `<stock-options>` when it shows a status message             | `{ text }`                                                          |
| `prestockit:offer`   | `<prestockit-offer>` when the badge or timer appears or goes | `{ productId, active }`                                             |
| `prestockit:badge`   | A collection or featured badge when it appears or goes       | `{ productId, active, partial }`                                    |
| `prestockit:trigger` | A quick button when it appears or goes                       | `{ productId, handle, active }`                                     |
| `prestockit:quick`   | The quick dialog when it opens, changes or closes            | `{ open, mode, variantId, shipDate }`                               |
| `prestockit:review`  | `<prestockit-cart>` when the cart review changes             | `{ open, status, lines, stale }`                                    |

`prestockit:signup` and `prestockit:message` are also sent by the quick dialog, and `prestockit:message` by `<prestockit-cart>`. Check `event.target` when a page has more than one block. The fields of the last four events are explained under [Other blocks](#other-blocks).

`mode` uses the values of `data-prestockit-mode`. `shipDate` and `sellingPlanId` are `null` unless `mode` is `preorder`. Treat every value as a display hint: the offer is confirmed again by the block before a purchase.

```js
document.addEventListener("prestockit:state", (event) => {
  const { mode, shipDate } = event.detail;
  document
    .querySelector(".ships")
    ?.replaceChildren(mode === "preorder" ? "Ships around " + shipDate : "");
});
```

Blocks that were on the page before your listener was added have already reported. Read them with `PreStockIt.state(element)`.

`prestockit:ready` is dispatched once, synchronously, when the embed's script runs (the embed renders at the end of `<body>`), after the blocks already on the page have sent their first `prestockit:state` and `prestockit:offer`. It is sent even when **Send custom events** is off. A script that loads later has missed it, so start like this:

```js
function start() {
  for (const block of PreStockIt.blocks()) console.log(PreStockIt.state(block));
}
if (window.PreStockIt) start();
else document.addEventListener("prestockit:ready", start, { once: true });
```

With **Send custom events** off, `prestockit:state`, `prestockit:signup`, `prestockit:message`, `prestockit:offer`, `prestockit:badge`, `prestockit:trigger`, `prestockit:quick` and `prestockit:review` are not sent. Attributes, custom properties, `prestockit:command` and `window.PreStockIt` work as described.

`prestockit:signup` is derived from the block showing the buyer's withdrawal code. When the store uses double opt-in, the block shows a "check your inbox" message and no new code, so no `prestockit:signup` is sent for that request: listen for `prestockit:message`.

## Driving the block

Dispatch `prestockit:command` on the block, on any element inside or around it, or on `document` (the first Preorder block is used):

| `detail.action` | Effect                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `refresh`       | Re-read availability now                                                                                  |
| `preorder`      | Same as pressing the preorder button                                                                      |
| `notify`        | Same as pressing the signup button. An optional `detail.email` is placed in the block's email field first |
| `withdraw`      | Same as pressing the withdraw button, using the code in the block's field                                 |
| `open`          | Quick blocks. Same as pressing the quick button of the card the event was dispatched on or inside         |
| `review`        | Cart review. Same as pressing its review button. Dispatch it anywhere                                     |

`open` does nothing when the card has no quick button or the button is hidden: a hidden button means no offer was confirmed for that product. `review` opens the dialog and reads the cart. It removes nothing and does not go to checkout: those stay the buyer's own presses in the dialog.

```js
myButton.addEventListener("click", () => {
  document.querySelector("stock-options").dispatchEvent(
    new CustomEvent("prestockit:command", {
      bubbles: true,
      detail: { action: "preorder" },
    }),
  );
});
```

A command is a click, not a bypass. The block still requires its terms acknowledgement or option choice when the merchant enabled them, validates the email address, re-reads the offer before adding to the cart and refuses when anything changed. Listen for `prestockit:message` to show the block's answer in your own interface. Dispatch `notify` only from the buyer's own action on your form.

## Script interface

`window.PreStockIt` exists after `prestockit:ready`:

- `PreStockIt.version`: `1`.
- `PreStockIt.blocks()`: the `<stock-options>` elements on the page.
- `PreStockIt.state(element)`: the current event detail for one element the embed follows: `prestockit:state` for a `<stock-options>`, `prestockit:offer` for a `<prestockit-offer>`, `prestockit:badge` for a badge, `prestockit:trigger` for a quick button, `prestockit:quick` for the quick dialog, `prestockit:review` for `<prestockit-cart>`. `null` for anything else.
- `PreStockIt.properties`: the supported custom property names.
- `PreStockIt.restyle()`: re-read custom properties after changing them from script.

## Other blocks

Everything in this section needs the embed. The blocks themselves are unchanged, and each keeps its own rules: the embed only reads what they show.

### Collection and featured badges

The badge element is `<prestockit-cards>` (Horizon cards and the featured product link) or a `<span data-prestockit-card>` the block adds below a product title (Dawn).

| Attribute                 | Values                                                                        |
| ------------------------- | ----------------------------------------------------------------------------- |
| `data-prestockit-active`  | `true` while the badge is visible                                             |
| `data-prestockit-partial` | `true` when only some variants are on preorder. Absent while the badge is off |

`prestockit:badge` carries `{ productId, active, partial }`. It is sent when a badge appears and when it goes (scrolled out of view, offer ended, the grid was replaced by a filter). A badge that starts hidden sends nothing: a grid can hold 250 of them. `productId` is `null` when the theme's card does not carry it.

```css
[data-prestockit-card][data-prestockit-partial="true"] {
  font-style: italic;
}
.card:has([data-prestockit-active="true"]) .price {
  opacity: 0.7;
}
```

### Quick cards and quick featured product

The quick button is `button[data-psi-quick]`, inside the card (`[data-psi-card]`). The dialog is one `dialog.psi-quick-dialog` at the end of `<body>`, created the first time a button is pressed.

| Element      | Attribute                   | Values                                              |
| ------------ | --------------------------- | --------------------------------------------------- |
| Quick button | `data-prestockit-active`    | `true` while the button is offered                  |
| Dialog       | `data-prestockit-open`      | `true` or `false`                                   |
| Dialog       | `data-prestockit-mode`      | `closed`, `pending`, `preorder`, `alert`            |
| Dialog       | `data-prestockit-variant`   | ID of the chosen variant, in `preorder` and `alert` |
| Dialog       | `data-prestockit-ship-date` | `YYYY-MM-DD` in `preorder`, otherwise absent        |

`pending`: the dialog is open and is checking, or has nothing to offer. Its sentence arrives as `prestockit:message`.

`prestockit:trigger` carries `{ productId, handle, active }`. `handle` is the product handle of the card's link. `productId` is set for the quick featured product block and `null` on cards. `prestockit:quick` carries `{ open, mode, variantId, shipDate }`. `prestockit:signup` (`{ variantId }`) is sent from the dialog after an accepted restock signup.

A buyer still ticks the acknowledgement and presses the dialog's own button to preorder. There is no command for that step.

### Cart review

`<prestockit-cart>` holds the review dialog. The block also adds a `button[data-psi-review]` before each checkout button of the theme.

| Attribute                | Values                                           |
| ------------------------ | ------------------------------------------------ |
| `data-prestockit-open`   | `true` or `false`                                |
| `data-prestockit-review` | `idle`, `checking`, `ready`, `attention`, `done` |

`idle`: nothing has been checked yet. `checking`: the cart is being read. `ready`: the dialog offers its continue-to-checkout button (after a preorder was just added from a PreStockIt block). `attention`: at least one preorder line no longer matches its offer and shows a remove button. `done`: the check finished with no continue button. The theme's own checkout button applies, or the cart is empty, or the check failed: the sentence is in `prestockit:message`.

`prestockit:review` carries `{ open, status, lines, stale }`: `lines` is the number of preorder lines listed, `stale` how many of them need attention. No event carries a product title, a line key, a price or a cart token. The one exception is deliberate: `prestockit:message` from `<prestockit-cart>` repeats the dialog's status line, which contains the cart total and the names of applied discounts.

In a cart drawer the block re-reads the cart whenever the drawer is redrawn, so `prestockit:review` and `prestockit:message` can arrive while the dialog is closed.

Stable hooks, present without the embed too: `prestockit-cart [role=status]` (status line), `prestockit-cart ol > li` (one per preorder line), `prestockit-cart button[data-continue]`, `button[data-refresh]`, `button[data-close]`.

## What has been checked, and what has not

The contract on this page is tested against the real block markup and the built storefront scripts in a simulated browser (`theme-developer.test.mjs`, `theme-developer-blocks.test.mjs`, `docs/theme-developer.test.mjs`). A simulated browser does not apply the stylesheet's `:has()` rules or a theme's own CSS, and it is not the theme editor. The checks that need a real browser and the theme editor are listed, step by step, in [verification/theme-developer.md](verification/theme-developer.md). Until they have been run, treat **Unstyled** and the precedence of custom properties over a theme's button rules as unconfirmed, for every block.

Scope of developer mode: the Preorder block, the badge and timer block, collection and featured badges, the quick blocks and the cart review each get custom properties, Unstyled, state attributes and events as described above. Commands exist for the Preorder block, for opening a quick dialog and for opening the cart review. The remaining blocks (cart terms, market notice, wholesale notice, the separate waitlist block and the text alert block) are not followed by the embed: no attributes, events, custom properties or Unstyled rules for them.

The embed observes the Preorder block's markup (`[data-receipt]`, `[role=status]`, `data-mounted`) and calls its `state`, `variant`, `update`, `submit` and `withdraw` members. For the other blocks it reads their markup only (which elements are hidden, the dialogs' `open` attribute, the review's refresh and continue buttons, the ship date at the end of the quick dialog's terms sentence) and calls one member, the cart review's `review`. A change to those in a block needs the embed updated with it: the tests above fail when they drift apart.

## Reading state without our script

Two alternatives when you do not want the embed at all: the product and variant [metafields](metafields.md) for Liquid in a theme, and the [public API](api.md) for a server or a custom storefront.
