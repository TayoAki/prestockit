# Verification: advanced theme mode

The developer embed is tested in a simulated browser against the real block markup and the built storefront script. These checks need a real browser, a real theme and the theme editor. Run on the QA store with the staging app, on the Dawn theme and on one third-party theme the store uses. Most important first. Contract: [../theme-developer.md](../theme-developer.md).

Set up: a product with a live preorder offer (P), a sold-out product with the waitlist on (S), the **Preorder** block on the product template, the **badge and timer** block on the product template, and a collection that lists P with collection badges on.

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

## 7. Other blocks

1. On the collection page with the Custom CSS `:root { --prestockit-badge-background: #0a5; --prestockit-badge-color: #fff; }`. Expected: the collection badge of P is green, and the badge on P's product page too.
2. The cart review block (in the cart): expected no change and no `data-prestockit-…` attribute. That is the documented scope.

## Report

For every step that differs: theme name and version, browser and version, the step number, what you saw, and a screenshot of the block with the inspector's "Styles" pane for the element.
