-- Profit report: write-offs and stock corrections are dated by when they happened (the stock document's business time,
-- as sales, returns and expenses already are), not by when the server received them. An offline write-off synced the next
-- day belongs to the day it was made (DATABASE_SCHEMA "business dates use the shop's time zone"; D43). Nothing else changes.

create or replace function public.report_profit(p_shop uuid, p_from date, p_to date) returns jsonb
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
    join public.stock_documents d on d.id = t.document_id
    where t.shop_id = p_shop and t.txn_type in ('stock_out','adjust_out','adjust_in','count_loss','count_gain')
      and (d.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  return jsonb_build_object('revenue', v_rev - v_ret, 'cogs', round(v_cogs - v_ret_cogs, 2),
    'grossProfit', round(v_rev - v_ret - v_cogs + v_ret_cogs, 2), 'provisionalCostLines', v_provisional,
    'expenses', case when v_net then v_exp end, 'writeOffs', case when v_net then round(v_wo, 2) end,
    'estimatedNetProfit', case when v_net then round(v_rev - v_ret - v_cogs + v_ret_cogs - v_exp - v_wo, 2) end);
end $$;
