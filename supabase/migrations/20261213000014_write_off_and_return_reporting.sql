-- Approved business rules (DECISIONS D47, D48):
--  * Dedicated write-off of damaged or expired stock (stock.write_off). It reuses the single movement primitive
--    (app.post_move: row lock, sufficiency check, ledger row, balance, cost snapshot in one transaction), so the ledger,
--    balances, valuation and profit treat it like every other movement. Sellable stock cannot be written off here.
--  * Top products is period-based: sales made in the period minus returns made in the period, each on its own business
--    date. A later return no longer changes an earlier period's figures.
-- Additive only: one nullable column, one widened check, one new operation, two report functions redefined.

alter table public.stock_documents add column reason_code text
  check (reason_code is null or reason_code in ('damaged','expired','other'));
alter table public.stock_documents drop constraint stock_documents_type_check;
alter table public.stock_documents add constraint stock_documents_type_check check (type in ('stock_in','stock_out','transfer',
  'adjustment','condition','count','sale','sale_return','receipt','purchase_return','discrepancy','reconciliation','write_off'));

-- stock.write_off { documentId, reasonCode: damaged|expired|other, note?, lines: [{variantId, batchId, locationId, condition: damaged|expired, qty}] }
-- Same approval rule as other stock removals (stock.adjust, or a named approver). All lines or none.
create function app.op_stock_write_off(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid; v_code text := v_p->>'reasonCode';
        v_note text := nullif(btrim(coalesce(v_p->>'note', '')), '');
begin
  perform app.require_adjust_approval(p_ctx);
  if v_code is null or v_code not in ('damaged','expired','other') then
    perform app.fail('rejected:invalid_payload', 'Choose a reason: damaged, expired or other'); end if;
  if length(v_note) > 500 then perform app.fail('rejected:invalid_payload', 'Note is too long'); end if;
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'write_off', null, v_note);
  update public.stock_documents set reason_code = v_code where id = v_doc;
  for l in select jsonb_array_elements(v_p->'lines') loop
    if coalesce(l->>'condition', '') not in ('damaged','expired') then
      perform app.fail('rejected:invalid_payload',
        'Only damaged or expired stock is written off here. Sellable stock leaves through Stock out.'); end if;
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    perform app.validate_variant(v_org, v_var, v_batch, false);
    perform app.validate_location(v_org, v_shop, v_loc);
    perform app.post_move(p_ctx, v_doc, 'write_off', v_var, v_batch, app.req_qty(l, 'qty'),
                          v_loc, (l->>'condition')::public.stock_condition, null, null);
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;
revoke execute on function app.op_stock_write_off(jsonb) from public, anon, authenticated;

insert into app.op_types (type, perm, is_stock, is_cost, is_sale) values ('stock.write_off', 'stock.move', true, false, false);

-- Profit: write-offs of damaged or expired stock count with the other stock losses, on the document's business date (D43).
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
    where t.shop_id = p_shop and t.txn_type in ('stock_out','write_off','adjust_out','adjust_in','count_loss','count_gain')
      and (d.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  return jsonb_build_object('revenue', v_rev - v_ret, 'cogs', round(v_cogs - v_ret_cogs, 2),
    'grossProfit', round(v_rev - v_ret - v_cogs + v_ret_cogs, 2), 'provisionalCostLines', v_provisional,
    'expenses', case when v_net then v_exp end, 'writeOffs', case when v_net then round(v_wo, 2) end,
    'estimatedNetProfit', case when v_net then round(v_rev - v_ret - v_cogs + v_ret_cogs - v_exp - v_wo, 2) end);
end $$;

-- Top products for a period: what was sold in the period, less what customers returned in the period (each by its own
-- business date in Asia/Kolkata). Revenue is before tax, as in Sales by day. A product returned in a period with no
-- sales shows a negative figure. Past periods do not change when a later return is made.
create or replace function public.report_top_products(p_shop uuid, p_from date, p_to date, p_limit int default 20) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'report.view');
  return coalesce((select jsonb_agg(x order by x.revenue desc, x.name) from (
    select m.variant_id, max(m.name) as name, sum(m.sold) sold_qty, sum(m.returned) returned_qty,
           sum(m.sold) - sum(m.returned) qty, sum(m.rev) revenue
    from (
      select si.variant_id, si.name, si.qty sold, 0::numeric returned, si.taxable_value rev
        from public.sale_items si join public.sales s on s.id = si.sale_id
        where s.shop_id = p_shop and (s.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to
      union all
      select si.variant_id, si.name, 0::numeric, ri.qty, -(ri.amount - ri.tax_amount)
        from public.sales_return_items ri join public.sales_returns sr on sr.id = ri.return_id
        join public.sale_items si on si.id = ri.sale_item_id
        where sr.shop_id = p_shop and (sr.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to
    ) m group by m.variant_id order by 6 desc nulls last, 2 limit least(p_limit, 200)) x), '[]'::jsonb);
end $$;
