-- Smart Shop OS: server reports (authoritative; device reports are labelled estimates),
-- storage policies and the final function privilege lockdown.

create function app.shop_org(p_shop uuid) returns uuid language sql stable security definer set search_path = '' as $$
  select organization_id from public.shops where id = p_shop;
$$;

-- Sales by day. Revenue = completed sales excluding tax, minus returns (PRD section 6).
create function public.report_sales_daily(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'report.view');
  return coalesce((select jsonb_agg(x order by x.day) from (
    select d.day as day,
      coalesce(s.bills, 0) bills, coalesce(s.gross, 0) gross_sales, coalesce(s.taxable, 0) - coalesce(r.taxable, 0) revenue,
      coalesce(s.tax, 0) - coalesce(r.tax, 0) tax, coalesce(r.refunds, 0) refunds, coalesce(s.discount, 0) discounts
    from generate_series(p_from, p_to, interval '1 day') g(day0)
    cross join lateral (select g.day0::date as day) d
    left join (select (occurred_at at time zone 'Asia/Kolkata')::date as day, count(*) bills, sum(grand_total) gross,
                      sum(taxable_total) taxable, sum(tax_total) tax, sum(discount_total) discount
               from public.sales where shop_id = p_shop group by 1) s on s.day = d.day
    left join (select (sr.occurred_at at time zone 'Asia/Kolkata')::date as day, sum(ri.amount - ri.tax_amount) taxable,
                      sum(ri.tax_amount) tax, sum(ri.amount) refunds
               from public.sales_returns sr join public.sales_return_items ri on ri.return_id = sr.id
               where sr.shop_id = p_shop group by 1) r on r.day = d.day) x), '[]'::jsonb);
end $$;

create function public.report_top_products(p_shop uuid, p_from date, p_to date, p_limit int default 20) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'report.view');
  return coalesce((select jsonb_agg(x) from (
    select si.variant_id, max(si.name) as name, sum(si.qty - si.qty_returned) qty,
           sum(round(si.taxable_value * (si.qty - si.qty_returned) / si.qty, 2)) revenue
    from public.sale_items si join public.sales s on s.id = si.sale_id
    where s.shop_id = p_shop and (s.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to
    group by si.variant_id order by 4 desc nulls last limit least(p_limit, 200)) x), '[]'::jsonb);
end $$;

-- Profit and loss. Cost permission required; estimated net profit also needs finance.profit.
create function public.report_profit(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop); v_rev numeric; v_ret numeric; v_cogs numeric; v_ret_cogs numeric;
        v_exp numeric; v_wo numeric; v_provisional int; v_net boolean;
begin
  perform app.require_perm(v_org, p_shop, 'cost.view');
  perform app.require_perm(v_org, p_shop, 'finance.view');
  v_net := app.has_perm(v_org, p_shop, 'finance.profit');
  select coalesce(sum(taxable_total), 0) into v_rev from public.sales
    where shop_id = p_shop and (occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(ri.amount - ri.tax_amount), 0),
         coalesce(sum(ri.qty * c.unit_cost) filter (where ri.restock <> 'none'), 0)
    into v_ret, v_ret_cogs
    from public.sales_returns sr join public.sales_return_items ri on ri.return_id = sr.id
    left join public.sale_item_costs c on c.id = ri.sale_item_id
    where sr.shop_id = p_shop and (sr.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(si.qty * c.unit_cost), 0), count(*) filter (where c.provisional) into v_cogs, v_provisional
    from public.sale_items si join public.sales s on s.id = si.sale_id join public.sale_item_costs c on c.id = si.id
    where s.shop_id = p_shop and (s.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(amount), 0) into v_exp from public.expenses where shop_id = p_shop and expense_date between p_from and p_to;
  select coalesce(sum(case when t.from_location_id is not null then t.qty else -t.qty end * c.unit_cost), 0) into v_wo
    from public.inventory_transactions t join public.inventory_transaction_costs c on c.transaction_id = t.id
    where t.shop_id = p_shop and t.txn_type in ('stock_out','adjust_out','adjust_in','count_loss','count_gain')
      and (t.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  return jsonb_build_object('revenue', v_rev - v_ret, 'cogs', round(v_cogs - v_ret_cogs, 2),
    'grossProfit', round(v_rev - v_ret - v_cogs + v_ret_cogs, 2), 'provisionalCostLines', v_provisional,
    'expenses', case when v_net then v_exp end, 'writeOffs', case when v_net then round(v_wo, 2) end,
    'estimatedNetProfit', case when v_net then round(v_rev - v_ret - v_cogs + v_ret_cogs - v_exp - v_wo, 2) end);
end $$;

create function public.report_cash_flow(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop); v_in numeric; v_refund numeric; v_cust numeric; v_exp numeric; v_sup numeric;
begin
  perform app.require_perm(v_org, p_shop, 'finance.view');
  select coalesce(sum(amount) filter (where kind = 'payment' and method <> 'credit'), 0),
         coalesce(sum(amount) filter (where kind = 'refund' and method <> 'credit'), 0)
    into v_in, v_refund from public.sale_payments
    where shop_id = p_shop and (occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(amount), 0) into v_cust from public.customer_payments
    where shop_id = p_shop and (occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(amount), 0) into v_exp from public.expenses where shop_id = p_shop and expense_date between p_from and p_to;
  v_sup := case when app.has_perm(v_org, p_shop, 'cost.view') then
    (select coalesce(sum(amount), 0) from public.supplier_payments where shop_id = p_shop and paid_at between p_from and p_to) end;
  return jsonb_build_object('salesReceived', v_in, 'refundsPaid', v_refund, 'customerDuesReceived', v_cust,
    'expensesPaid', v_exp, 'supplierPayments', v_sup,
    'net', case when v_sup is null then null else v_in - v_refund + v_cust - v_exp - v_sup end);
end $$;

create function public.report_stock_valuation(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'cost.view');
  return coalesce((select jsonb_agg(x) from (
    select b.variant_id, b.condition, sum(b.qty) qty, coalesce(max(c.avg_cost), 0) avg_cost,
           round(sum(b.qty) * coalesce(max(c.avg_cost), 0), 2) value
    from public.inventory_balances b left join public.variant_costs c on c.shop_id = b.shop_id and c.variant_id = b.variant_id
    where b.shop_id = p_shop and b.qty > 0 group by b.variant_id, b.condition) x), '[]'::jsonb);
end $$;

create function public.report_dues(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_perm(p_org, null, 'finance.view');
  return jsonb_build_object(
    'customers', coalesce((select jsonb_agg(x) from (
       select c.id, c.name, c.phone, c.credit_limit, app.customer_due(c.id) due from public.customers c
       where c.organization_id = p_org and app.customer_due(c.id) <> 0 order by 5 desc) x), '[]'::jsonb),
    'suppliers', case when app.has_perm(p_org, null, 'cost.view') then coalesce((select jsonb_agg(x) from (
       select s.id, s.name,
         coalesce((select sum(amount) from public.purchase_invoices where supplier_id = s.id), 0)
         - coalesce((select sum(amount) from public.supplier_payments where supplier_id = s.id), 0)
         - coalesce((select sum(amount) from public.purchase_return_costs where supplier_id = s.id), 0) due
       from public.suppliers s where s.organization_id = p_org) x where x.due <> 0), '[]'::jsonb) end);
end $$;

create function public.report_staff_activity(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'audit.view');
  return coalesce((select jsonb_agg(x) from (
    select o.actor_user_id, p.full_name, o.type, o.status, count(*) n
    from public.sync_operations o left join public.profiles p on p.id = o.actor_user_id
    where o.shop_id = p_shop and (o.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to
    group by 1, 2, 3, 4 order by 5 desc) x), '[]'::jsonb);
end $$;

-- item history (ledger) for one variant, online
create function public.report_item_history(p_shop uuid, p_variant uuid, p_limit int default 200) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'report.view');
  return coalesce((select jsonb_agg(x) from (
    select t.created_at, t.txn_type, t.qty, t.from_location_id, t.from_condition, t.to_location_id, t.to_condition,
           t.batch_id, d.reference, d.reason, p.full_name as user_name, t.discrepancy_id
    from public.inventory_transactions t join public.stock_documents d on d.id = t.document_id
    left join public.profiles p on p.id = t.user_id
    where t.shop_id = p_shop and t.variant_id = p_variant order by t.created_at desc limit least(p_limit, 1000)) x), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------
-- Storage: private bucket, paths "<organization_id>/<variant or product id>/<file>"
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

create policy product_images_read on storage.objects for select to authenticated
  using (bucket_id = 'product-images' and app.is_member(((storage.foldername(name))[1])::uuid));
create policy product_images_write on storage.objects for insert to authenticated
  with check (bucket_id = 'product-images' and app.has_perm(((storage.foldername(name))[1])::uuid, null, 'catalogue.edit'));

-- ---------------------------------------------------------------------------
-- Function privileges: deny by default, then grant what clients may call
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon, authenticated;
revoke execute on all functions in schema app from public, anon, authenticated;
grant execute on function app.is_member(uuid), app.has_perm(uuid, uuid, text), app.user_has_perm(uuid, uuid, uuid, text)
  to authenticated;
grant execute on function
  public.apply_operation(jsonb, text), public.sync_pull(uuid, text, bigint, int, jsonb, boolean), public.sync_ping(uuid, text),
  public.device_status(uuid, text), public.create_organization(text, text, text), public.create_shop(uuid, text, text, text),
  public.update_shop_settings(uuid, jsonb), public.update_org_settings(uuid, jsonb), public.can_manage_users(uuid),
  public.add_member(uuid, text, uuid, uuid), public.set_user_role(uuid, uuid, uuid, uuid, numeric, numeric),
  public.remove_user_role(uuid), public.set_member_status(uuid, uuid, text), public.set_role_permissions(uuid, text[]),
  public.register_device(uuid, text), public.enroll_on_device(uuid, text), public.unenroll_device_user(uuid, uuid),
  public.revoke_device(uuid, text, text), public.set_primary_device(uuid, uuid), public.review_operation(uuid, text, text),
  public.rotate_epoch(uuid), public.run_reconciliation(uuid), public.approve_reconciliation_fix(uuid, text),
  public.report_sales_daily(uuid, date, date), public.report_top_products(uuid, date, date, int),
  public.report_profit(uuid, date, date), public.report_cash_flow(uuid, date, date), public.report_stock_valuation(uuid),
  public.report_dues(uuid), public.report_staff_activity(uuid, date, date), public.report_item_history(uuid, uuid, int)
to authenticated;
-- only the server route holding the secret key links a device identity
grant execute on function public.link_device_identity(uuid, uuid) to service_role;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges in schema app revoke execute on functions from public, anon, authenticated;

-- service role (server routes, scheduled jobs, tests): full table access; append-only triggers still apply
grant all on all tables in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;

-- exposes the sale arithmetic to the service role only, so tests can prove the client mirrors it exactly
create function public.calc_line_amounts(p_qty numeric, p_price numeric, p_discount numeric, p_rate numeric, p_mode text)
returns table (gross numeric, taxable numeric, tax numeric, total numeric)
language sql immutable set search_path = '' as $$ select * from app.line_amounts(p_qty, p_price, p_discount, p_rate, p_mode); $$;
revoke execute on function public.calc_line_amounts(numeric, numeric, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.calc_line_amounts(numeric, numeric, numeric, numeric, text) to service_role;
grant usage on schema app to service_role;
grant execute on function app.line_amounts(numeric, numeric, numeric, numeric, text) to service_role;
