-- Migration 18: read policies check membership and permissions once per query, not once per row.
--
-- Problem (found 2026-12-14): every read policy was written as
--   (select app.is_member(t.organization_id))  or  (select app.has_perm(t.organization_id, ..., 'code'))
-- The sub-select refers to the row, so Postgres runs the security-definer function for every row it scans
-- (14,744 calls and 8.5 s for one owner reading audit_logs; the 8 s statement timeout is exceeded).
-- A single shop reaches the same row counts in normal use.
--
-- Fix: the same rules expressed as sets that do not depend on the row, so Postgres evaluates each set once
-- per query and checks rows against it:
--   is_member(org)               <=>  org in app.member_orgs()
--   has_perm(org, null, code)    <=>  org in app.perm_orgs(code)
--   has_perm(org, shop, code)    <=>  org in app.perm_orgs_all_shops(code)
--                                     or (shop is null and org in app.perm_orgs(code))
--                                     or (org, shop) in app.perm_shops(code)
-- (app.user_has_perm: a role grants the code when its shop is null, or the row has no shop, or the shops match.)
-- Each function returns only the signed-in user's own organizations. No rule, role or table changes;
-- app.is_member / app.has_perm stay for operations and reports. Generated from the live policy text so
-- every policy keeps its exact structure; tests/db/rls_performance.test.ts checks none uses the old form.

create function app.member_orgs() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.organization_id from public.memberships m where m.user_id = auth.uid() and m.status = 'active';
$$;

create function app.perm_orgs(p_code text) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select distinct ur.organization_id
  from public.user_roles ur
  join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
  join public.role_permissions rp on rp.role_id = ur.role_id
  where ur.user_id = auth.uid() and rp.permission_code = p_code;
$$;

create function app.perm_orgs_all_shops(p_code text) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select distinct ur.organization_id
  from public.user_roles ur
  join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
  join public.role_permissions rp on rp.role_id = ur.role_id
  where ur.user_id = auth.uid() and rp.permission_code = p_code and ur.shop_id is null;
$$;

create function app.perm_shops(p_code text) returns table (organization_id uuid, shop_id uuid)
language sql stable security definer set search_path = '' as $$
  select distinct ur.organization_id, ur.shop_id
  from public.user_roles ur
  join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
  join public.role_permissions rp on rp.role_id = ur.role_id
  where ur.user_id = auth.uid() and rp.permission_code = p_code and ur.shop_id is not null;
$$;

revoke all on function app.member_orgs(), app.perm_orgs(text), app.perm_orgs_all_shops(text), app.perm_shops(text) from public, anon;
grant execute on function app.member_orgs(), app.perm_orgs(text), app.perm_orgs_all_shops(text), app.perm_shops(text) to authenticated;

alter policy audit_read on public.audit_logs using (
  ((audit_logs.organization_id IN ( SELECT app.perm_orgs('audit.view') AS perm_orgs)) AND ((NOT restricted) OR (audit_logs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)))));
alter policy batches_read on public.batches using (
  (batches.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy brands_read on public.brands using (
  (brands.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy categories_read on public.categories using (
  (categories.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy cost_adjustments_read on public.cost_adjustments using (
  (cost_adjustments.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy customer_payments_read on public.customer_payments using (
  (customer_payments.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy customers_read on public.customers using (
  (customers.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy device_users_read on public.device_users using (
  (device_users.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy devices_read on public.devices using (
  (devices.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy discrepancy_resolutions_read on public.discrepancy_resolutions using (
  (discrepancy_resolutions.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy document_series_read on public.document_series using (
  (document_series.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy expense_categories_read on public.expense_categories using (
  (expense_categories.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy expenses_read on public.expenses using (
  ((expenses.organization_id IN ( SELECT app.perm_orgs_all_shops('finance.view') AS perm_orgs_all_shops)) OR ((expenses.shop_id IS NULL) AND (expenses.organization_id IN ( SELECT app.perm_orgs('finance.view') AS perm_orgs))) OR ((expenses.organization_id, expenses.shop_id) IN ( SELECT s.organization_id, s.shop_id FROM app.perm_shops('finance.view') s))));
alter policy goods_receipt_items_read on public.goods_receipt_items using (
  (goods_receipt_items.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy goods_receipts_read on public.goods_receipts using (
  (goods_receipts.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy inventory_balances_read on public.inventory_balances using (
  (inventory_balances.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy inventory_transaction_costs_read on public.inventory_transaction_costs using (
  (inventory_transaction_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy inventory_transactions_read on public.inventory_transactions using (
  (inventory_transactions.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy location_types_read on public.location_types using (
  (location_types.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy locations_read on public.locations using (
  (locations.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy membership_read on public.memberships using (
  (memberships.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy org_read on public.organizations using (
  (organizations.id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy product_barcodes_read on public.product_barcodes using (
  (product_barcodes.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy product_variants_read on public.product_variants using (
  (product_variants.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy products_read on public.products using (
  (products.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy purchase_invoices_read on public.purchase_invoices using (
  (purchase_invoices.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy purchase_order_item_costs_read on public.purchase_order_item_costs using (
  (purchase_order_item_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy purchase_order_items_read on public.purchase_order_items using (
  (purchase_order_items.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy purchase_orders_read on public.purchase_orders using (
  (purchase_orders.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy purchase_return_costs_read on public.purchase_return_costs using (
  (purchase_return_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy purchase_return_items_read on public.purchase_return_items using (
  (purchase_return_items.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy purchase_returns_read on public.purchase_returns using (
  (purchase_returns.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy reconciliation_findings_read on public.reconciliation_findings using (
  (reconciliation_findings.organization_id IN ( SELECT app.perm_orgs('stock.adjust') AS perm_orgs)));
alter policy reconciliation_runs_read on public.reconciliation_runs using (
  (reconciliation_runs.organization_id IN ( SELECT app.perm_orgs('stock.adjust') AS perm_orgs)));
alter policy role_perm_read on public.role_permissions using (
  (role_permissions.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy role_read on public.roles using (
  (roles.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sale_item_costs_read on public.sale_item_costs using (
  (sale_item_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy sale_items_read on public.sale_items using (
  (sale_items.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sale_payments_read on public.sale_payments using (
  (sale_payments.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sales_read on public.sales using (
  (sales.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sales_return_items_read on public.sales_return_items using (
  (sales_return_items.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sales_returns_read on public.sales_returns using (
  (sales_returns.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy shop_tax_profiles_read on public.shop_tax_profiles using (
  (shop_tax_profiles.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy shop_variant_settings_read on public.shop_variant_settings using (
  (shop_variant_settings.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy shop_variant_stock_read on public.shop_variant_stock using (
  (shop_variant_stock.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy shop_read on public.shops using (
  (shops.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_count_lines_read on public.stock_count_lines using (
  (stock_count_lines.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_counts_read on public.stock_counts using (
  (stock_counts.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_discrepancies_read on public.stock_discrepancies using (
  (stock_discrepancies.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_documents_read on public.stock_documents using (
  (stock_documents.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_pool_costs_read on public.stock_pool_costs using (
  (stock_pool_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy stock_reservation_events_read on public.stock_reservation_events using (
  (stock_reservation_events.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy stock_reservations_read on public.stock_reservations using (
  (stock_reservations.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy supplier_payment_allocations_read on public.supplier_payment_allocations using (
  (supplier_payment_allocations.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy supplier_payments_read on public.supplier_payments using (
  (supplier_payments.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy supplier_products_read on public.supplier_products using (
  (supplier_products.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy supplier_return_credits_read on public.supplier_return_credits using (
  (supplier_return_credits.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));
alter policy suppliers_read on public.suppliers using (
  (suppliers.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy sync_conflicts_read on public.sync_conflicts using (
  ((sync_conflicts.organization_id IN ( SELECT app.member_orgs() AS member_orgs)) AND ((NOT restricted) OR ((sync_conflicts.organization_id IN ( SELECT app.perm_orgs_all_shops('cost.view') AS perm_orgs_all_shops)) OR ((sync_conflicts.shop_id IS NULL) AND (sync_conflicts.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs))) OR ((sync_conflicts.organization_id, sync_conflicts.shop_id) IN ( SELECT s.organization_id, s.shop_id FROM app.perm_shops('cost.view') s)))) AND (((sync_conflicts.organization_id IN ( SELECT app.perm_orgs_all_shops('conflict.resolve') AS perm_orgs_all_shops)) OR ((sync_conflicts.shop_id IS NULL) AND (sync_conflicts.organization_id IN ( SELECT app.perm_orgs('conflict.resolve') AS perm_orgs))) OR ((sync_conflicts.organization_id, sync_conflicts.shop_id) IN ( SELECT s.organization_id, s.shop_id FROM app.perm_shops('conflict.resolve') s))) OR (actor_user_id = ( SELECT auth.uid() AS uid)))));
alter policy sync_ops_read on public.sync_operations using (
  (((sync_operations.organization_id IN ( SELECT app.perm_orgs_all_shops('conflict.resolve') AS perm_orgs_all_shops)) OR ((sync_operations.shop_id IS NULL) AND (sync_operations.organization_id IN ( SELECT app.perm_orgs('conflict.resolve') AS perm_orgs))) OR ((sync_operations.organization_id, sync_operations.shop_id) IN ( SELECT s.organization_id, s.shop_id FROM app.perm_shops('conflict.resolve') s))) AND ((NOT is_cost) OR ((sync_operations.organization_id IN ( SELECT app.perm_orgs_all_shops('cost.view') AS perm_orgs_all_shops)) OR ((sync_operations.shop_id IS NULL) AND (sync_operations.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs))) OR ((sync_operations.organization_id, sync_operations.shop_id) IN ( SELECT s.organization_id, s.shop_id FROM app.perm_shops('cost.view') s))))));
alter policy tax_categories_read on public.tax_categories using (
  (tax_categories.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy tax_rates_read on public.tax_rates using (
  (tax_rates.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy units_read on public.units using (
  (units.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy user_role_read on public.user_roles using (
  (user_roles.organization_id IN ( SELECT app.member_orgs() AS member_orgs)));
alter policy variant_costs_read on public.variant_costs using (
  (variant_costs.organization_id IN ( SELECT app.perm_orgs('cost.view') AS perm_orgs)));

-- Guard: no read policy in public may still call the per-row form.
do $$
declare v text;
begin
  select string_agg(tablename || '.' || policyname, ', ') into v from pg_policies
  where schemaname = 'public' and (coalesce(qual, '') ~ 'app\.(is_member|has_perm|user_has_perm)\(' or coalesce(with_check, '') ~ 'app\.(is_member|has_perm|user_has_perm)\(');
  if v is not null then raise exception 'policies still check permissions per row: %', v; end if;
end $$;
