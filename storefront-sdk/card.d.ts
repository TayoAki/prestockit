/** Optional read-only Online Store product and cart display. Import once to register. */
export class PreStockItCard extends HTMLElement {
  /** Immediately clear old terms. True only if a visible, current offer was rendered. */
  refresh(): Promise<boolean>;
}
declare global {
  interface HTMLElementTagNameMap {
    "prestockit-card": PreStockItCard;
  }
}
