# Advanced theme mode

For theme developers who want to restyle the PreStockIt blocks or drive them from theme code. It extends the existing **Advanced button rules** of the Preorder block. Those keep working exactly as before and need none of this.

Nothing here edits a theme file. Everything is switched on and off in the theme editor, and switching it off restores the standard blocks.

## Switch it on

1. In the theme editor open **Theme settings → App embeds** and enable **PreStockIt developer mode**.
2. Choose **Styling**:
   - **Standard look with custom properties** keeps the blocks as they are. A custom property changes a block only where your theme sets it.
   - **Unstyled** also removes the blocks' own borders, radii and spacing so your CSS decides everything.
3. Leave **Send custom events** on unless you only need the attributes and properties.

The embed loads one small inline script and one stylesheet. Without the embed none of the attributes, events or properties below exist.

## What never changes

These are not cosmetic and stay in every mode, so a restyle cannot break a purchase rule:

- Elements with `hidden` stay hidden. The block hides what does not apply to the selected variant.
- While an offer is live or being checked, the theme's own add-to-cart and express checkout buttons for that product form stay suppressed.
- The payment terms (`[data-terms]`), the "no charge, no reservation" notice and the withdrawal section stay in the block. Restyle them. Do not hide them.
- Buttons keep a 44px minimum target and a visible focus outline.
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

`data-prestockit-props` is also set on `<prestockit-offer>`, `<prestockit-cards>` and collection badges (`[data-prestockit-card]`).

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
| `--prestockit-panel-border`       | Panel border                                        | `0`              |
| `--prestockit-panel-radius`       | Panel corner radius                                 | `0`              |
| `--prestockit-panel-padding`      | Panel padding                                       | `1.5rem`         |
| `--prestockit-panel-background`   | Panel background                                    | `#f6f6f4`        |
| `--prestockit-input-border`       | Email field, withdrawal code field, quantity select | `1px solid #999` |
| `--prestockit-input-radius`       | Same fields                                         | `0`              |
| `--prestockit-input-background`   | Same fields                                         | `#fff`           |
| `--prestockit-button-background`  | All block buttons                                   | `#111`           |
| `--prestockit-button-color`       | Button text                                         | `#fff`           |
| `--prestockit-button-border`      | Button border                                       | `2px solid #111` |
| `--prestockit-button-radius`      | Button corner radius                                | `999px`          |
| `--prestockit-button-font-weight` | Button text weight                                  | `700`            |
| `--prestockit-button-padding`     | Button padding                                      | `1rem 1.5rem`    |
| `--prestockit-badge-border`       | Preorder badge on product page and collection cards | `0`              |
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

Order of precedence for buttons, lowest first: the theme's `.button` style, the block's **Customize buttons** design, the block's **Advanced button rules**, then a custom property. A custom property is the most specific request, so it wins. Remove the property to return to the merchant's settings.

The script reads the properties when a block appears and whenever its state changes. After changing a property from script, call `PreStockIt.restyle()`.

## Custom events

All events bubble from the block element, so one listener on `document` is enough. No event ever contains an email address or a withdrawal code.

| Event                | Fired on                                                     | `event.detail`                                                      |
| -------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| `prestockit:ready`   | `document`, once                                             | `{ version: 1 }`                                                    |
| `prestockit:state`   | `<stock-options>` when its state changes                     | `{ variantId, productId, mode, shipDate, sellingPlanId, waitlist }` |
| `prestockit:signup`  | `<stock-options>` after an accepted restock signup           | `{ variantId }`                                                     |
| `prestockit:message` | `<stock-options>` when it shows a status message             | `{ text }`                                                          |
| `prestockit:offer`   | `<prestockit-offer>` when the badge or timer appears or goes | `{ productId, active }`                                             |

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

With **Send custom events** off, `prestockit:state`, `prestockit:signup`, `prestockit:message` and `prestockit:offer` are not sent. Attributes, custom properties, `prestockit:command` and `window.PreStockIt` work as described.

`prestockit:signup` is derived from the block showing the buyer's withdrawal code. When the store uses double opt-in, the block shows a "check your inbox" message and no new code, so no `prestockit:signup` is sent for that request: listen for `prestockit:message`.

## Driving the block

Dispatch `prestockit:command` on the block, on any element inside or around it, or on `document` (the first Preorder block is used):

| `detail.action` | Effect                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `refresh`       | Re-read availability now                                                                                  |
| `preorder`      | Same as pressing the preorder button                                                                      |
| `notify`        | Same as pressing the signup button. An optional `detail.email` is placed in the block's email field first |
| `withdraw`      | Same as pressing the withdraw button, using the code in the block's field                                 |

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
- `PreStockIt.state(element)`: the current `prestockit:state` detail for one block.
- `PreStockIt.properties`: the supported custom property names.
- `PreStockIt.restyle()`: re-read custom properties after changing them from script.

## What has been checked, and what has not

The contract on this page is tested against the real block markup and the built storefront script in a simulated browser (`theme-developer.test.mjs`, `docs/theme-developer.test.mjs`). A simulated browser does not apply the stylesheet's `:has()` rules or a theme's own CSS, and it is not the theme editor. The checks that need a real browser and the theme editor are listed, step by step, in [verification/theme-developer.md](verification/theme-developer.md). Until they have been run, treat **Unstyled** and the precedence of custom properties over a theme's button rules as unconfirmed.

Scope of developer mode: the Preorder block (`<stock-options>`) gets every attribute, event, command and property above. The badge and timer block, the collection cards and collection badges get `data-prestockit-props`, the custom properties and (badge and timer only) `data-prestockit-active` and `prestockit:offer`. The cart review block gets nothing.

The embed observes the block's markup (`[data-receipt]`, `[role=status]`, `data-mounted`) and calls its `state`, `variant`, `update`, `submit` and `withdraw` members. A change to those in the block needs the embed updated with it: the tests above fail when they drift apart.

## Reading state without our script

Two alternatives when you do not want the embed at all: the product and variant [metafields](metafields.md) for Liquid in a theme, and the [public API](api.md) for a server or a custom storefront.
