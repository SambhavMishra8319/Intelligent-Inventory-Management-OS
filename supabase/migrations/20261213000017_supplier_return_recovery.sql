-- Smart Shop OS: supplier credit for damaged customer returns is an inventory-loss recovery (D51, your answer to Q15).
--
-- A return to the supplier of stock carried at a pool cost (damaged / expired / quarantined stock that holds zero-value
-- customer returns, D49) is no longer credited automatically at average cost. The supplier credit is recorded when the
-- supplier confirms it, at the amount confirmed, in one or more parts (cost.supplier_credit). Each confirmed credit
-- reduces what the shop owes the supplier and counts in profit as inventory-loss recovery on its credit date, apart from
-- revenue. The cost of goods is not touched and the original loss is not counted again. The carrying value of the units
-- sent back (zero for customer returns; the pool average when mixed with shop-damaged units) leaves stock as a loss on
-- the return's date, like a write-off, because no credit is assumed for it.
-- Every other supplier return keeps its existing treatment: credited at average cost when made, no effect on profit.

-- 1. Which return lines wait for a confirmed credit. Not a cost figure (the cost lives in the ledger cost table).
alter table public.purchase_return_items add column recovery boolean not null default false;
comment on column public.purchase_return_items.recovery is
  'D51: true when the line left a pool carried below the shop average (damaged customer returns, D49); its supplier credit '
  'is recorded when confirmed (supplier_return_credits). False: credited at average cost when made (purchase_return_costs).';

-- 2. Confirmed supplier credits (restricted, D7). Append-only.
create table public.supplier_return_credits (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  return_id uuid not null references public.purchase_returns(id),
  amount numeric(14,2) not null check (amount > 0),
  credit_date date not null,
  reference text,
  created_by uuid,
  op_id uuid not null,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id)
);
create index supplier_return_credits_return on public.supplier_return_credits (return_id);
create index supplier_return_credits_shop_date on public.supplier_return_credits (shop_id, credit_date);
create trigger supplier_return_credits_append_only before update or delete on public.supplier_return_credits
  for each row execute function app.block_mutation();
alter table public.supplier_return_credits enable row level security;
create policy supplier_return_credits_read on public.supplier_return_credits for select to authenticated
  using ((select app.has_perm(organization_id, null, 'cost.view')));
grant select on public.supplier_return_credits to authenticated;
insert into app.pull_entities (entity, shop_scoped, restricted) values ('supplier_return_credits', true, true);

-- 3. purchase.return: lines taken from a pool carried below average wait for a confirmed credit.
create or replace function app.op_purchase_return(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'returnId'); v_doc uuid; l jsonb; v_rid uuid; v_value numeric := 0;
        v_qty numeric; v_var uuid; v_loc uuid; v_cond public.stock_condition; v_txn uuid; v_pooled boolean;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'purchase_return', v_p->>'reference', app.req_text(v_p, 'reason', 300));
  insert into public.purchase_returns (id, organization_id, shop_id, supplier_id, receipt_id, document_id, reason, created_by, op_id, occurred_at)
  values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, app.opt_uuid(v_p, 'receiptId'), v_doc, v_p->>'reason',
          (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_qty := app.req_qty(l, 'qty'); v_var := app.req_uuid(l, 'variantId'); v_loc := app.req_uuid(l, 'locationId');
    v_cond := app.cond(l, 'condition');
    perform app.validate_variant(v_org, v_var, app.opt_uuid(l, 'batchId'), false);
    perform app.validate_location(v_org, v_shop, v_loc);
    v_rid := gen_random_uuid();
    v_txn := app.post_move(p_ctx, v_doc, 'purchase_return', v_var, app.opt_uuid(l, 'batchId'), v_qty, v_loc, v_cond, null, null, null, v_rid);
    -- post_move (migration 16) marks an outbound cost final exactly when it came from a pool's carrying cost; it decides
    -- this under the product's on-hand lock, so the answer cannot change between the check and the movement
    select not c.provisional into v_pooled from public.inventory_transaction_costs c where c.transaction_id = v_txn;
    insert into public.purchase_return_items (id, organization_id, shop_id, return_id, variant_id, batch_id, location_id, condition, qty, recovery)
    values (v_rid, v_org, v_shop, v_id, v_var, app.opt_uuid(l, 'batchId'), v_loc, v_cond, v_qty, v_pooled);
    perform app.log_change(v_org, v_shop, 'purchase_return_items', v_rid);
    if not v_pooled then
      v_value := v_value + round(v_qty * coalesce(app.current_avg_cost(v_shop, v_var), 0), 2);
    end if;
  end loop;
  insert into public.purchase_return_costs (id, organization_id, shop_id, supplier_id, amount)
  values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, v_value);
  perform app.log_change(v_org, v_shop, 'purchase_returns', v_id);
  perform app.log_change(v_org, v_shop, 'purchase_return_costs', v_id);
  return jsonb_build_object('returnId', v_id);
end $$;

-- 4. cost.supplier_credit { id, returnId, amount, creditDate?, reference? }: a credit the supplier confirmed for a
-- return of damaged customer returns. Several partial credits may be recorded; each counts on its own credit date.
create function app.op_cost_supplier_credit(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id'); v_ret public.purchase_returns%rowtype; v_amount numeric; v_date date;
begin
  select * into v_ret from public.purchase_returns where id = app.req_uuid(v_p, 'returnId') and organization_id = v_org;
  if not found then perform app.fail('conflict:invalid_reference', 'The return to the supplier is not on the server yet'); end if;
  if v_ret.shop_id <> v_shop then perform app.fail('rejected:invalid_reference', 'The return belongs to another shop'); end if;
  if not exists (select 1 from public.purchase_return_items where return_id = v_ret.id and recovery) then
    perform app.fail('rejected:invalid_reference',
      'This return was credited automatically at average cost. Only returns of damaged customer returns take a confirmed credit.');
  end if;
  v_amount := app.req_money(v_p, 'amount', false);
  begin
    v_date := coalesce(nullif(v_p->>'creditDate', '')::date, app.business_date((p_ctx->>'occurredAt')::timestamptz));
  exception when others then perform app.fail('rejected:invalid_payload', 'Invalid credit date');
  end;
  if v_p->>'reference' is not null and length(v_p->>'reference') > 100 then
    perform app.fail('rejected:invalid_payload', 'Reference is too long'); end if;
  begin
    insert into public.supplier_return_credits (id, organization_id, shop_id, supplier_id, return_id, amount, credit_date,
                                                reference, created_by, op_id, occurred_at)
    values (v_id, v_org, v_shop, v_ret.supplier_id, v_ret.id, v_amount, v_date, nullif(trim(v_p->>'reference'), ''),
            (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  exception when unique_violation then perform app.fail('conflict:duplicate', 'This credit is already recorded');
  end;
  perform app.log_change(v_org, v_shop, 'supplier_return_credits', v_id);
  return jsonb_build_object('creditId', v_id);
end $$;
revoke execute on function app.op_cost_supplier_credit(jsonb) from public, anon, authenticated;
insert into app.op_types (type, perm, is_stock, is_cost, is_sale) values ('cost.supplier_credit', 'cost.view', false, true, false);

-- 5. Profit: confirmed credits are inventory-loss recovery on their credit date, apart from revenue; the carrying value
-- of stock sent back on such lines is a loss on the return's date (zero for customer returns).
create or replace function public.report_profit(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop); v_rev numeric; v_ret numeric; v_cogs numeric; v_ret_cogs numeric;
        v_exp numeric; v_wo numeric; v_provisional int; v_net boolean; v_dmg numeric; v_rec numeric;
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
    where t.shop_id = p_shop
      and (t.txn_type in ('stock_out','write_off','adjust_out','adjust_in','count_loss','count_gain')
           or (t.txn_type = 'purchase_return'
               and exists (select 1 from public.purchase_return_items pri where pri.id = t.ref_item_id and pri.recovery)))
      and (d.occurred_at at time zone 'Asia/Kolkata')::date between p_from and p_to;
  select coalesce(sum(amount), 0) into v_rec from public.supplier_return_credits
    where shop_id = p_shop and credit_date between p_from and p_to;
  return jsonb_build_object('revenue', v_rev - v_ret, 'cogs', round(v_cogs - v_ret_cogs, 2),
    'grossProfit', round(v_rev - v_ret - v_cogs + v_ret_cogs, 2), 'provisionalCostLines', v_provisional,
    'damagedReturns', round(v_dmg, 2),
    'expenses', case when v_net then v_exp end, 'writeOffs', case when v_net then round(v_wo, 2) end,
    'inventoryRecovery', case when v_net then v_rec end,
    'estimatedNetProfit', case when v_net then round(v_rev - v_ret - v_cogs + v_ret_cogs - v_exp - v_wo + v_rec, 2) end);
end $$;

-- 6. Supplier dues: confirmed credits reduce what is owed, like returns credited at average cost.
create or replace function public.report_dues(p_org uuid) returns jsonb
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
         - coalesce((select sum(amount) from public.purchase_return_costs where supplier_id = s.id), 0)
         - coalesce((select sum(amount) from public.supplier_return_credits where supplier_id = s.id), 0) due
       from public.suppliers s where s.organization_id = p_org) x where x.due <> 0), '[]'::jsonb) end);
end $$;
