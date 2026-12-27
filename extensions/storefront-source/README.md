# Storefront source

Edit the scripts in this directory. Shopify serves the generated file in ../preorder/assets. The versioned source stays outside the theme package. From preorder run the following.

```sh
node extensions/storefront-source/build.mjs
node extensions/storefront-source/build.mjs --check
node --test storefront-state.test.mjs storefront-admin.test.mjs
```

Run `npm ci --include=dev` from the app directory before building. The build uses the locked Terser 5.44.1 development dependency. Only private members beginning with _psi are renamed. The source remains readable and every asset must stay inside its own size budget in [budget.mjs](budget.mjs). Run the full Node suite, all three extension TypeScript checks and an app build in a disposable copy before release. The inspector has a separate [browser regression suite](../../placement/README.md).

Theme settings for custom button design and localized copy default off. When enabled, fallback locale is English. French and Spanish cover the transaction disclosures, checkout and cancellation guidance, and the one-time alert and withdrawal flows. Custom labels are plain-text overrides in every language. The store currency amount comes from Shopify’s [native allocation](https://shopify.dev/docs/api/liquid/objects/selling_plan_allocation) and [money format](https://shopify.dev/docs/api/liquid/filters/money_with_currency). The app checks the selected variant using [section rendering](https://shopify.dev/docs/api/ajax/section-rendering) when refreshing an allocation.

Protected alternate product forms on the current page are guarded for the selected variant. Independent checkout paths still rely on Shopify’s product-level selling-plan requirement. A missing block or hidden button alone is never valid proof of storefront protection.

## Advanced button rules (PS-06-21)

In the [theme editor](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration), open the Preorder app block on an unpublished product template. Enable both **Customize buttons** and **Apply advanced button rules**. Enter up to 140 characters in [Button rules](https://shopify.dev/docs/storefronts/themes/architecture/settings/input-settings#textarea). Try `border-radius: 8px; border-width: 2px; font-weight: 600;`. Preview on desktop and mobile before saving. Turn the second option off to return to the block’s basic design.

The parser accepts only the listed values, once per property. Use lowercase property names. Invalid input discards the entire override. Only fixed tokens reach the two signup and purchase buttons. Colors stay in Shopify’s color controls and a [contrast ratio](https://shopify.dev/docs/api/liquid/filters/color_contrast) below 4.5 resets colors and disables the override. Warnings appear only in the editor. Settings are per block and use Shopify’s native theme save and publish controls.

Run the isolated checks in a disposable copy of the app with its Node dependencies, a global `@shopify/theme` installation containing LiquidJS (tested with 10.9.2), Python Playwright and sandboxed Google Chrome.

```sh
PS_THEME_RENDER=1 node --test storefront-design.test.mjs
shopify app build --config staging
```

The first command renders synthetic Liquid fixtures, supplies fixed outputs for Shopify-only money and color filters and checks the rendered widget in offline Chrome at 1366 and 320 pixels. It exercises both safe and rejected inputs. Live theme-editor behavior and Shopify’s own filters still need a development-store check.

#### Unsaved Shopify editor check

Use a fresh editor tab on an authorized **draft** theme containing the block. Confirm Save is disabled. Preview a sold-out alert product. Switch on Customize buttons and Apply advanced button rules. A value such as `display: none` should display the rejection notice in the editor while retaining the alert and disclosure. Valid values such as `border-radius: 16px; border-width: 3px; font-weight: 700` should produce exactly `r16 b3 w700` on the visible widget. Theme editor HTML markers can appear around rendered Liquid snippets. Strip those markers before testing the sentinel or attaching a style attribute. Revert the preview changes, verify the original label and unstyled controls and confirm that Save is disabled. Do not publish the theme.

The optional homepage badge reuses the card script. Its standalone Apps section worked in unsaved Dawn and Vaquxy homepages on version 24. Embedded placement requires a compatible parent with app blocks. Check the parent product and selected product together. Wrong or missing products must remain hidden. Direct shoppers to product options. Avoid quick-add or independent cart actions. [Verification](../../review/batch-2026-12-26.md).

## Local requested units

The alert_units setting defaults off. An eligible version 2 response must also explicitly advertise requestedUnits for the selected variant. Only use synthetic data. The optional control remains hidden on earlier deployments. Test blank and explicit choices, language changes, switching variants, duplicates, withdrawal and a delayed submission. Never enable the setting on an installed theme until separately approved.

## Size budgets

[budget.mjs](budget.mjs) is the single source for the limits. The build and the tests (`storefront-budget.test.mjs`, `storefront-cards.test.mjs`, `storefront-cart.test.mjs`, `storefront-state.test.mjs`) all read it.

| Asset     | Loaded by                                                                     | Budget, bytes before compression | Budget, gzip bytes | Built, gzip bytes |
| --------- | ----------------------------------------------------------------------------- | -------------------------------- | ------------------ | ----------------- |
| stock.js  | Preorder block (product pages)                                                | 10,000                           | 3,940              | 3,932             |
| cards.js  | Collection and featured badges                                                | 5,200                            | 2,400              | 2,393             |
| review.js | Offer and cart review blocks                                                  | 8,600                            | 3,880              | 3,875             |
| signup.js | stock.js, on demand, when the app offers signup options and a form is shown   | 1,400                            | 710                | 708               |
| quick.js  | Quick cards and quick featured blocks, opt-in                                 | 10,000                           | 3,990              | 3,990             |
| sms.js    | The Restock text alerts block's loader, only on a store with text messages on | 3,000                            | 1,240              | 1,232             |
| terms.js  | The Cart drawer terms app embed's script tag, only where the embed is on      | 6,000                            | 2,930              | 2,921             |

Theme Check limits each script named in a block schema to 10,000 bytes before compression (quick.js is built at 9,984, stock.js at 9,941). Each budget is the smallest round number that fits the built size. The four block scripts together use 14,190 of the 14,210 gzip bytes budgeted. All seven scripts use 19,051 of 19,090 gzip bytes. Shopify's suggested limit for a theme app extension is 10 KB of compressed JavaScript: without the opt-in quick blocks the block scripts are 10,200 bytes, 200 over it.

When Cart review is enabled, Quick checkout sends the verified line to the review dialog. If the embed is present but its script has not initialized, the buyer sees a prompt to check the cart. The purchase button stays disabled for this selection so the buyer cannot accidentally add a second copy.

The quick blocks share `extensions/preorder/snippets/quick-dialog.liquid`. Its template provides the dialog controls and English fallback text. The script clones it only when a buyer opens the dialog. A collection page with both quick cards and badges loads 6,383 gzip bytes of JavaScript.

To add a storefront capability, keep stock.js lean. Put optional code in its own source file, load it only when its block or setting is used, add it to `budget` and update the two totals. A script that is not in `budget` fails the build and the tests.

### signup.js

The first name field, the marketing consent box and the confirmation-email notice (features/signup) are in signup.js. The Preorder block passes its URL in `data-signup-src`. stock.js adds the script tag the first time a block shows the alert form and the app's `/status` answer carries `signup: true` (sent only with `FEATURE_SIGNUP` on; without it no script is added and no request is made), then calls `window.PreStockItSignup(block)` for each such block. signup.js asks the app for its options once per page. If the app has options it shows the fields and sets `block.signup` with `extras()`, `clear()` and `check`, which stock.js reads on submit. If the script has not loaded yet, or the app has no options, the built-in signup route is used unchanged.

### sms.js

The "Restock text alerts" block (features/sms) names its script in `data-src` and prints a short inline loader, only on a product with a sold-out variant. The loader asks the app's `/f/sms/config` once per page and adds the script tag only when the store has text messages on and the page shows the consent wording the server expects. sms.js reuses that answer (`window.PreStockItSms`). With `FEATURE_SMS` off the route answers 404 and nothing is loaded.

### Deposit plans

A selling plan with a deposit (features/deposits) is sold by the Preorder block without new script weight. For each allocation of the selected variant Liquid prints either `data-full-charge` (the whole price, as before) or `data-part`: one finished sentence with Shopify's own deposit and balance amounts and the balance date the app wrote into the plan description. stock.js takes the single element for the verified plan and either joins the pay-in-full words to the amount or uses the deposit sentence as it is, then appends the ship date. Two elements for one plan, or none, is refused. The cart review (review.js) reads the same mark in the plan description from the cart and says "deposit today, balance later" instead of "pay in full today". quick.js reads `data-full-charge` only, so the quick-view dialog sends the buyer of a deposit plan to the product page.

Sentences that carry a value use `[name]` markers in the locale files (`[today]`, `[later]`, `[date]`), replaced in Liquid. The keys `preorder.terms_date`, `preorder.each_price` and `preorder.countdown_time` are full sentences for the pay-in-full terms and the countdown, ready for the scripts to adopt; today the scripts still join `preorder.terms`, `preorder.each` and `preorder.countdown` with the value.
