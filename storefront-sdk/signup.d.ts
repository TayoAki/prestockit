export type RestockApiErrorCode =
  | "server_only"
  | "invalid_input"
  | "confirmation_required"
  | "unauthorized"
  | "forbidden"
  | "alert_unavailable"
  | "rate_limited"
  | "unavailable"
  | "write_unconfirmed";
export class RestockApiError extends Error {
  readonly code: RestockApiErrorCode;
  constructor(code: RestockApiErrorCode);
}
export interface RestockClientOptions {
  /** The base URL shown beside the key in the PreStockIt admin. Ends in /f/public-api/v1. */
  readonly apiUrl: string;
  /** A secret key. Read it from server configuration, never from a request. */
  readonly apiKey: string;
  /** Optional transport with the fetch signature. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}
export interface VariantState {
  readonly variantId: string;
  readonly productId: string | null;
  readonly mode: "preorder" | "alert" | "native" | "blocked" | "unmanaged";
  readonly offer: {
    readonly sellingPlanId: string;
    /** ISO calendar date. */
    readonly expectedShipDate: string;
    /** ISO timestamp of a scheduled cutoff, or null. */
    readonly endsAt: string | null;
  } | null;
  readonly waitlist: {
    /** The merchant allows signups for this variant and email delivery is set up. */
    readonly enabled: boolean;
    /** A signup would be accepted now (the variant is sold out). */
    readonly open: boolean;
    readonly count: number;
  };
}
export interface RestockRequest {
  /** Decimal ID or a ProductVariant GID. */
  readonly variantId: string;
  readonly email: string;
  /**
   * The buyer's language tag, for example "en", "de" or "pt-BR". A language
   * the shop's emails do not have falls back to the shop's default.
   */
  readonly locale?: string;
  /** Must be true: the buyer submitted your signup form in this request. */
  readonly confirmed: true;
  /** A receipt this buyer already holds for the same variant and address. */
  readonly previousReceipt?: string;
}
export interface RestockClient {
  variantStates(variantIds: readonly string[]): Promise<VariantState[]>;
  /**
   * Neither property is enumerable, so the result stays out of JSON and logs.
   * confirmationPending is true when the store uses double opt-in: the buyer
   * was sent a confirmation email and the receipt withdraws nothing.
   */
  requestRestock(input: RestockRequest): Promise<{
    readonly receipt: string;
    readonly confirmationPending: boolean;
  }>;
  withdrawRestock(input: { readonly receipt: string }): Promise<void>;
}
/** Throws RestockApiError("server_only") in a browser. */
export function createRestockClient(
  options: RestockClientOptions,
): RestockClient;
