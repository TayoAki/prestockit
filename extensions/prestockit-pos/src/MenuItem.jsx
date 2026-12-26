/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";

export default function menuItem() {
  render(
    <s-button onClick={() => shopify.action.presentModal()}>
      {shopify.i18n.translate("menu")}
    </s-button>,
    document.body,
  );
}
