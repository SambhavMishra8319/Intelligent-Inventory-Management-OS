-- Smart Shop OS: a damaged customer return does not reverse the cost of goods (D49, approved 2026-12-14 with Q14).
--
-- The cost of a damaged returned unit stays in the cost of goods sold of its return's day, so the unit is carried in stock at
-- zero value; a later write-off of it costs nothing and the loss is counted once. Damaged, expired and quarantined stock at
-- a location that holds such zero-value units keeps its own average carrying cost (pool average, Q14 option a); everything
-- else keeps the product's shop average, exactly as before. A repaired unit made sellable again joins the shop average at
-- its pool cost (zero for returned units). Sellable returns and the refund are unchanged.
--
-- Nothing already recorded is rewritten: returns made before this migration keep their old treatment (cost reversed when
-- restocked) and their units stay at the shop average.

-- 1. The cost treatment of each return line. Null for lines recorded before D49: reversed when restocked (the old rule).
alter table public.sales_return_items add column cost_reversed boolean;
comment on column public.sales_return_items.cost_reversed is
  'D49: true when the line put the cost of goods back (sellable return); false when the cost stays a loss (damaged or not '
  'restocked). Null for lines recorded before D49, which reversed the cost when restocked.';

-- 2. Carrying cost of a non-sellable stock pool that differs from the shop average (restricted, D7).
create table public.stock_pool_costs (
  location_id uuid not null references public.locations(id),
  variant_id uuid not null,
  condition public.stock_condition not null check (condition <> 'sellable'),
  organization_id uuid not null,
  shop_id uuid not null,
  unit_cost numeric(14,4) not null check (unit_cost >= 0),
  updated_at timestamptz not null default now(),
  primary key (location_id, variant_id, condition)
);
comment on table public.stock_pool_costs is
  'D49 pool average: carrying cost per unit of damaged, expired or quarantined stock of one product at one location, '
  'kept only while the pool holds zero-value customer returns. Pools without a row are carried at the shop average.';
alter table public.stock_pool_costs enable row level security;
create policy stock_pool_costs_read on public.stock_pool_costs for select to authenticated
  using ((select app.has_perm(organization_id, null, 'cost.view')));
grant select on public.stock_pool_costs to authenticated;

create function app.pool_qty(p_loc uuid, p_variant uuid, p_cond public.stock_condition) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(qty), 0) from public.inventory_balances
  where location_id = p_loc and variant_id = p_variant and condition = p_cond;
$$;

-- units of a product in the shop that are carried at a pool cost rather than the shop average
create function app.pooled_qty(p_shop uuid, p_variant uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(b.qty), 0) from public.inventory_balances b
  join public.stock_pool_costs p on p.location_id = b.location_id and p.variant_id = b.variant_id and p.condition = b.condition
  where b.shop_id = p_shop and b.variant_id = p_variant;
$$;
revoke execute on function app.pool_qty(uuid, uuid, public.stock_condition), app.pooled_qty(uuid, uuid)
  from public, anon, authenticated;

-- 3. The single movement primitive, now cost-aware. Balances, on-hand and the reserved-stock guard are unchanged
-- (migration 10). p_unit_cost is given only for a damaged customer return (zero).
drop function app.post_move(jsonb, uuid, text, uuid, uuid, numeric, uuid, public.stock_condition, uuid, public.stock_condition, uuid, uuid);
create function app.post_move(p_ctx jsonb, p_doc uuid, p_type text, p_variant uuid, p_batch uuid, p_qty numeric,
                              p_from uuid, p_from_cond public.stock_condition, p_to uuid, p_to_cond public.stock_condition,
                              p_discrepancy uuid default null, p_ref_item uuid default null, p_unit_cost numeric default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid; v_have numeric; v_id uuid;
        v_cost numeric; v_name text; v_res numeric; v_left numeric;
        v_avg numeric; v_src numeric; v_dst numeric; v_old numeric; v_new numeric; v_general numeric;
        v_actor uuid := (p_ctx->>'actor')::uuid; v_op uuid := (p_ctx->>'opId')::uuid;
begin
  if p_from is not null then
    perform 1 from public.inventory_balances where location_id = p_from and variant_id = p_variant
      and batch_id is not distinct from p_batch and condition = p_from_cond for update;
    v_have := app.balance_qty(p_from, p_variant, p_batch, p_from_cond);
    if v_have < p_qty then
      select p.name || coalesce(' ' || pv.name, '') into v_name from public.product_variants pv
        join public.products p on p.id = pv.product_id where pv.id = p_variant;
      perform app.fail('conflict:insufficient_stock',
        format('%s of %s from %s was not applied. The server has %s there (%s). Your entry is saved.',
               p_qty, v_name, (select name from public.locations where id = p_from), v_have, p_from_cond),
        jsonb_build_object('variantId', p_variant, 'locationId', p_from, 'condition', p_from_cond,
                           'batchId', p_batch, 'serverQty', v_have, 'requested', p_qty));
    end if;
    perform app.bump_balance(v_org, v_shop, p_from, p_variant, p_batch, p_from_cond, -p_qty);
    perform app.bump_on_hand(v_org, v_shop, p_variant, -p_qty);
    if p_from_cond = 'sellable' and coalesce(p_ctx->>'type', '') not in
         ('sale.complete', 'stock.count', 'stock.adjust', 'stock.condition', 'discrepancy.resolve') then
      v_res := app.reserved_qty(p_from, p_variant);
      v_left := app.sellable_qty(p_from, p_variant);
      if v_res > 0 and v_left < v_res and (p_to is null or p_to <> p_from) then
        select p.name || coalesce(' ' || pv.name, '') into v_name from public.product_variants pv
          join public.products p on p.id = pv.product_id where pv.id = p_variant;
        perform app.fail('conflict:reserved_stock',
          format('%s of %s at %s is reserved for customers; only %s can be moved. Release or change the reservation first. Your entry is saved.',
                 v_res, v_name, (select name from public.locations where id = p_from), greatest(v_left + p_qty - v_res, 0)),
          jsonb_build_object('variantId', p_variant, 'locationId', p_from, 'reserved', v_res,
                             'movable', greatest(v_left + p_qty - v_res, 0), 'requested', p_qty));
      end if;
    end if;
  end if;
  if p_to is not null then
    perform app.bump_balance(v_org, v_shop, p_to, p_variant, p_batch, p_to_cond, p_qty);
    perform app.bump_on_hand(v_org, v_shop, p_variant, p_qty);
  end if;
  insert into public.inventory_transactions (organization_id, shop_id, document_id, variant_id, batch_id, qty,
    from_location_id, from_condition, to_location_id, to_condition, txn_type, user_id, op_id, discrepancy_id, ref_item_id)
  values (v_org, v_shop, p_doc, p_variant, p_batch, p_qty, p_from, p_from_cond, p_to, p_to_cond, p_type,
          v_actor, v_op, p_discrepancy, p_ref_item)
  returning id into v_id;

  -- Cost (D49). The product's on-hand row is locked by bump_on_hand above, so pool costs of this product change one
  -- movement at a time. Units leave a pool at its carrying cost; units arrive at the cost they left with.
  v_avg := coalesce(app.current_avg_cost(v_shop, p_variant), 0);
  if p_from is not null and p_from_cond <> 'sellable' then
    select unit_cost into v_src from public.stock_pool_costs
      where location_id = p_from and variant_id = p_variant and condition = p_from_cond for update;
  end if;
  if p_to is not null and p_to_cond <> 'sellable' then
    select unit_cost into v_dst from public.stock_pool_costs
      where location_id = p_to and variant_id = p_variant and condition = p_to_cond for update;
  end if;
  v_cost := coalesce(p_unit_cost, v_src, case when p_from is null then v_dst end, v_avg);
  insert into public.inventory_transaction_costs (transaction_id, organization_id, unit_cost, provisional)
  values (v_id, v_org, v_cost, p_unit_cost is null and v_src is null);

  -- a pool that is now empty goes back to the shop average
  if v_src is not null and app.pool_qty(p_from, p_variant, p_from_cond) = 0 then
    delete from public.stock_pool_costs where location_id = p_from and variant_id = p_variant and condition = p_from_cond;
    insert into public.cost_adjustments (organization_id, shop_id, variant_id, reference, old_cost, new_cost, reason, user_id, op_id)
    values (v_org, v_shop, p_variant, format('pool:%s:%s txn:%s', p_from, p_from_cond, v_id), v_src, v_avg,
            'pool emptied; carried at shop average again', v_actor, v_op);
  end if;

  if p_to is not null and p_to_cond <> 'sellable' and (v_dst is not null or v_cost <> v_avg) then
    -- arriving at a damaged, expired or quarantined pool: pool average of what was there and what arrives
    v_old := app.pool_qty(p_to, p_variant, p_to_cond) - p_qty;
    v_new := round((v_old * coalesce(v_dst, v_avg) + p_qty * v_cost) / (v_old + p_qty), 4);
    if v_new is distinct from v_dst then
      insert into public.stock_pool_costs (location_id, variant_id, condition, organization_id, shop_id, unit_cost)
      values (p_to, p_variant, p_to_cond, v_org, v_shop, v_new)
      on conflict (location_id, variant_id, condition) do update set unit_cost = excluded.unit_cost, updated_at = now();
      insert into public.cost_adjustments (organization_id, shop_id, variant_id, reference, old_cost, new_cost, reason, user_id, op_id)
      values (v_org, v_shop, p_variant, format('pool:%s:%s txn:%s', p_to, p_to_cond, v_id), coalesce(v_dst, v_avg), v_new,
              case when p_unit_cost is not null then 'damaged customer return carried at zero (cost of goods not reversed)'
                   else 'pool average' end, v_actor, v_op);
    end if;
  elsif p_to is not null and p_to_cond = 'sellable' and v_cost <> v_avg then
    -- a repaired unit joins sellable stock at its carrying cost: the shop average is re-weighted
    v_general := greatest((select on_hand from public.shop_variant_stock where shop_id = v_shop and variant_id = p_variant)
                          - app.pooled_qty(v_shop, p_variant) - p_qty, 0);
    v_new := round((v_general * v_avg + p_qty * v_cost) / (v_general + p_qty), 4);
    update public.variant_costs set avg_cost = v_new, updated_at = now() where shop_id = v_shop and variant_id = p_variant;
    insert into public.cost_adjustments (organization_id, shop_id, variant_id, reference, old_cost, new_cost, reason, user_id, op_id)
    values (v_org, v_shop, p_variant, format('pool:%s:%s txn:%s', p_from, p_from_cond, v_id), v_avg, v_new,
            'repaired stock made sellable at its carrying cost', v_actor, v_op);
    perform app.log_change(v_org, v_shop, 'variant_costs', c.id) from public.variant_costs c
      where c.shop_id = v_shop and c.variant_id = p_variant;
  end if;
  return v_id;
end $$;
revoke execute on function app.post_move(jsonb, uuid, text, uuid, uuid, numeric, uuid, public.stock_condition, uuid,
  public.stock_condition, uuid, uuid, numeric) from public, anon, authenticated;

-- 4. Receipt costing averages only the units carried at the shop average (pooled units keep their own cost).
create or replace function app.apply_cost_receipt(p_ctx jsonb, p_variant uuid, p_qty numeric, p_unit_cost numeric, p_ref text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_on_hand numeric; v_old numeric; v_prev numeric; v_part numeric; v_new numeric; v_id uuid;
begin
  select on_hand into v_on_hand from public.shop_variant_stock where shop_id = v_shop and variant_id = p_variant;
  v_old := app.current_avg_cost(v_shop, p_variant);
  v_on_hand := greatest(coalesce(v_on_hand, 0) - app.pooled_qty(v_shop, p_variant), 0);
  v_part := least(p_qty, v_on_hand);                 -- units of this receipt still in stock
  v_prev := greatest(v_on_hand - p_qty, 0);           -- other units, valued at the old average
  if v_old is null or v_prev + v_part = 0 then v_new := p_unit_cost;
  else v_new := round((coalesce(v_old, 0) * v_prev + p_unit_cost * v_part) / (v_prev + v_part), 4);
  end if;
  insert into public.variant_costs (organization_id, shop_id, variant_id, avg_cost, last_cost)
  values (v_org, v_shop, p_variant, v_new, p_unit_cost)
  on conflict (shop_id, variant_id) do update set avg_cost = v_new, last_cost = p_unit_cost, updated_at = now()
  returning id into v_id;
  insert into public.cost_adjustments (organization_id, shop_id, variant_id, reference, old_cost, new_cost, reason, user_id, op_id)
  values (v_org, v_shop, p_variant, p_ref, v_old, v_new, 'receipt cost', (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  perform app.log_change(v_org, v_shop, 'variant_costs', v_id);
end $$;

-- 5. sale.return: damaged lines come in at zero cost and keep their cost of goods; the refund is computed as before.
create or replace function app.op_sale_return(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'returnId'); v_sale public.sales%rowtype; v_doc uuid; l jsonb;
        v_item public.sale_items%rowtype; v_qty numeric; v_amount numeric; v_tax numeric; v_total numeric := 0;
        v_loc uuid; v_rid uuid; v_actor uuid := (p_ctx->>'actor')::uuid; v_pay uuid; v_method text := v_p->>'refundMethod';
        v_restock text;
begin
  if not (app.user_has_perm(v_actor, v_org, v_shop, 'sale.return')
          or app.user_has_perm(nullif(p_ctx->>'approver', '')::uuid, v_org, v_shop, 'sale.return')
          or coalesce((p_ctx->>'override')::boolean, false)) then
    perform app.fail('conflict:approval_required', 'A return needs a Manager''s approval. Your entry is saved.');
  end if;
  select * into v_sale from public.sales where id = app.req_uuid(v_p, 'saleId') and organization_id = v_org;
  if not found then perform app.fail('conflict:invalid_reference', 'The original sale is not on the server yet'); end if;
  if v_method not in ('cash','upi','card','credit') then perform app.fail('rejected:invalid_payload', 'Invalid refund method'); end if;
  if v_method = 'credit' and v_sale.customer_id is null then
    perform app.fail('rejected:invalid_payload', 'Credit refunds need a customer on the sale'); end if;
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'sale_return', v_p->>'documentNo', app.req_text(v_p, 'reason', 300));
  begin
    insert into public.sales_returns (id, organization_id, shop_id, sale_id, device_id, document_no, reason, refund_total,
      refund_method, document_id, approved_by, created_by, op_id, occurred_at)
    values (v_id, v_org, v_shop, v_sale.id, (p_ctx->>'deviceId')::uuid, app.req_text(v_p, 'documentNo', 20), v_p->>'reason', 0,
      v_method, v_doc, nullif(p_ctx->>'approver', '')::uuid, v_actor, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  exception when unique_violation then perform app.fail('conflict:duplicate_number', 'Return number already used');
  end;
  for l in select jsonb_array_elements(v_p->'lines') loop
    select * into v_item from public.sale_items where id = app.req_uuid(l, 'saleItemId') and sale_id = v_sale.id for update;
    if not found then perform app.fail('rejected:invalid_reference', 'Line is not part of this sale'); end if;
    v_qty := app.req_qty(l, 'qty');
    if v_item.qty_returned + v_qty > v_item.qty then
      perform app.fail('conflict:return_exceeds_sold', format('Return of %s %s exceeds what remains of the sale (%s). A refund may already be paid; a Manager must review.',
                         v_qty, v_item.name, v_item.qty - v_item.qty_returned),
                       jsonb_build_object('saleItemId', v_item.id, 'sold', v_item.qty, 'returned', v_item.qty_returned));
    end if;
    v_restock := coalesce(l->>'restock', 'sellable');
    if v_restock not in ('sellable','damaged','none') then perform app.fail('rejected:invalid_payload', 'Invalid restock'); end if;
    v_amount := round(v_item.line_total * v_qty / v_item.qty, 2);
    v_tax := round(v_item.tax_amount * v_qty / v_item.qty, 2);
    v_total := v_total + v_amount;
    v_loc := app.opt_uuid(l, 'locationId');
    insert into public.sales_return_items (organization_id, shop_id, return_id, sale_item_id, qty, restock, location_id, amount,
                                           tax_amount, cost_reversed)
    values (v_org, v_shop, v_id, v_item.id, v_qty, v_restock, v_loc, v_amount, v_tax, v_restock = 'sellable') returning id into v_rid;
    update public.sale_items set qty_returned = qty_returned + v_qty where id = v_item.id;
    if v_restock in ('sellable','damaged') then
      if v_loc is null then perform app.fail('rejected:invalid_payload', 'Choose where the returned goods go'); end if;
      perform app.validate_location(v_org, v_shop, v_loc);
      perform app.post_move(p_ctx, v_doc, 'sale_return', v_item.variant_id, v_item.batch_id, v_qty, null, null, v_loc,
                            v_restock::public.stock_condition, null, v_rid, case when v_restock = 'damaged' then 0 end);
    end if;
    perform app.log_change(v_org, v_shop, 'sale_items', v_item.id);
    perform app.log_change(v_org, v_shop, 'sales_return_items', v_rid);
  end loop;
  if (v_p->>'refundTotal')::numeric is distinct from v_total then
    perform app.fail('conflict:refund_mismatch', 'The refund does not match the returned lines (' || v_total || ').',
                     jsonb_build_object('serverRefund', v_total));
  end if;
  update public.sales_returns set refund_total = v_total where id = v_id;
  insert into public.sale_payments (organization_id, shop_id, sale_id, return_id, kind, method, amount, occurred_at)
  values (v_org, v_shop, v_sale.id, v_id, 'refund', v_method, v_total, (p_ctx->>'occurredAt')::timestamptz) returning id into v_pay;
  perform app.log_change(v_org, v_shop, 'sale_payments', v_pay);
  perform app.log_change(v_org, v_shop, 'sales_returns', v_id);
  return jsonb_build_object('returnId', v_id, 'refundTotal', v_total);
end $$;

-- 6. Profit: a return puts the cost of goods back only when its line says so (legacy lines: when restocked).
-- damagedReturns shows separately how much of the cost of goods is damaged customer returns kept as a loss.
create or replace function public.report_profit(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop); v_rev numeric; v_ret numeric; v_cogs numeric; v_ret_cogs numeric;
        v_exp numeric; v_wo numeric; v_provisional int; v_net boolean; v_dmg numeric;
begin
  perform app.require_perm(v_org, p_shop, 'cost.view');
  perform app.require_perm(v_org, p_shop, 'finance.view');
  v_net := app.has_perm(v_org, p_shop, 'finance.profit');
  select coalesce(sum(taxable_total), 0) into v_rev from public.sales
    where shop_id = p_shop and (occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(ri.amount - ri.tax_amount), 0),
         coalesce(sum(ri.qty * c.unit_cost) filter (where coalesce(ri.cost_reversed, ri.restock <> 'none')), 0),
         coalesce(sum(ri.qty * c.unit_cost) filter (where ri.cost_reversed = false and ri.restock = 'damaged'), 0)
    into v_ret, v_ret_cogs, v_dmg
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
    'damagedReturns', round(v_dmg, 2),
    'expenses', case when v_net then v_exp end, 'writeOffs', case when v_net then round(v_wo, 2) end,
    'estimatedNetProfit', case when v_net then round(v_rev - v_ret - v_cogs + v_ret_cogs - v_exp - v_wo, 2) end);
end $$;

-- 7. Stock value: pooled units at their pool cost, the rest at the shop average.
create or replace function public.report_stock_valuation(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'cost.view');
  return coalesce((select jsonb_agg(x) from (
    select u.variant_id, u.condition, sum(u.qty) qty, round(sum(u.qty * u.cost) / sum(u.qty), 4) avg_cost,
           round(sum(u.qty * u.cost), 2) value, bool_and(u.has_cost) has_cost, sum(u.qty) filter (where u.pooled) pooled_qty
    from (
      select b.variant_id, b.condition, b.qty, coalesce(p.unit_cost, c.avg_cost, 0) cost,
             (p.unit_cost is not null or c.avg_cost is not null) has_cost, p.unit_cost is not null pooled
      from public.inventory_balances b
      left join public.variant_costs c on c.shop_id = b.shop_id and c.variant_id = b.variant_id
      left join public.stock_pool_costs p on p.location_id = b.location_id and p.variant_id = b.variant_id and p.condition = b.condition
      where b.shop_id = p_shop and b.qty > 0) u
    group by u.variant_id, u.condition) x), '[]'::jsonb);
end $$;
