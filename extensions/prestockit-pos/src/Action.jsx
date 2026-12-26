/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { Flow } from "./Flow.jsx";

// Opened from a product's detail screen: the variant is already known.
export default function action() {
  render(
    <s-page heading={shopify.i18n.translate("name")}>
      <s-scroll-box>
        <Flow api={shopify} variant={shopify.product.variantId} />
      </s-scroll-box>
    </s-page>,
    document.body,
  );
}
