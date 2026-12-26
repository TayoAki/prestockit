# Storefront source

Edit stock.js in this directory. Shopify serves the generated file in ../preorder/assets. The versioned source stays outside the theme package. From preorder run the following.

```sh
node extensions/storefront-source/build.mjs
node extensions/storefront-source/build.mjs --check
node --test storefront-state.test.mjs storefront-admin.test.mjs
```

Run `npm ci --include=dev` from the app directory before building. The build uses the locked Terser 5.44.1 development dependency. Only private members beginning with _psi are renamed. The source remains readable and the asset must remain below 10,000 bytes. Run the full Node suite, all three extension TypeScript checks and an app build in a disposable copy before release. The inspector has a separate [browser regression suite](../../placement/README.md).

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
