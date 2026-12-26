# Connect a theme’s variant picker

Use this optional element to show the [preorder card](card.md) next to an existing product form. The element reads the variant ID the theme selected. It shows verified terms and a link to review the selected size on the product page. Keep the theme’s price, purchase controls, Preorder block and checkout protections in place.

## Add the display

Check the [SDK setup](README.md) first. Bundle `picker.js`, `card.js` and `index.js` together in your Online Store browser build. Import the entry point once.

```js
import "./storefront-sdk/picker.js";
```

For example, a product section already has a `.product-panel` wrapper containing a single `<select name="id">` with Shopify variant IDs as option values. Inside that wrapper, insert the following snippet beside the form. Keep it outside links, buttons, labels and other interactive controls. Leave the existing field and form untouched.

```liquid
<prestockit-picker
  product-area=".product-panel"
  variant-selector='select[name="id"]'
  product-id="{{ product.id }}"
  handle="{{ product.handle | escape }}"
  lang="{{ request.locale.iso_code | escape }}"
></prestockit-picker>
```

Use the current section’s product for both product attributes. Do not provide `variant-id`, `plan-id` or `ship-date` here. Use the [cart line example](card.md#check-an-existing-cart-line) for an existing cart item. Style the link with `prestockit-picker::part(link)`.

## Choose the selectors

| Attribute | Accepted examples | Rule |
| --- | --- | --- |
| `product-area` | `#MainProduct`, `.product-panel`, `[data-product-panel]` | Match exactly one ancestor around this product and its form. Separate sibling panels may reuse a class or data attribute. |
| `variant-selector` | `#VariantId`, `.size-picker`, `[data-current-size]`, `select[name="id"]`, `input[name="id"]` | Match the Shopify variant field inside that area. Every selected control must have `name="id"`. |

Use a single ID, class or lowercase data attribute name. IDs must be unique on the page. Selectors with spaces, lists, pseudo-classes, arbitrary attribute values or nested selectors are rejected. Use fixed theme configuration. Never build selectors from buyer input.

Supported sources include a single-select dropdown with explicit option values, one hidden variant input or a radio group in one form with one checked size. Pass the decimal Shopify variant ID as the selected value. For swatches that update a hidden variant input, target that input. Color names, size labels and option positions cannot identify a variant.

One area can contain one display and one source. If desktop and mobile controls submit separate IDs, wrap each form and display separately. A missing or disabled selection, a duplicate field, a conflicting display or a form outside the area leaves the display empty. Keep the ordinary product link available when the offer cannot be verified.

## Follow theme changes

The component follows input and change events, form resets, hidden input value attributes and section replacements. If a script sets a dropdown’s `value` or radio’s `checked` property silently, call `refresh()` immediately. The browser does not emit an input event for these assignments. Also refresh after in-place market changes once the storefront route is current.

```js
const picker = document.querySelector("#MainProduct prestockit-picker");
if (picker) await picker.refresh();
```

A refresh clears previous terms and returns true only when the selected variant has a current, visible offer. The card repeats its own availability checks and expires on the same schedule as a standalone card. Removing the element stops its listeners and timers. The component has no enrollment or cart-write action and provides no launch approval. Test on an unpublished theme with two sizes, a missing selection and a duplicate field before relying on the display.

Run `node --test storefront-sdk/picker.test.mjs storefront-card.test.mjs` from the application directory for synthetic storefront checks.
