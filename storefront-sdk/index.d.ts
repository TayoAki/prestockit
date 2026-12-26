export type ErrorCode =
  | "invalid_input"
  | "confirmation_required"
  | "busy"
  | "unavailable"
  | "rate_limited"
  | "alert_unavailable"
  | "write_unconfirmed";
export class StorefrontError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode);
}
export type Badge = {
  productId: string;
  coverage: "all" | "some";
  /** Maximum display window starting on return. */
  validForMs: number;
};
export type PurchaseOption = { variantId: string } & (
  | { mode: "alert" | "native" | "unmanaged" | "blocked" }
  | {
      mode: "preorder";
      sellingPlanId: string;
      expectedShipDate: string;
      validForMs: number;
    }
);
export function productBadges(productIds: readonly string[]): Promise<Badge[]>;
export function purchaseOptions(
  variantIds: readonly string[],
): Promise<PurchaseOption[]>;
export function canRequestAlert(variantId: string): Promise<boolean>;
export function requestRestock(input: {
  variantId: string;
  email: string;
  locale?: "en" | "fr" | "es";
  confirmed: true;
  previousReceipt?: string;
}): Promise<{ readonly receipt: string }>;
export function withdrawRestock(input: {
  receipt: string;
  confirmed: true;
}): Promise<void>;
