-- Migration 25 (D65): stock of batch-tracked products never gets stuck without a batch.
-- 1. A customer return goes back into a batch. The till names no batch (the server takes the first to expire), so returned
--    units used to come back without one, and could then not be moved, counted or written off.
-- 2. Stock recorded before "Track batches" was switched on has no batch. It can now be moved, counted, adjusted and written
--    off as "no batch" until it is used up. New stock (stock in, opening, goods received) still needs a batch.
-- 3. A purchase order may contain batch-tracked products: the batch is known only when the goods arrive.
-- No table and no stored row changes.

create or replace function app.validate_variant(p_org uuid, p_variant uuid, p_batch uuid, p_require_live boolean default true)
returns void language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  select pv.archived_at va, p.archived_at pa, p.track_batch, p.name into v
  from public.product_variants pv join public.products p on p.id = pv.product_id
  where pv.id = p_variant and pv.organization_id = p_org;
  if not found then perform app.fail('conflict:invalid_reference', 'Product does not exist.'); end if;
  if p_require_live and (v.va is not null or v.pa is not null) then
    perform app.fail('conflict:archived_reference', v.name || ' was archived. Restore it first.', jsonb_build_object('variantId', p_variant));
  end if;
  if p_batch is not null and not exists (select 1 from public.batches where id = p_batch and variant_id = p_variant) then
    perform app.fail('conflict:unknown_batch', 'Unknown batch for ' || v.name || '.', null);
  end if;
  if v.track_batch and p_batch is null
     and not exists (select 1 from public.inventory_balances where variant_id = p_variant and batch_id is null and qty > 0) then
    perform app.fail('rejected:batch_required', v.name || ' needs a batch.', null);
  end if;
end $$;

-- new stock always needs its batch, also while older stock without one is still there
create function app.new_stock_needs_batch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_name text;
begin
  select p.name into v_name from public.product_variants pv join public.products p on p.id = pv.product_id
  where pv.id = new.variant_id and p.track_batch;
  if found then perform app.fail('rejected:batch_required', v_name || ' needs a batch.', null); end if;
  return new;
end $$;
create trigger new_stock_needs_batch before insert on public.inventory_transactions
  for each row when (new.batch_id is null and new.txn_type in ('stock_in', 'opening', 'receipt'))
  execute function app.new_stock_needs_batch();

create function app.validate_orderable(p_org uuid, p_variant uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  select pv.archived_at va, p.archived_at pa, p.name into v
  from public.product_variants pv join public.products p on p.id = pv.product_id
  where pv.id = p_variant and pv.organization_id = p_org;
  if not found then perform app.fail('conflict:invalid_reference', 'Product does not exist.'); end if;
  if v.va is not null or v.pa is not null then
    perform app.fail('conflict:archived_reference', v.name || ' was archived. Restore it first.', jsonb_build_object('variantId', p_variant));
  end if;
end $$;

create or replace function app.op_po_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id'); i jsonb; v_iid uuid;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  if exists (select 1 from public.purchase_orders where id = v_id) then perform app.fail('conflict:duplicate', 'Order exists'); end if;
  if jsonb_typeof(v_p->'items') <> 'array' or jsonb_array_length(v_p->'items') = 0 then
    perform app.fail('rejected:invalid_payload', 'An order needs at least one item'); end if;
  begin
    insert into public.purchase_orders (id, organization_id, shop_id, supplier_id, po_no, expected_date, notes, created_by, op_id, occurred_at)
    values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, app.req_text(v_p, 'poNo', 30), (v_p->>'expectedDate')::date,
            v_p->>'notes', (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  exception when unique_violation then perform app.fail('conflict:duplicate_number', 'Order number already used');
  end;
  for i in select jsonb_array_elements(v_p->'items') loop
    v_iid := app.req_uuid(i, 'id');
    perform app.validate_orderable(v_org, app.req_uuid(i, 'variantId'));
    insert into public.purchase_order_items (id, organization_id, shop_id, po_id, variant_id, qty_ordered)
    values (v_iid, v_org, v_shop, v_id, (i->>'variantId')::uuid, app.req_qty(i, 'qty'));
    perform app.log_change(v_org, v_shop, 'purchase_order_items', v_iid);
  end loop;
  perform app.log_change(v_org, v_shop, 'purchase_orders', v_id);
  return jsonb_build_object('poId', v_id);
end $$;

-- sale.return: { ..., lines: [{ saleItemId, qty, restock, locationId, batchId? }] }
create or replace function app.op_sale_return(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'returnId'); v_sale public.sales%rowtype; v_doc uuid; l jsonb;
        v_item public.sale_items%rowtype; v_qty numeric; v_amount numeric; v_tax numeric; v_total numeric := 0;
        v_loc uuid; v_rid uuid; v_actor uuid := (p_ctx->>'actor')::uuid; v_pay uuid; v_method text := v_p->>'refundMethod';
        v_restock text; v_batch uuid; v_left numeric; v_part numeric; b record;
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
      -- the batch: read from the pack, else named on the sale, else the batches the sale took, last taken first
      v_batch := coalesce(app.opt_uuid(l, 'batchId'), v_item.batch_id);
      if v_batch is not null then
        perform app.validate_variant(v_org, v_item.variant_id, v_batch, false);
        perform app.post_move(p_ctx, v_doc, 'sale_return', v_item.variant_id, v_batch, v_qty, null, null, v_loc,
                              v_restock::public.stock_condition, null, v_rid, case when v_restock = 'damaged' then 0 end);
      else
        v_left := v_qty;
        for b in
          select t.batch_id, sum(case when t.txn_type = 'sale' then t.qty else -t.qty end) as qty
          from public.inventory_transactions t left join public.batches bt on bt.id = t.batch_id
          where t.shop_id = v_shop and t.variant_id = v_item.variant_id
            and ((t.txn_type = 'sale' and t.ref_item_id = v_item.id)
              or (t.txn_type = 'sale_return' and t.ref_item_id in (select ri.id from public.sales_return_items ri where ri.sale_item_id = v_item.id)))
          group by t.batch_id, bt.expiry_date, bt.batch_no
          order by bt.expiry_date desc nulls first, bt.batch_no desc nulls last
        loop
          v_batch := coalesce(v_batch, b.batch_id);
          exit when v_left <= 0;
          continue when b.qty <= 0;
          v_part := least(b.qty, v_left);
          perform app.post_move(p_ctx, v_doc, 'sale_return', v_item.variant_id, b.batch_id, v_part, null, null, v_loc,
                                v_restock::public.stock_condition, null, v_rid, case when v_restock = 'damaged' then 0 end);
          v_left := v_left - v_part;
        end loop;
        if v_left > 0 then   -- sold beyond the recorded stock: no batch is known for these units
          if v_batch is null then
            select bt.id into v_batch from public.batches bt join public.product_variants pv on pv.id = bt.variant_id
              join public.products p on p.id = pv.product_id and p.track_batch
              where bt.variant_id = v_item.variant_id order by bt.created_at desc, bt.id desc limit 1;
          end if;
          perform app.post_move(p_ctx, v_doc, 'sale_return', v_item.variant_id, v_batch, v_left, null, null, v_loc,
                                v_restock::public.stock_condition, null, v_rid, case when v_restock = 'damaged' then 0 end);
        end if;
      end if;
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

revoke execute on function app.validate_variant(uuid, uuid, uuid, boolean), app.new_stock_needs_batch(), app.validate_orderable(uuid, uuid),
  app.op_po_create(jsonb), app.op_sale_return(jsonb) from public, anon, authenticated;
