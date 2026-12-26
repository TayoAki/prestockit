# PreStockIt custom theme card

Use this optional element on a development store to show **current** preorder terms for one selected variant. The card shows the product and variant, preorder coverage, full upfront payment and an estimated ship date. Its only action is a link to the same storefront’s product page with that variant selected. It never edits a cart, intercepts a purchase, reserves stock or guarantees availability.

## Add to a custom theme

Check the [SDK setup](README.md) first. The storefront must use HTTPS and PreStockIt must own the default `/apps/stock-options` proxy. Import the component once in your existing browser build and include the resulting script on the relevant Online Store pages. The source module resolves `./index.js` beside it. Bundle the two together when using Shopify’s versioned asset URLs. The app does not install this component automatically.

```js
import "./storefront-sdk/card.js";
```

In a product snippet where `product` is the current product, render the element outside links, buttons and other interactive controls. Pass the variant the buyer actually sees, including on sold-out products. Keep your normal product title, link and purchase disclosures in place if the card cannot render.

```liquid
{% assign choice = product.selected_or_first_available_variant %}
{% if choice %}
  <prestockit-card
    product-id="{{ product.id }}"
    variant-id="{{ choice.id }}"
    handle="{{ product.handle | escape }}"
    lang="{{ request.locale.iso_code | escape }}"
  ></prestockit-card>
{% endif %}
```

When a picker changes, set `variant-id` to the new decimal ID string, or remove it if there is no selection. Update all relevant attributes together when a theme reuses a card. Each change clears stale terms immediately. For a market change that keeps the same attributes, call `await card.refresh()` after the store updates its locale routes. It returns true only if a verified offer rendered. English, French and Spanish use the primary language subtag. Omit `lang` to inherit the nearest language at refresh. Other languages fall back to English. Use `prestockit-card::part(link)` for theme-specific contrast and focus styling.

## Check an existing cart line

Inside a `for item in cart.items` loop, gate the component on the actual [Shopify line item](https://shopify.dev/docs/api/liquid/objects/line_item) and both PreStockIt properties. Preserve Shopify’s native order details. Redraw this snippet after every cart change so the attributes reflect the current line.

```liquid
{% assign line_plan = item.selling_plan_allocation.selling_plan.id | append: '' %}
{% assign line_date = item.properties['Expected shipment'] %}
{% if line_plan != blank and item.properties['_preorder_plan'] == line_plan and line_date != blank %}
  <prestockit-card
    product-id="{{ item.product.id }}"
    variant-id="{{ item.variant.id }}"
    handle="{{ item.product.handle | escape }}"
    plan-id="{{ line_plan | escape }}"
    ship-date="{{ line_date | escape }}"
    lang="{{ request.locale.iso_code | escape }}"
  ></prestockit-card>
{% endif %}
```

Both guard attributes must match the current offer. A mismatch, missing selection, expired offer or failed lookup leaves the card empty. This only compares the supplied display values with current terms. The browser cannot authenticate line properties, validate checkout or attest to a past purchase. Keep the existing Cart review and native Shopify protections. Do not use this element for buyer receipts or order status. Shopify provides [separate customer account extensions](https://shopify.dev/docs/apps/build/customer-accounts/inline-extensions) for that surface.

## How the check works

Visible cards batch same-turn SDK requests in groups of up to 25. The card requires a positive product badge, active variant terms and a matching available variant with the same selling plan in the [Ajax Product API](https://shopify.dev/docs/api/ajax/reference/product). Only eligible selections fetch product JSON. Each batch shares one fetch per eligible product URL. Shopify limits product responses to 250 variants, so selections omitted by Shopify remain blank. Use [Shopify’s locale root](https://shopify.dev/docs/api/ajax) with standard language or language-region paths. Handles may contain letters, numbers, underscores and hyphens and must start with a letter or number.

The earlier SDK deadline wins, with a maximum of 30 seconds. Visible offers with more than 20 seconds remaining renew after 20 seconds. A failed or late refresh clears the display. The component pauses in hidden tabs and where supported when offscreen. It keeps no persistent cache. An empty card can retry on the next selection, visibility change or explicit refresh. For large collection grids that only need badges, prefer the existing theme extension to avoid product JSON requests.
