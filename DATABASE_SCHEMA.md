# Database Schema (design, not yet migrations)

Section 8 lists changes for offline-first; section 9 lists changes from the architecture review.

## 1. Conventions
- `id uuid` keys (UUIDv7, generated on the device for offline-created records); `version` on mutable rows for merge checks; `organization_id` on every tenant table; `created_at/by`, `updated_at` on mutable tables.
- Child foreign keys are composite `(organization_id, x_id)`, so a row cannot point into another organization.
- Money `numeric(14,2)`; unit cost `numeric(14,4)`; quantity `numeric(14,3)`; tax rate `numeric(5,2)`. No floats. Authoritative arithmetic happens in SQL; the client previews in integer paise.
- Time is `timestamptz`; business dates use the shop's time zone.
- Master data is archived (`archived_at`), not deleted.

## 2. Changes from the suggested table list
| Suggested | Design | Why |
|---|---|---|
| floors, walls, blocks, shelves | one `locations` tree + `location_types` | Hierarchy must be configurable |
| product_variants optional | every product has a hidden default variant; named variants are optional | One stock key, simple entry |
| cost columns on products | separate cost tables | RLS filters rows, not columns |
| returns | sales returns and purchase returns | Different money and stock effects |

## 3. Tables
**Tenancy and access**
- `organizations` (name, settings)
- `shops` (code, name, address, gstin, state_code, timezone, allow_stock_shortfall)
- `profiles` (id = auth user)
- `memberships` (user, organization, status)
- `roles`, `permissions`, `role_permissions`, `user_roles` (user, role, shop or all shops, discount and approval limits)

**Devices and sync**
- `devices` (org, shop, name, series_code, auth_user_id, secret_hash, status active / retired / lost, last_seen_at, last_cursor, last_cost_cursor, clock_skew, app_version, schema_version, pending_count, resync_required)
- `device_users` (device, user, enrolled_at, revoked_at)
- `sync_operation_costs` (op_id, cost_payload): restricted
- `sync_operations` (op_id PK, org, shop, device, device_seq, type, type_version, actor, submitted_by, payload, payload_hash, status, result, server_seq, supersedes, occurred_at, recorded_at)
- `sync_conflicts` (op_id, reason_code, message, device_view, server_view, status, resolution, resolved_by, resolved_at, note)
- `org_sync_state` (org, change_seq, epoch): the row every write locks
- `change_log` (org, change_seq, shop, entity, entity_id, action): drives pull, including deletions

`shops` also gets `primary_device_id` and `allow_stock_shortfall`.

**Locations**
- `location_types` (name, rank): defaults Floor, Wall, Block, Shelf
- `locations` (shop_id, parent_id, type_id, code, name, description, kind, holds_stock, capacity, sort_order, path, archived_at)
  - `kind` says **where**: storage, receiving, transit. Damage or expiry is never a location kind.
  - Each shop gets a Receiving location automatically.
- **Stock condition** says **what state**: `sellable`, `damaged`, `expired`, `quarantined` (fixed enum).

**Catalogue**
- `categories` (parent_id, gives subcategories), `brands`, `units` (name, decimals allowed)
- `tax_categories` (name, hsn_code), `tax_rates` (category, rate, components, valid_from, valid_to): rates are data, never code
- `shop_tax_profiles` (shop, registration: unconfirmed / unregistered / composition / regular, gstin, state_code, default price mode inclusive or exclusive, valid_from). Default: **unconfirmed**, which disables tax-invoice output
- `products` (name, description, category, brand, unit, tax_category, hsn_code, track_batch, track_expiry, track_serial)
- `product_variants` (product_id, is_default, sku, attributes jsonb, selling_price, mrp, price_includes_tax). SKU is generated if blank.
- `product_barcodes` (variant_id, barcode)
- `shop_variant_settings` (shop, variant, min_stock, max_stock, reorder_qty, default_location)
- `batches` (variant, batch_no, expiry_date, mrp); expiry_date is required by `batch.create` / `batch.update` when the product tracks expiry dates (migration 24, D64), and may be empty on older rows
- `serial_numbers` (variant, serial, status, location)

**Stock**
- `stock_documents` (type, shop, status draft/pending/posted/reversed, reference, reason, reason_code, approved_by, op_id). Type `write_off` with `reason_code` damaged / expired / other is the dedicated write-off of damaged or expired stock (D47); `reason` holds its optional note
- `inventory_transactions` (document_id, variant, batch, serial, qty > 0, from_location, from_condition, to_location, to_condition, type, user, created_at). **Append only.** No cost columns.
  - Stock in has only `to`; stock out has only `from`; transfer has both. A condition change may keep the same location.
  - `txn_type` `write_off` leaves from `damaged` or `expired` only (D47).
- Business dates: `app.business_date(timestamptz)` = the date in Asia/Kolkata (D50). Reports group by it; returns by their own time (D48). Top products = sold in the period minus returned in the period.
- `inventory_balances` (location, variant, batch, condition, qty >= 0): a cache maintained by posting functions
- `stock_discrepancies` (op_id, sale_item, variant, location, qty_short, status open / partly_resolved / resolved, detected_at)
- `discrepancy_resolutions` (discrepancy, qty, method, inbound_txn, outbound_txn, user, note). Append only.
- `reconciliation_runs`, `reconciliation_findings` (kind, expected, actual, status, resolver)
- `shop_variant_stock` (shop, variant, on_hand): lock row for concurrency
- `variant_costs` (shop, variant, avg_cost, last_cost): restricted
- `inventory_transaction_costs` (transaction, unit_cost, provisional): restricted
- `cost_adjustments` (reference, old, new, reason): restricted, append only
- `stock_reservations` (shop, variant, qty, source, expires_at, status)
- `stock_counts`, `stock_count_lines` (expected, counted, variance)

**Purchasing**
- `suppliers` (contacts, address, gstin, lead_time_days)
- `supplier_products` (supplier, variant, supplier_sku, price): restricted
- `purchase_orders`, `purchase_order_items` (ordered, received qty)
- `goods_receipts`, `goods_receipt_items`
- `purchase_invoices`, `purchase_returns`, `purchase_return_items`
- `supplier_payments`, `supplier_payment_allocations`

**Sales**
- `customers` (contacts, gstin, credit_limit)
- `sales` (shop, document_no, customer, status, totals, op_id)
- `sale_items` (variant, batch, qty, price, discount, taxable value, price mode, tax rate and amounts, hsn: all snapshots)
- `sale_item_costs` (unit_cost, provisional): restricted
- `payment_methods`, `sale_payments` (includes refunds)
- `sales_returns`, `sales_return_items` (links to original sale item, restock or damaged)
- `document_series` (shop, device, document_type, financial_year, prefix, last_seen_no): numbers are issued by the device
- `sales` and `sales_returns` also keep `device_id`, `occurred_at`, `document_no`, tax profile snapshot

**Support**
- `expense_categories`, `expenses`
- `attachments`, `audit_logs` (actor, action, entity, before, after, at): append only
- Notifications (migration 20, D57, D58): `notifications` (shop rows, or organization rows with `shop_id` null; unique per organization, shop, kind and `subject_key`; `audience` permission; optional `recipient_user_id`; `episode`, `raised_at`, `resolved_at`; `link` to the record; `data`, with `money` only for financial audiences), `cost_notifications` (same shape, cost channel only, audience cost.view), `notification_states` (per user: `read_episode`, `dismissed_episode`), `notification_settings` (per shop, or organization-wide with `shop_id` null: `enabled`, `threshold`). Read-only to users through policies built on `app.perm_scopes()` (once per query, D54); written only by the scan and by `notification.mark` / `notification.settings_set`. Kinds and audiences: out of stock and low stock → stock.move; reorder suggestion and overdue order → po.create; supplier payment due → cost.view (organization); overdue customer credit → finance.view (organization); damaged/expired/written-off stock and open discrepancies → stock.adjust; order waiting for approval → po.approve; refused operation → conflict.resolve and the person who recorded it; device with unsent work not syncing → device.manage; daily summary of the previous business day → org.manage (owner). Scheduling (migration 21, D59): `app.notification_scans` (last scan per shop and per organization), `app.notification_scan_runs` (run log), pg_cron job `notifications-scan`
- Item history (migration 22, D60): `report_item_history(shop, variant, limit)` returns ledger rows newest business event first, ordered by `stock_documents.occurred_at`, `sync_operations.server_seq`, `inventory_transactions.id`; each row carries `entry_no`, `occurred_at`, `created_at` (server), `server_seq`, `user_id`/`user_name`, and running `total_before/after`, `from_before/after`, `to_before/after` (location + condition, batches together). Needs `report.view` in the shop. No table changed.
- Browser errors (migration 23, D61): `client_errors` (organization, shop, device, person if an active member, kind `error`/`unhandledrejection`/`render`, fingerprint, message ≤ 500, stack ≤ 4,000, path ≤ 200 without query, build, user agent, India `day`, `first_at`, `last_at`, `count`; unique per device, fingerprint and day). Read: `device.manage` in the shop (permission sets, D54). Write: only `report_client_errors` (device secret), 50 per call, 200 rows per device per day, 90-day retention.

## 4. Main relationships
```mermaid
erDiagram
  organizations ||--o{ shops : has
  shops ||--o{ locations : contains
  locations ||--o{ locations : parent_of
  products ||--|{ product_variants : has
  product_variants ||--o{ inventory_transactions : moves
  locations ||--o{ inventory_balances : holds
  stock_documents ||--|{ inventory_transactions : contains
  suppliers ||--o{ purchase_orders : receives
  purchase_orders ||--o{ goods_receipts : fulfilled_by
  sales ||--|{ sale_items : contains
  sales ||--o{ sale_payments : paid_by
  customers ||--o{ sales : makes
```

## 5. Constraints and indexes
- Unique: `(organization_id, lower(sku))`, `(organization_id, barcode)`, `(shop_id, parent_id, code)` for locations (nulls not distinct), `(shop_id, document_type, financial_year, document_no)`, `sync_operations(op_id)`, `(device_id, device_seq)`.
- Index `change_log (organization_id, change_seq)`.
- `inventory_balances` unique `(location_id, variant_id, batch_id, condition)` with nulls not distinct; `check (qty >= 0)`.
- One default variant per product (partial unique index).
- Indexes: ledger by `(shop, variant, created_at)` and `(document_id)`; balances by `(variant)` and `(location)`; sales by `(shop, created_at)`; batches by `(expiry_date)`; trigram index on product name; path index on locations; every foreign key used by joins or RLS.

## 6. Integrity rules
- Ledger and audit: UPDATE and DELETE revoked and blocked by trigger. Corrections are reversing rows.
- Balances are never negative. A sale that exceeds stock posts what exists and records the rest in `stock_discrepancies`. For every sale line: quantity sold = ledger outflow + discrepancy quantity (less resolutions already posted as outflow).
- Available stock = `sellable` condition in `storage` locations, minus reservations.
- Locations holding stock in any condition cannot be archived.
- Locations: cannot be archived while any balance under them is non-zero; cannot be hard-deleted once referenced; cannot be moved under their own descendant.
- Damaged customer returns (D49): `sales_return_items.cost_reversed` (true = sellable return, cost of goods put back; false = cost stays a loss; null = recorded before migration 16, put back when restocked). A damaged return enters stock at ledger cost 0. `stock_pool_costs` (location, variant, condition ≠ sellable; restricted to `cost.view`) holds the average carrying cost of a damaged/expired/quarantined pool that differs from the shop average; `app.post_move` takes it for every movement out, re-averages it on every movement in, removes it when the pool empties and re-weights the shop average when such stock is made sellable. Every change writes `cost_adjustments` (reference `pool:<location>:<condition> txn:<ledger id>`). Receipt costing averages only stock at the shop average. `report_profit` returns `damagedReturns`; `report_stock_valuation` values pooled stock at its pool cost (`has_cost`, `pooled_qty`).
- Supplier recovery (D51): `purchase_return_items.recovery` marks lines that left a pool carried below average; they add nothing to `purchase_return_costs`. `supplier_return_credits` (restricted, append-only; id, supplier, return, amount > 0, credit_date, reference, created_by, op_id, occurred_at) holds each credit the supplier confirmed (`cost.supplier_credit`, partial credits allowed; credit_date defaults to the business date of the operation). `report_profit.inventoryRecovery` = credits by credit_date (in estimated net profit, not revenue); the carrying value of recovery lines counts with `writeOffs` on the return's date. `report_dues` subtracts credits.
- Mixed damaged stock (D53): a supplier return from a pool that holds zero-value customer returns and shop-damaged units moves the units out at the pool cost (`inventory_transaction_costs`, not provisional); `report_profit` counts that carrying value with the write-offs on the return's business date, and `report_stock_valuation` drops it the same day. Credits stay in `supplier_return_credits` (recovery on `credit_date`).
- Cost: moving weighted average per shop and variant (Q4). Sale cost is copied to `sale_item_costs`, so later purchases do not rewrite past profit.
- Inter-shop transfer: dispatch to `transit`, then receive. Shortfalls become adjustments.
- Document numbers: allocated on the device in the same local transaction as the sale; unique on the server; a voided number is kept, never reused.
- Every posted row records the `op_id` that created it.
- Cost and profit follow server processing order; offline figures are estimates.
- Device bill series: unique in the whole business, not only in a shop (D66, migration 26).
- Batch-tracked products (D65, migration 25): returned goods keep the batch they were sold from; stock from before tracking can be given a batch.
- Reconciliation job: recompute balances from the ledger and report any difference. It never silently overwrites. An approved correction is recomputed from the ledger when it is applied, and a new check replaces older open findings (D67, migration 27).

## 7. RLS model
- Helpers in a non-exposed schema: `is_member(org)`, `has_permission(shop, code)`.
- Read: member of the organization, plus shop scope for shop data.
- Restricted tables: additionally require `cost.view`. The full list of cost paths is in section 9.
- All business writes: `apply_operation` only. Administration (users, roles, devices): permission-checked server functions, online.
- `sync_pull` filters by organization, shop and permission, including cost data.
- `security definer` functions set an empty `search_path`, check `auth.uid()` themselves, and are not executable by anonymous users.
- Views use `security_invoker = true` so they cannot bypass RLS.
- Read policies are written as sets evaluated once per query (migration 18, 2026-12-14): `organization_id in (select app.member_orgs())`, `organization_id in (select app.perm_orgs('code'))`, and for shop data `org in app.perm_orgs_all_shops(code)` or (no shop and `org in app.perm_orgs(code)`) or `(org, shop) in app.perm_shops(code)`. These match `app.is_member` / `app.has_perm` exactly. Do not write `(select app.is_member(t.organization_id))` in a policy: it refers to the row, so Postgres runs the function for every row scanned (8.5 s for 14,744 audit rows). `public.rls_policy_check()` (service role only, migration 19) lists any policy that does; `tests/db/rls_performance.test.ts` requires it to be empty.

## 8. Changes for offline-first
| Change | Reason |
|---|---|
| Six device and sync tables | Idempotency, conflicts, cursors |
| Client-generated UUIDv7 | Offline records must reference each other |
| `stock_documents.idempotency_key` and `sales.idempotency_key` replaced by `op_id` | One mechanism for every operation |
| `invoice_sequences` replaced by `document_series` | A server counter cannot be used offline |
| `tax_classes` renamed `tax_categories`; shop tax profile added | GST status unconfirmed |
| Catalogue writes moved from table policies to `apply_operation` | One write path |

No business table from the first draft was removed. Local Dexie stores are listed in OFFLINE_FIRST_DESIGN.md.

## 9. Changes from the architecture review
| Change | Decision |
|---|---|
| Default variant hidden; SKU optional on entry | D5 |
| Stock condition column; `damaged` location kind removed | D6 |
| Cost moved off ledger rows; restricted cost tables and cost operation payloads | D7 |
| `stock_discrepancies` and resolutions; balances never negative | D14 |
| Reconciliation, device status and version columns | Item 7 |
| Tax registration `unconfirmed` | D18 |

**Cost must be restricted on every path,** not only the cost tables: purchase orders, receipts, invoices, returns and supplier payments (amount columns in restricted companion tables), `supplier_products`, `sync_operations` payloads and results, `sync_conflicts` device and server views, `audit_logs` before/after values, `change_log` pulls, RPC responses, CSV exports, and supplier invoice attachments. Profit and valuation views require `cost.view`.
