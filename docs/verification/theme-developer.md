# Verification: advanced theme mode

The developer embed is tested in a simulated browser against the real block markup and the built storefront script. These checks need a real browser, a real theme and the theme editor. Run on the QA store with the staging app, on the Dawn theme and on one third-party theme the store uses. Most important first. Contract: [../theme-developer.md](../theme-developer.md).

Set up: a product with a live preorder offer (P), a sold-out product with the waitlist on (S), the **Preorder** block on the product template, the **badge and timer** block on the product template, and a collection that lists P with collection badges on. Sections 7 to 10 name what else they need.

## 1. The embed can be switched on in the theme editor

1. Online Store → Themes → Customize → **App embeds** (left rail).
2. Expected: an entry **PreStockIt developer mode**, off by default. If it is missing, the embed's schema was refused when the extension was deployed: run `shopify app deploy` and read its error. The schema combines a `paragraph` setting and translated (`t:`) labels in a `body`-target embed, which has not been deployed before.
3. Switch it on. Expected settings, in this order: an explanatory paragraph, **Styling** (a select with **Standard look with custom properties**, selected, and **Unstyled**), **Send custom events** (ticked).
4. Change the editor language to French and Spanish (your Shopify account language). Expected: the three labels and the paragraph are translated.
5. Save. Open product P on the storefront, open the browser console and run `PreStockIt.version`. Expected: `1`.

## 2. Standard look changes nothing by itself

1. With the embed on and **Standard look with custom properties**, compare product P and product S side by side with the same pages in a second browser profile where the embed is off (preview another theme copy without the embed).
2. Expected: no visible difference in the Preorder block, the badge, or the collection cards. Check at 375px and at 1280px width.
3. In the console: `document.querySelector("stock-options").dataset.prestockitProps`. Expected: `undefined`.

## 3. A custom property wins over the theme and the merchant's button design

1. In the theme editor, in the Preorder block, set **Customize buttons** to a visible design (for example a red background) and save.
2. Customize → Theme settings → Custom CSS, add:

   ```css
   :root {
     --prestockit-button-background: #0a5;
     --prestockit-button-color: #fff;
     --prestockit-button-radius: 999px;
     --prestockit-panel-border: 0;
   }
   ```

3. Open P. Expected: the Preorder button is green with white text and fully rounded, the panel has no border. `data-prestockit-props` on `<stock-options>` lists `panel-border button-background button-color button-radius`.
4. If the block's **Advanced button rules** are in use on this store, keep them on. Expected: the custom property still wins.
5. Remove the Custom CSS. Expected: the red design from step 1 is back.

If the theme's own button colour shows instead of green in step 3: note the theme, and in the browser's inspector which rule won (selector and file). That is a specificity gap in `developer.css`.

## 4. Unstyled

Needs a browser with `:has()` (all current browsers; check Safari 15.3 or older separately if the store's audience needs it: there the Unstyled rules simply do not apply and the standard look stays).

1. Set **Styling** to **Unstyled**, save, open P and S.
2. Expected: the Preorder block has no border, radius or padding of its own; fields and buttons look like the theme's. The following are still there: the payment terms under the preorder button, the "no charge, no reservation" notice under the signup field, the withdrawal section, a visible focus outline when tabbing to each button, and buttons at least 44px high.
3. Select a variant of P that has no offer. Expected: the preorder area disappears (hidden elements stay hidden), and the theme's own add-to-cart button returns.
4. While P's offer is live, expected: the theme's add-to-cart and express checkout buttons for that form stay hidden.
5. Set **Styling** back to the standard look. Expected: the standard look returns without a reload of the editor's preview being needed more than once.

## 5. Attributes and events in a real page

On P, in the console:

```js
for (const n of ["state", "signup", "message", "offer"])
  document.addEventListener("prestockit:" + n, (e) => console.log(n, e.detail));
PreStockIt.blocks().map(PreStockIt.state);
```

1. Expected from the last line: one object with `mode: "preorder"`, the variant ID, `shipDate` in `YYYY-MM-DD`, a `sellingPlanId`, `waitlist: true|false`.
2. Switch to another variant in the theme's variant picker. Expected: one `state` line with the new variant, and `data-prestockit-variant` on `<stock-options>` changes. On themes that replace the product section on a variant change (Dawn does), also expected: the attributes are present on the new element.
3. On S, enter the QA inbox address and press the signup button. Expected: a `message` line with the block's confirmation text, a `signup` line with `{ variantId }` only, and no address or code in any logged detail.
4. Untick **Send custom events**, save, reload. Expected: no `state`/`signup`/`message`/`offer` lines, `data-prestockit-mode` still set.

## 6. Commands

On P, in the console:

```js
document.dispatchEvent(
  new CustomEvent("prestockit:command", { detail: { action: "preorder" } }),
);
```

1. Expected: exactly what a click on the preorder button does: the product is added to the cart with the selling plan (check the cart: the line shows the preorder terms), or the block asks for its acknowledgement first when the merchant enabled one.
2. On S: `detail: { action: "notify", email: "not-an-address" }`. Expected: the block's own validation message, no request stored.
3. On S: `detail: { action: "refresh" }`. Expected: one request to `/apps/stock-options/…/status` in the network panel.

## 7. Badges

Set up: collection badges on (Dawn layout on Dawn, Horizon layout on Horizon if the store has it), and the featured product badge block on the home page for P.

1. Custom CSS `:root { --prestockit-badge-background: #0a5; --prestockit-badge-color: #fff; }`. Expected: the collection badge of P is green, the badge on P's product page and the featured badge on the home page too.
2. On the collection page, in the console:

   ```js
   document.addEventListener("prestockit:badge", (e) =>
     console.log(e.target, e.detail),
   );
   ```

   Scroll P's card out of view and back. Expected: one line with `active: false`, then one with `active: true` and `productId` equal to P's product ID. On Dawn check the ID on a card whose title link has an `id` starting with `CardLink-` and, if the store has an older Dawn, on one without. A `productId` of `null` on a supported theme is a finding: note the card's markup.

3. A product with only some variants on preorder. Expected: its badge has `data-prestockit-partial="true"` and the event says `partial: true`.
4. Apply a collection filter. Expected: badges return on the new grid with the attributes set, and no script error.

## 8. Quick cards

Set up: the quick cards block on a collection listing P and S (needs `FEATURE_QUICK_CARDS`), and the quick featured product block on the home page for P.

1. Expected without any Custom CSS: no visible difference from the embed being off.
2. Custom CSS `:root { --prestockit-button-radius: 999px; --prestockit-panel-radius: 0; --prestockit-input-border: 2px solid #0a5; }`. Expected: the quick buttons on cards are fully rounded, and in the dialog the buttons are rounded, the dialog has square corners and the option select, quantity and email fields have a green border. If a property was set on a section instead of `:root`, expected: it does not reach the dialog (documented).
3. In the console:

   ```js
   for (const n of ["trigger", "quick", "signup", "message"])
     document.addEventListener("prestockit:" + n, (e) =>
       console.log(n, e.detail),
     );
   document.querySelector("[data-psi-card]").dispatchEvent(
     new CustomEvent("prestockit:command", {
       bubbles: true,
       detail: { action: "open" },
     }),
   );
   ```

   Expected: the dialog opens for that card exactly as a press on its button does. `quick` lines: `mode: "pending"` then `mode: "preorder"` with the variant ID and `shipDate` equal to the date in the dialog's terms sentence (check a store language other than English: the date must still be read). For S: `mode: "alert"`.

4. Sign up for S in the dialog with the QA inbox address. Expected: one `signup` line with `{ variantId }` only. No address or code in any line.
5. Dispatch `open` on a card without a quick button. Expected: nothing happens.
6. Close the dialog with Escape and with a backdrop click. Expected: a `quick` line with `open: false, mode: "closed"` each time.
7. On the home page: `trigger` for the featured block carries P's `productId`.

## 9. Cart review

Set up: the cart review embed on, a preorder of P in the cart, a theme with a cart drawer (Dawn) and the cart page.

1. Expected without any Custom CSS and with **Standard look**: no visible difference from the embed being off.
2. Custom CSS `:root { --prestockit-button-background: #0a5; --prestockit-button-color: #fff; --prestockit-panel-border: 3px solid #0a5; }`. Expected: the review button beside the checkout button is green, in the drawer and on the cart page, and stays green after a quantity change redraws the drawer. In the dialog all buttons are green and the dialog has the green border.
3. In the console on the cart page:

   ```js
   for (const n of ["review", "message"])
     document.addEventListener("prestockit:" + n, (e) =>
       console.log(n, e.detail),
     );
   document.dispatchEvent(
     new CustomEvent("prestockit:command", { detail: { action: "review" } }),
   );
   ```

   Expected: the review dialog opens as from its button. `review` lines: `status: "checking"`, then `status: "done"` with `lines: 1, stale: 0`. `data-prestockit-review` on `<prestockit-cart>` follows. Nothing is removed from the cart and the page does not go to checkout.

4. Preorder P from its product page with the cart review on. Expected: the dialog opens with its continue button and `status: "ready"`.
5. End P's offer in the app while the line is in the cart, then press **Refresh** in the dialog. Expected: `status: "attention"`, `stale: 1`.
6. Read every logged line. Expected: no product title, no line key, no cart token. `message` lines contain the cart total and discount names only (documented).

## 10. Unstyled on the other blocks

With **Styling** set to **Unstyled**:

1. Collection page: badges are plain text in the card (no pill border, no padding). Quick buttons keep the theme's button look and their 44px height.
2. Quick dialog: opens centred with the browser's own dialog border and padding, readable text, a visible backdrop, fields and buttons in the browser's or the theme's style. The acknowledgement checkbox is still required before the preorder button works. Tab through it: every control shows a focus outline.
3. Cart review dialog: same expectations. Hidden controls (the continue button before a check, remove buttons on valid lines) stay hidden.
4. Add Custom CSS `:root prestockit-cart dialog { border: 4px solid red; } :root .psi-quick-dialog button { border-radius: 999px; }`. Expected: both apply without `!important`. If one does not: note which rule won in the inspector. That is a specificity gap in `developer.css`.
5. The same rule written without `:root` (`prestockit-cart dialog { border: 4px solid red; }`). Expected: it does not apply (documented: start with `:root` or use a class).
6. Repeat step 4 of section 4 for the Preorder block with `:root stock-options [data-panel] { border: 4px solid red; }`. Expected: it applies.

## 11. Cost of the embed on a large collection

1. A collection page with 50 products, collection badges and quick cards on, the embed on. Record a performance profile while scrolling the whole grid and while applying a filter.
2. Expected: no long task attributable to the embed's inline script (it re-reads custom properties for each badge and quick button when that element changes). If there is one, note its duration and the number of cards.

## Report

For every step that differs: theme name and version, browser and version, the step number, what you saw, and a screenshot of the block with the inspector's "Styles" pane for the element.
