-- Migration 27 (D67): an approved reconciliation correction is right at the moment it is applied.
-- 1. Approving set the quantity the check had found, so movements made between the check and the approval were lost.
--    It is now worked out from the ledger again, under the lock every operation takes.
-- 2. The total on hand is compared with the ledger instead of the balances: a wrong balance made the correct total look
--    wrong, and approving both findings damaged it.
-- 3. A new check replaces the open findings of earlier checks instead of listing the same difference again.
-- The ledger itself is never changed.

create or replace function public.run_reconciliation(p_shop uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_shop public.shops%rowtype; v_run uuid; v_n int := 0; r record;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_shop.organization_id, p_shop, 'stock.adjust');
  insert into public.reconciliation_runs (organization_id, shop_id, kind, started_by)
  values (v_shop.organization_id, p_shop, 'ledger_vs_balances', auth.uid()) returning id into v_run;
  -- this check replaces the open findings of earlier ones
  update public.reconciliation_findings f set status = 'dismissed', resolved_by = auth.uid(), resolved_at = now(), note = 'Replaced by a newer check'
    from public.reconciliation_runs prev where prev.id = f.run_id and prev.shop_id = p_shop and f.status = 'open' and f.run_id <> v_run;
  -- 1. ledger sum vs cached balances
  for r in
    with ledger as (
      select to_location_id loc, variant_id, batch_id, to_condition cond, qty from public.inventory_transactions
        where shop_id = p_shop and to_location_id is not null
      union all
      select from_location_id, variant_id, batch_id, from_condition, -qty from public.inventory_transactions
        where shop_id = p_shop and from_location_id is not null),
    sums as (select loc, variant_id, batch_id, cond, sum(qty) q from ledger group by 1,2,3,4)
    select coalesce(s.loc, b.location_id) loc, coalesce(s.variant_id, b.variant_id) variant_id,
           coalesce(s.batch_id, b.batch_id) batch_id, coalesce(s.cond, b.condition) cond,
           coalesce(s.q, 0) expected, coalesce(b.qty, 0) actual
    from sums s full join (select * from public.inventory_balances where shop_id = p_shop) b
      on b.location_id = s.loc and b.variant_id = s.variant_id and b.batch_id is not distinct from s.batch_id and b.condition = s.cond
    where coalesce(s.q, 0) <> coalesce(b.qty, 0)
  loop
    insert into public.reconciliation_findings (organization_id, run_id, kind, detail, expected, actual)
    values (v_shop.organization_id, v_run, 'balance_mismatch', jsonb_build_object('locationId', r.loc, 'variantId', r.variant_id,
            'batchId', r.batch_id, 'condition', r.cond), r.expected, r.actual);
    v_n := v_n + 1;
  end loop;
  -- 2. on-hand totals vs the ledger (not vs the balances, which may be the wrong ones)
  for r in
    select coalesce(s.variant_id, b.variant_id) variant_id, coalesce(b.q, 0) expected, coalesce(s.on_hand, 0) actual
    from public.shop_variant_stock s
    full join (select variant_id, sum(case when to_location_id is null then 0 else qty end - case when from_location_id is null then 0 else qty end) q
               from public.inventory_transactions where shop_id = p_shop group by 1) b
      on b.variant_id = s.variant_id and s.shop_id = p_shop
    where (s.shop_id = p_shop or s.shop_id is null) and coalesce(b.q, 0) <> coalesce(s.on_hand, 0)
  loop
    insert into public.reconciliation_findings (organization_id, run_id, kind, detail, expected, actual)
    values (v_shop.organization_id, v_run, 'on_hand_mismatch', jsonb_build_object('variantId', r.variant_id), r.expected, r.actual);
    v_n := v_n + 1;
  end loop;
  -- 3. sale lines vs outflow + discrepancies (table exists from the sales migration)
  for r in select * from app.sale_line_mismatches(p_shop) loop
    insert into public.reconciliation_findings (organization_id, run_id, kind, detail, expected, actual)
    values (v_shop.organization_id, v_run, 'sale_line_mismatch', jsonb_build_object('saleItemId', r.sale_item_id), r.expected, r.actual);
    v_n := v_n + 1;
  end loop;
  update public.reconciliation_runs set finished_at = now(), findings_count = v_n where id = v_run;
  perform app.audit(v_shop.organization_id, p_shop, auth.uid(), null, null, 'reconciliation.run', 'reconciliation_runs',
                    v_run::text, null, jsonb_build_object('findings', v_n));
  return jsonb_build_object('runId', v_run, 'findings', v_n);
end $$;

create or replace function public.approve_reconciliation_fix(p_finding uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.reconciliation_findings%rowtype; v_shop uuid; v_id uuid; v_now numeric; v_was numeric;
begin
  select * into v from public.reconciliation_findings where id = p_finding;
  if not found then perform app.deny('not_found'); end if;
  select shop_id into v_shop from public.reconciliation_runs where id = v.run_id;
  perform app.require_perm(v.organization_id, v_shop, 'org.manage');
  if coalesce(trim(p_note), '') = '' then perform app.deny('reason_required'); end if;
  if v.status <> 'open' then perform app.deny('finding_not_open'); end if;
  perform 1 from public.org_sync_state where organization_id = v.organization_id for update;
  perform app.next_seq(v.organization_id);
  -- the movements as they are now, under the business lock: sales may have been made since the check
  if v.kind = 'balance_mismatch' then
    select coalesce(sum(case when t.to_location_id = (v.detail->>'locationId')::uuid and t.to_condition = (v.detail->>'condition')::public.stock_condition then t.qty else 0 end
                      - case when t.from_location_id = (v.detail->>'locationId')::uuid and t.from_condition = (v.detail->>'condition')::public.stock_condition then t.qty else 0 end), 0)
      into v_now from public.inventory_transactions t
      where t.shop_id = v_shop and t.variant_id = (v.detail->>'variantId')::uuid and t.batch_id is not distinct from nullif(v.detail->>'batchId', '')::uuid;
    v_was := app.balance_qty((v.detail->>'locationId')::uuid, (v.detail->>'variantId')::uuid, nullif(v.detail->>'batchId', '')::uuid,
                             (v.detail->>'condition')::public.stock_condition);
    insert into public.inventory_balances (organization_id, shop_id, location_id, variant_id, batch_id, condition, qty, change_seq)
    values (v.organization_id, v_shop, (v.detail->>'locationId')::uuid, (v.detail->>'variantId')::uuid,
            nullif(v.detail->>'batchId', '')::uuid, (v.detail->>'condition')::public.stock_condition, v_now, app.cur_seq())
    on conflict (location_id, variant_id, batch_id, condition) do update set qty = v_now, change_seq = app.cur_seq(), updated_at = now()
    returning id into v_id;
    perform app.log_change(v.organization_id, v_shop, 'inventory_balances', v_id);
  elsif v.kind = 'on_hand_mismatch' then
    select coalesce(sum(case when t.to_location_id is null then 0 else t.qty end - case when t.from_location_id is null then 0 else t.qty end), 0)
      into v_now from public.inventory_transactions t where t.shop_id = v_shop and t.variant_id = (v.detail->>'variantId')::uuid;
    select on_hand into v_was from public.shop_variant_stock where shop_id = v_shop and variant_id = (v.detail->>'variantId')::uuid;
    insert into public.shop_variant_stock (shop_id, variant_id, organization_id, on_hand)
    values (v_shop, (v.detail->>'variantId')::uuid, v.organization_id, v_now)
    on conflict (shop_id, variant_id) do update set on_hand = v_now;
  else
    perform app.deny('finding_needs_manual_correction');
  end if;
  update public.reconciliation_findings set status = 'fixed', resolved_by = auth.uid(), resolved_at = now(), note = p_note where id = p_finding;
  perform app.audit(v.organization_id, v_shop, auth.uid(), null, null, 'reconciliation.fix', 'reconciliation_findings',
                    p_finding::text, jsonb_build_object('actual', coalesce(v_was, 0)), jsonb_build_object('expected', v_now, 'note', p_note));
end $$;
