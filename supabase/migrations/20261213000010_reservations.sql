-- Migration 10: stock reservations (DATABASE_SCHEMA stock_reservations; PRD "Available = on hand in sellable
-- locations, minus reservations").
--
-- Rules (DECISIONS D33-D36):
--   * A reservation holds sellable stock of one product at one location for a customer and/or an order reference.
--   * It is created, changed, released and cancelled only through apply_operation (reservation.* operations, primary
--     device only, permission stock.reserve). Each operation is idempotent by opId; the reservation id is chosen by
--     the device, so a replayed create can never make a second reservation.
--   * A reservation counts while status = 'active' and expires_at > now(). Expiry never waits for a sweep; the sweep
--     only records the status change (and its event) for the audit trail.
--   * Creating or enlarging a reservation needs free stock: sellable on hand at the location minus other active
--     reservations. apply_operation already serializes each organization; the variant's on-hand row is also locked.
--   * Voluntary movements (transfer, write-off, purchase return, ...) may not take reserved stock: conflict, the
--     entry stays saved on the device. Movements that record physical facts (completed sales under D14, counts,
--     manager-approved adjustments and condition changes) are never blocked; a sale that uses reserved stock is
--     preserved and flagged with the issue reserved_stock_used.

insert into public.permissions (code, description) values ('stock.reserve', 'Reserve stock for customers and orders');

create table public.stock_reservations (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  variant_id uuid not null,
  location_id uuid not null,
  customer_id uuid,
  reference text check (reference is null or length(reference) <= 120),
  note text check (note is null or length(note) <= 500),
  qty numeric(14,3) not null check (qty >= 0),                       -- quantity still held
  original_qty numeric(14,3) not null check (original_qty > 0),
  fulfilled_qty numeric(14,3) not null default 0 check (fulfilled_qty >= 0),
  released_qty numeric(14,3) not null default 0 check (released_qty >= 0),
  status text not null default 'active' check (status in ('active','fulfilled','released','cancelled','expired')),
  expires_at timestamptz not null,
  created_by uuid,
  device_id uuid,
  op_id uuid,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by uuid,
  close_reason text check (close_reason is null or length(close_reason) <= 500),
  check (customer_id is not null or reference is not null),
  check (status <> 'active' or qty > 0),
  unique (organization_id, id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id),
  foreign key (organization_id, location_id) references public.locations(organization_id, id)
);
create index stock_reservations_active on public.stock_reservations (location_id, variant_id) where status = 'active';
create index on public.stock_reservations (shop_id, status);
create index on public.stock_reservations (customer_id);

-- append-only trail of every change
create table public.stock_reservation_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  reservation_id uuid not null references public.stock_reservations(id),
  event text not null check (event in ('created','updated','released','cancelled','fulfilled','expired')),
  qty numeric(14,3),
  before jsonb,
  after jsonb,
  user_id uuid,
  op_id uuid,
  sale_id uuid,
  note text,
  created_at timestamptz not null default now()
);
create index on public.stock_reservation_events (reservation_id, created_at);
create trigger stock_reservation_events_append_only before update or delete on public.stock_reservation_events
  for each row execute function app.block_mutation();

do $$
declare t text;
begin
  foreach t in array array['stock_reservations','stock_reservation_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.is_member(organization_id)))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

insert into app.pull_entities (entity, shop_scoped, restricted) values
  ('stock_reservations', true, false), ('stock_reservation_events', true, false);

-- ---------------------------------------------------------------------------
-- Quantities
-- ---------------------------------------------------------------------------
create function app.reserved_qty(p_loc uuid, p_variant uuid, p_exclude uuid default null) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(qty), 0) from public.stock_reservations
  where location_id = p_loc and variant_id = p_variant and status = 'active' and expires_at > now()
    and id is distinct from p_exclude;
$$;

create function app.sellable_qty(p_loc uuid, p_variant uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(qty), 0) from public.inventory_balances
  where location_id = p_loc and variant_id = p_variant and condition = 'sellable';
$$;

create function app.reservation_event(p_r public.stock_reservations, p_event text, p_qty numeric, p_before jsonb,
                                      p_user uuid, p_op uuid, p_sale uuid default null, p_note text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.stock_reservation_events (organization_id, shop_id, reservation_id, event, qty, before, after, user_id,
                                               op_id, sale_id, note)
  values (p_r.organization_id, p_r.shop_id, p_r.id, p_event, p_qty, p_before,
          jsonb_build_object('qty', p_r.qty, 'status', p_r.status, 'expiresAt', p_r.expires_at, 'locationId', p_r.location_id),
          p_user, p_op, p_sale, left(p_note, 500))
  returning id into v_id;
  perform app.log_change(p_r.organization_id, p_r.shop_id, 'stock_reservation_events', v_id);
  perform app.log_change(p_r.organization_id, p_r.shop_id, 'stock_reservations', p_r.id);
end $$;

-- Records expiry of overdue reservations. Availability never depends on it (expires_at is always checked).
create function app.expire_reservations(p_org uuid, p_shop uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare r public.stock_reservations%rowtype; n int := 0;
begin
  for r in update public.stock_reservations set status = 'expired', closed_at = now(), updated_at = now()
           where organization_id = p_org and shop_id = p_shop and status = 'active' and expires_at <= now()
           returning * loop
    perform app.reservation_event(r, 'expired', r.qty, jsonb_build_object('status', 'active'), null, null);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function app.expire_reservations(uuid, uuid) from public, anon, authenticated;

-- Free (unreserved) sellable stock check with a clear message. Locks the variant's on-hand row.
create function app.require_free_stock(p_shop uuid, p_loc uuid, p_variant uuid, p_qty numeric, p_exclude uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_have numeric; v_res numeric; v_name text;
begin
  perform 1 from public.shop_variant_stock where shop_id = p_shop and variant_id = p_variant for update;
  v_have := app.sellable_qty(p_loc, p_variant);
  v_res := app.reserved_qty(p_loc, p_variant, p_exclude);
  if v_have - v_res < p_qty then
    select p.name || coalesce(' ' || pv.name, '') into v_name from public.product_variants pv
      join public.products p on p.id = pv.product_id where pv.id = p_variant;
    perform app.fail('conflict:insufficient_available',
      format('Only %s of %s is free to reserve at %s (%s on hand, %s already reserved). Your entry is saved.',
             greatest(v_have - v_res, 0), v_name, (select name from public.locations where id = p_loc), v_have, v_res),
      jsonb_build_object('variantId', p_variant, 'locationId', p_loc, 'onHand', v_have, 'reserved', v_res,
                         'available', greatest(v_have - v_res, 0), 'requested', p_qty));
  end if;
end $$;

create function app.reservation_location(p_org uuid, p_shop uuid, p_loc uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.locations%rowtype;
begin
  v := app.validate_location(p_org, p_shop, p_loc);
  if v.kind = 'transit' then perform app.fail('rejected:invalid_reference', 'Stock in transit cannot be reserved.'); end if;
end $$;

-- the product must exist and be live; reservations are not batch-specific
create function app.reservation_variant(p_org uuid, p_variant uuid) returns void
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

create function app.reservation_expiry(p_p jsonb, p_occurred timestamptz) returns timestamptz
language plpgsql stable as $$
declare v timestamptz;
begin
  begin v := (p_p->>'expiresAt')::timestamptz;
  exception when others then perform app.fail('rejected:invalid_payload', 'Invalid expiry'); end;
  if v is null then perform app.fail('rejected:invalid_payload', 'expiresAt is required'); end if;
  if v <= p_occurred then perform app.fail('rejected:invalid_payload', 'The expiry must be after the reservation time.'); end if;
  if v > p_occurred + interval '90 days' then perform app.fail('rejected:invalid_payload', 'A reservation can last at most 90 days.'); end if;
  return v;
end $$;

create function app.active_reservation(p_ctx jsonb, p_id uuid) returns public.stock_reservations
language plpgsql security definer set search_path = '' as $$
declare r public.stock_reservations%rowtype;
begin
  select * into r from public.stock_reservations
   where id = p_id and organization_id = (p_ctx->>'orgId')::uuid and shop_id = (p_ctx->>'shopId')::uuid for update;
  if not found then perform app.fail('conflict:invalid_reference', 'Reservation does not exist.'); end if;
  if r.status <> 'active' then
    perform app.fail('conflict:reservation_not_active', 'This reservation is already ' || r.status || '. Your entry is saved.',
                     jsonb_build_object('reservationId', r.id, 'status', r.status));
  end if;
  return r;
end $$;

-- ---------------------------------------------------------------------------
-- Operations
-- ---------------------------------------------------------------------------
-- reservation.create { reservationId, variantId, locationId, qty, expiresAt, customerId?, reference?, note? }
create function app.op_reservation_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'reservationId'); v_var uuid := app.req_uuid(v_p, 'variantId');
        v_loc uuid := app.req_uuid(v_p, 'locationId'); v_qty numeric := app.req_qty(v_p, 'qty');
        v_cust uuid := app.opt_uuid(v_p, 'customerId'); v_ref text := nullif(trim(v_p->>'reference'), '');
        v_occ timestamptz := (p_ctx->>'occurredAt')::timestamptz; v_exp timestamptz; r public.stock_reservations%rowtype;
begin
  perform app.expire_reservations(v_org, v_shop);
  if exists (select 1 from public.stock_reservations where id = v_id) then
    perform app.fail('conflict:duplicate', 'This reservation already exists.');
  end if;
  v_exp := app.reservation_expiry(v_p, v_occ);
  if v_cust is null and v_ref is null then
    perform app.fail('rejected:invalid_payload', 'Name a customer or an order reference.');
  end if;
  if length(v_ref) > 120 or length(v_p->>'note') > 500 then perform app.fail('rejected:invalid_payload', 'Text too long'); end if;
  perform app.reservation_variant(v_org, v_var);
  perform app.reservation_location(v_org, v_shop, v_loc);
  if v_cust is not null then perform app.check_ref('customers', v_org, v_cust, 'Customer'); end if;
  -- an entry synced after its own expiry holds nothing: recorded as expired, no stock check
  if v_exp > now() then perform app.require_free_stock(v_shop, v_loc, v_var, v_qty, null); end if;
  insert into public.stock_reservations (id, organization_id, shop_id, variant_id, location_id, customer_id, reference, note,
    qty, original_qty, status, expires_at, created_by, device_id, op_id, occurred_at, closed_at)
  values (v_id, v_org, v_shop, v_var, v_loc, v_cust, v_ref, nullif(trim(v_p->>'note'), ''), v_qty, v_qty,
    case when v_exp > now() then 'active' else 'expired' end, v_exp, (p_ctx->>'actor')::uuid, (p_ctx->>'deviceId')::uuid,
    (p_ctx->>'opId')::uuid, v_occ, case when v_exp > now() then null else now() end)
  returning * into r;
  perform app.reservation_event(r, 'created', v_qty, null, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  if r.status = 'expired' then
    perform app.reservation_event(r, 'expired', v_qty, jsonb_build_object('status', 'active'), null, (p_ctx->>'opId')::uuid,
                                  null, 'Expired before it reached the server');
    return jsonb_build_object('reservationId', v_id, 'status', 'expired',
      'issues', jsonb_build_array(jsonb_build_object('code', 'reservation_expired_on_arrival')));
  end if;
  return jsonb_build_object('reservationId', v_id, 'status', 'active');
end $$;

-- reservation.update { reservationId, qty?, expiresAt?, locationId?, customerId?, reference?, note? }
create function app.op_reservation_update(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        r public.stock_reservations%rowtype; v_before jsonb; v_qty numeric; v_loc uuid; v_exp timestamptz;
        v_cust uuid; v_ref text;
begin
  perform app.expire_reservations(v_org, v_shop);
  r := app.active_reservation(p_ctx, app.req_uuid(v_p, 'reservationId'));
  v_before := jsonb_build_object('qty', r.qty, 'expiresAt', r.expires_at, 'locationId', r.location_id,
                                 'customerId', r.customer_id, 'reference', r.reference, 'note', r.note);
  v_qty := case when v_p ? 'qty' then app.req_qty(v_p, 'qty') else r.qty end;
  v_loc := case when v_p ? 'locationId' then app.req_uuid(v_p, 'locationId') else r.location_id end;
  v_exp := case when v_p ? 'expiresAt' then app.reservation_expiry(v_p, (p_ctx->>'occurredAt')::timestamptz) else r.expires_at end;
  v_cust := case when v_p ? 'customerId' then app.opt_uuid(v_p, 'customerId') else r.customer_id end;
  v_ref := case when v_p ? 'reference' then nullif(trim(v_p->>'reference'), '') else r.reference end;
  if v_cust is null and v_ref is null then perform app.fail('rejected:invalid_payload', 'Name a customer or an order reference.'); end if;
  if length(v_ref) > 120 or length(v_p->>'note') > 500 then perform app.fail('rejected:invalid_payload', 'Text too long'); end if;
  if v_cust is distinct from r.customer_id and v_cust is not null then perform app.check_ref('customers', v_org, v_cust, 'Customer'); end if;
  if v_loc <> r.location_id then perform app.reservation_location(v_org, v_shop, v_loc); end if;
  if v_exp <= now() then
    perform app.fail('conflict:reservation_not_active', 'The new expiry has already passed. Your entry is saved.');
  end if;
  if v_qty > r.qty or v_loc <> r.location_id then
    perform app.require_free_stock(v_shop, v_loc, r.variant_id, v_qty, r.id);
  end if;
  update public.stock_reservations set qty = v_qty, location_id = v_loc, expires_at = v_exp, customer_id = v_cust,
    reference = v_ref, note = case when v_p ? 'note' then nullif(trim(v_p->>'note'), '') else note end,
    original_qty = original_qty + greatest(v_qty - qty, 0), updated_at = now()
  where id = r.id returning * into r;
  perform app.reservation_event(r, 'updated', v_qty, v_before, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  return jsonb_build_object('reservationId', r.id);
end $$;

-- reservation.release { reservationId, qty?, reason? }  back to available stock (all of it when qty is absent)
create function app.op_reservation_release(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; r public.stock_reservations%rowtype; v_qty numeric; v_before jsonb;
begin
  perform app.expire_reservations((p_ctx->>'orgId')::uuid, (p_ctx->>'shopId')::uuid);
  r := app.active_reservation(p_ctx, app.req_uuid(v_p, 'reservationId'));
  v_qty := case when v_p ? 'qty' and v_p->>'qty' is not null then app.req_qty(v_p, 'qty') else r.qty end;
  if v_qty > r.qty then
    perform app.fail('conflict:reservation_qty', format('Only %s is still reserved. Your entry is saved.', r.qty),
                     jsonb_build_object('held', r.qty, 'requested', v_qty));
  end if;
  if length(v_p->>'reason') > 500 then perform app.fail('rejected:invalid_payload', 'Text too long'); end if;
  v_before := jsonb_build_object('qty', r.qty, 'status', r.status);
  update public.stock_reservations set qty = qty - v_qty, released_qty = released_qty + v_qty, updated_at = now(),
    status = case when qty - v_qty = 0 then 'released' else 'active' end,
    closed_at = case when qty - v_qty = 0 then now() end,
    closed_by = case when qty - v_qty = 0 then (p_ctx->>'actor')::uuid end,
    close_reason = case when qty - v_qty = 0 then nullif(trim(v_p->>'reason'), '') end
  where id = r.id returning * into r;
  perform app.reservation_event(r, 'released', v_qty, v_before, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid,
                                null, v_p->>'reason');
  return jsonb_build_object('reservationId', r.id, 'held', r.qty);
end $$;

-- reservation.cancel { reservationId, reason }  customer or order cancelled
create function app.op_reservation_cancel(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; r public.stock_reservations%rowtype; v_reason text; v_before jsonb;
begin
  perform app.expire_reservations((p_ctx->>'orgId')::uuid, (p_ctx->>'shopId')::uuid);
  v_reason := app.req_text(v_p, 'reason', 500);
  r := app.active_reservation(p_ctx, app.req_uuid(v_p, 'reservationId'));
  v_before := jsonb_build_object('qty', r.qty, 'status', r.status);
  update public.stock_reservations set status = 'cancelled', closed_at = now(), closed_by = (p_ctx->>'actor')::uuid,
    close_reason = v_reason, updated_at = now()
  where id = r.id returning * into r;
  perform app.reservation_event(r, 'cancelled', r.qty, v_before, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, null, v_reason);
  return jsonb_build_object('reservationId', r.id);
end $$;

revoke execute on function app.op_reservation_create(jsonb), app.op_reservation_update(jsonb), app.op_reservation_release(jsonb),
  app.op_reservation_cancel(jsonb) from public, anon, authenticated;

insert into app.op_types (type, perm, is_stock, is_cost, is_sale) values
  ('reservation.create', 'stock.reserve', true, false, false), ('reservation.update', 'stock.reserve', true, false, false),
  ('reservation.release', 'stock.reserve', true, false, false), ('reservation.cancel', 'stock.reserve', true, false, false);

-- ---------------------------------------------------------------------------
-- Reserved stock guard in the single movement primitive. Operations that record physical facts are not blocked.
-- ---------------------------------------------------------------------------
create or replace function app.post_move(p_ctx jsonb, p_doc uuid, p_type text, p_variant uuid, p_batch uuid, p_qty numeric,
                              p_from uuid, p_from_cond public.stock_condition, p_to uuid, p_to_cond public.stock_condition,
                              p_discrepancy uuid default null, p_ref_item uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid; v_have numeric; v_id uuid;
        v_cost numeric; v_name text; v_res numeric; v_left numeric;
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
          (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, p_discrepancy, p_ref_item)
  returning id into v_id;
  v_cost := app.current_avg_cost(v_shop, p_variant);
  insert into public.inventory_transaction_costs (transaction_id, organization_id, unit_cost, provisional)
  values (v_id, v_org, coalesce(v_cost, 0), true);
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- Sales: lines may name the reservation they fulfil. The sale itself is unchanged (D14).
-- ---------------------------------------------------------------------------
alter function app.op_sale_complete(jsonb) rename to sale_complete_core;
revoke execute on function app.sale_complete_core(jsonb) from public, anon, authenticated;

create function app.op_sale_complete(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_occ timestamptz := (p_ctx->>'occurredAt')::timestamptz; v_res jsonb; v_sale uuid; l jsonb; v_line int := 0;
        v_rid uuid; r public.stock_reservations%rowtype; v_take numeric; v_issues jsonb := '[]'::jsonb; v_before jsonb;
        x record; v_reserved numeric; v_have numeric;
begin
  perform app.expire_reservations(v_org, v_shop);
  v_res := app.sale_complete_core(p_ctx);
  v_sale := (v_res->>'saleId')::uuid;
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_line := v_line + 1;
    v_rid := app.opt_uuid(l, 'reservationId');
    continue when v_rid is null;
    select * into r from public.stock_reservations where id = v_rid and organization_id = v_org and shop_id = v_shop for update;
    if not found or r.variant_id <> (l->>'variantId')::uuid then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'reservation_not_found', 'line', v_line));
      continue;
    end if;
    -- a reservation that expired after the (offline) sale was made still counts as fulfilled by it
    if not (r.status = 'active' or (r.status = 'expired' and r.expires_at > v_occ)) or r.qty = 0 then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'reservation_not_active', 'line', v_line,
                    'reservationId', r.id, 'status', r.status));
      continue;
    end if;
    v_take := least(r.qty, (l->>'qty')::numeric);
    v_before := jsonb_build_object('qty', r.qty, 'status', r.status);
    update public.stock_reservations set qty = qty - v_take, fulfilled_qty = fulfilled_qty + v_take, updated_at = now(),
      status = case when qty - v_take = 0 then 'fulfilled' when expires_at <= now() then 'expired' else 'active' end,
      closed_at = case when qty - v_take = 0 or expires_at <= now() then now() end,
      closed_by = case when qty - v_take = 0 then (p_ctx->>'actor')::uuid end
    where id = r.id returning * into r;
    perform app.reservation_event(r, 'fulfilled', v_take, v_before, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, v_sale);
  end loop;
  -- reserved stock taken by this sale: the sale stands; the gap is flagged for a person
  for x in select distinct (l2->>'locationId')::uuid loc, (l2->>'variantId')::uuid var
           from jsonb_array_elements(v_p->'lines') l2 where nullif(l2->>'locationId', '') is not null loop
    v_reserved := app.reserved_qty(x.loc, x.var);
    v_have := app.sellable_qty(x.loc, x.var);
    if v_reserved > v_have then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'reserved_stock_used', 'variantId', x.var,
                    'locationId', x.loc, 'reserved', v_reserved, 'onHand', v_have, 'short', v_reserved - v_have));
    end if;
  end loop;
  if jsonb_array_length(v_issues) > 0 then
    update public.sales set issues = coalesce(issues, '[]'::jsonb) || v_issues where id = v_sale;
    v_res := jsonb_set(v_res, '{issues}', coalesce(v_res->'issues', '[]'::jsonb) || v_issues);
  end if;
  return v_res;
end $$;
revoke execute on function app.op_sale_complete(jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Roles: stock.reserve for Owner (all), Admin, Manager and Sales staff; existing organizations too
-- ---------------------------------------------------------------------------
create or replace function app.create_system_roles(p_org uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select * from (values
    ('owner','Owner', array(select code from public.permissions)),
    ('admin','Admin', array['users.manage','shop.manage','catalogue.edit','catalogue.prices','cost.view','stock.move',
        'stock.adjust','stock.reserve','po.create','po.approve','sale.create','sale.discount','sale.return','customer.edit',
        'supplier.edit','expense.create','finance.view','finance.profit','report.view','audit.view','device.manage',
        'conflict.resolve','conflict.own']),
    ('manager','Manager', array['shop.manage','catalogue.edit','catalogue.prices','cost.view','stock.move','stock.adjust',
        'stock.reserve','po.create','po.approve','sale.create','sale.discount','sale.return','customer.edit','supplier.edit',
        'expense.create','finance.view','report.view','conflict.resolve','conflict.own']),
    ('inventory','Inventory staff', array['catalogue.edit','stock.move','po.create','conflict.own']),
    ('sales','Sales staff', array['sale.create','sale.discount','stock.reserve','customer.edit','conflict.own'])
  ) as t(code, name, perms)
  loop
    with ins as (
      insert into public.roles (organization_id, code, name, is_system) values (p_org, r.code, r.name, true)
      returning id)
    insert into public.role_permissions (organization_id, role_id, permission_code)
    select p_org, ins.id, unnest(r.perms) from ins;
  end loop;
end $$;

do $$
declare v record;
begin
  for v in
    insert into public.role_permissions (organization_id, role_id, permission_code)
    select ro.organization_id, ro.id, 'stock.reserve' from public.roles ro
    where ro.is_system and ro.code in ('owner','admin','manager','sales')
    on conflict do nothing
    returning organization_id, id
  loop
    perform app.log_change(v.organization_id, null, 'role_permissions', v.id);
  end loop;
end $$;
