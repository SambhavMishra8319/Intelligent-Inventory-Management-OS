/** Stock conditions: the values of the server enum public.stock_condition (checked by tests/db/conditions.test.ts). */
export const STOCK_CONDITIONS = ["sellable", "damaged", "expired", "quarantined"] as const;
export type StockCondition = (typeof STOCK_CONDITIONS)[number];
/** Conditions a dedicated write-off takes (D47). Sellable stock leaves through Stock out. */
export const WRITE_OFF_CONDITIONS = ["damaged", "expired"] as const;
export const WRITE_OFF_REASONS = [{ value: "damaged", label: "Damaged" }, { value: "expired", label: "Expired" }, { value: "other", label: "Other" }] as const;
export type WriteOffReason = (typeof WRITE_OFF_REASONS)[number]["value"];
