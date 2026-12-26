/** Hydrogen 2026-10 Storefront client, or a server-side transport with the same result shape. */
export interface DisplayClient {
  readonly apiUrl: string;
  readonly locale: { readonly country: string };
  graphql(
    query: string,
    options: {
      variables: { variantId: string; country: string };
      signal: AbortSignal;
    },
  ): Promise<unknown>;
}
export interface DisplaySelection {
  readonly shopId: string;
  readonly productId: string;
  readonly variantId: string;
  readonly country: string;
  readonly currencyCode: string;
}
/** Server-trusted evidence of an active, authorized PreStockIt offer.
 * No browser, URL, cart or Storefront field can provide this verification. */
export interface VerifiedPreorderBinding extends DisplaySelection {
  readonly shopDomain: string;
  readonly sellingPlanId: string;
  readonly mode: "preorder";
  /** ISO calendar date from PreStockIt. */
  readonly expectedShipDate: string;
  /** UTC epoch milliseconds. The window is at most 30 seconds. */
  readonly verifiedAt: number;
  readonly expiresAt: number;
}
export interface HeadlessPreorder {
  readonly mode: "preorder";
  readonly productId: string;
  readonly variantId: string;
  readonly country: string;
  readonly checkoutCharge: {
    readonly amount: string;
    readonly currencyCode: string;
  };
  readonly expectedShipDate: string;
  readonly expiresAt: number;
}
/** A short-lived display summary only. Returns null when verification cannot be completed. */
export function readHeadlessPreorder(
  client: DisplayClient,
  selected: DisplaySelection,
  verified: VerifiedPreorderBinding | null | undefined,
): Promise<HeadlessPreorder | null>;
