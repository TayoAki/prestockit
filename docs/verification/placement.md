# Verification: quick cards and the scheduled storefront check

Flags: `FEATURE_QUICK_CARDS` (`features/quick-cards/`, the "quick cards" and "quick
featured" theme blocks, `quick.js`) and `FEATURE_STOREFRONT_CHECK`
(`features/storefront-check/`).

Nothing here has run on a real storefront or in the theme editor. The storefront script
was tested in JSDOM. Most important first.

## Quick cards (`FEATURE_QUICK_CARDS`)

Setup: the theme extension deployed with `quick.js`, the Preorder block on the product
template, one product with a live preorder, one with a sold-out variant that takes
alerts, one ordinary product. Run every step on Dawn, on Horizon and on one custom theme,
on desktop and on a phone.

1. **Cards are found.** Add the "quick cards" block to a collection template. Expect one
   app button on the two eligible products and none on the ordinary one. Card detection
   is a CSS selector setting plus a rule that the card links to exactly one product: on
   Horizon an app block nested inside the product card was not built, so record what
   happens there.
2. **Preorder from a card.** Press the button, choose a variant, tick the
   acknowledgement, add to cart. Expect the cart line to carry the selling plan and the
   same terms as on the product page (amount, pay in full today, ship date). The dialog
   does not show the selling plan's name: decide whether review requirement 5.4.16 needs
   it here.
   Repeat with a product price change while the dialog is open. Leave the selling plan
   and ship date unchanged. Expect the new amount, a cleared acknowledgement and no
   cart write until the buyer accepts the new terms. Repeat on the featured block.
3. **Signup from a card.** On the sold-out product, sign up for an alert in the dialog.
   With confirmation required, expect a prompt to check email. The dialog should keep
   the withdrawal code hidden. With confirmation off, expect the usual receipt.
4. **Preorder block missing.** Remove the Preorder block from the product template.
   Expect the dialog to refuse to sell and link to the product page.
5. **Featured product.** Add "quick featured" to the home page. Expect the price Shopify
   formatted and a working dialog. The block loops over at most 50 variants; whether
   `variant.selling_plan_allocations` renders outside a product template is unverified.
6. **Quick add.** Switch on "Open this dialog from the theme's quick add and quick view".
   On a live-preorder product expect the app's dialog instead of the theme's. The
   Preorder block inside a theme's own quick-view modal is not handled.
7. **Deposit plan.** With a deposit offer, expect the dialog to send the buyer to the
   product page. It does not sell deposit plans.
8. **More than 50 variants.** Expect the dialog to send the buyer to the product page.
9. **Flag off.** With `FEATURE_QUICK_CARDS` unset expect a 404 from the hint route and an
   unchanged theme.
10. **Keyboard and screen reader** through the dialog: open, choose, acknowledge, add,
    close, focus returns to the button.
11. **Theme editor labels.** Check the block names and settings appear, in English and in
    a French editor. Whether `t:` keys with `locales/*.schema.json` translate app block
    names is unverified; if not, the labels must be inlined in English.

Known limits: a failed hint request hides the buttons until the page is shown again. The
hint routes allow 1,200 (`/state`) and 600 (`/options`) requests a minute per shop, never
load-tested; a very busy store would see buttons disappear, not errors. Size: `quick.js`
is 3,920 gzip bytes and loads only on pages where a merchant added one of the two blocks
(`../owner-tasks.md` section 10).

## Storefront check (`FEATURE_STOREFRONT_CHECK`)

Setup: `PLACEMENT_URL` and `PLACEMENT_TOKEN` pointing at the storefront inspector, which
is not in this repository.

1. With live offers and alerts, wait one interval (`STOREFRONT_CHECK_HOURS`, default 24;
   set it to 1 for the test). Expect the panel to list each variant as checked.
2. Remove the Preorder block from the published theme. After the next check expect the
   panel to say the block is missing, with the plain-language fix.
3. Subscribe `themes/publish` (needs `read_themes`, unconfirmed) and publish another
   theme. Expect a re-check without waiting for the interval.
4. Stop the inspector. Expect back-off, and note that the built-in placement status of a
   variant is cleared until the next successful check.

Known limits: only product templates are checked, not the card or featured blocks. One
inspection per shop per 30-second pass by default (`STOREFRONT_CHECK_BATCH`, 1 to 5), so
a round over a large catalog can take hours; the panel shows how many are waiting.
