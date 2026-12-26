/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";

export default function tile() {
  render(
    <s-tile
      heading={shopify.i18n.translate("tile.heading")}
      subheading={shopify.i18n.translate("tile.subheading")}
      onClick={() => shopify.action.presentModal()}
    />,
    document.body,
  );
}
