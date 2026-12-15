/** Fixed, precached routes. Record ids go in the query string so offline-created records open without a server. */
export const OFFLINE_ROUTES = [
  "/", "/sell", "/sales", "/sales/view", "/stock", "/stock/move", "/stock/count", "/stock/write-off", "/stock/discrepancies", "/stock/history", "/stock/reservations", "/stock/reservations/view", "/alerts",
  "/locations", "/locations/view", "/locations/labels", "/products", "/products/view", "/products/edit", "/products/import",
  "/purchases", "/purchases/view", "/purchases/edit", "/purchases/receive", "/suppliers", "/suppliers/view",
  "/customers", "/customers/view", "/money", "/reports", "/sync", "/notifications", "/settings", "/settings/vault", "/settings/security", "/scan", "/recovery",
  "/setup", "/admin", "/admin/users", "/admin/devices", "/admin/review", "/admin/import", "/admin/reconcile",
] as const;
