import "./card.js";

/** Optional read-only connection between a Shopify variant field and a product card. */
export class PreStockItPicker extends HTMLElement {
  /** Read the current field and clear old terms. True only for a newly verified, visible offer. */
  refresh(): Promise<boolean>;
}
declare global {
  interface HTMLElementTagNameMap {
    "prestockit-picker": PreStockItPicker;
  }
}
