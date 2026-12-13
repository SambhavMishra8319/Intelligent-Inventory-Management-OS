-- Smart Shop OS: stock ledger, balances, discrepancies, counts, reconciliation and restricted cost.

create table public.stock_documents (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  type text not null check (type in ('stock_in','stock_out','transfer','adjustment','condition','count','sale',
                                     'sale_return','receipt','purchase_return','discrepancy','reconciliation')),
  status text not null default 'posted' check (status in ('posted','reversed')),
  reference text,
  reason text,
  approved_by uuid,
  op_id uuid,
  device_id uuid,
  created_by uuid,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);
create index on public.stock_documents (shop_id, occurred_at desc);

create table public.inventory_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  document_id uuid not null,
  variant_id uuid not null,
  batch_id uuid,
  qty numeric(14,3) not null check (qty > 0),
  from_location_id uuid,
  from_condition public.stock_condition,
  to_location_id uuid,
  to_condition public.stock_condition,
  txn_type text not null,
  user_id uuid,
  op_id uuid,
  discrepancy_id uuid,
  ref_item_id uuid,                               -- sale item / receipt item / return item that caused it
  created_at timestamptz not null default now(),
  foreign key (organization_id, document_id) references public.stock_documents(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id),
  foreign key (organization_id, batch_id) references public.batches(organization_id, id),
  foreign key (organization_id, from_location_id) references public.locations(organization_id, id),
  foreign key (organization_id, to_location_id) references public.locations(organization_id, id),
  check (from_location_id is not null or to_location_id is not null),
  check ((from_location_id is null) = (from_condition is null)),
  check ((to_location_id is null) = (to_condition is null))
);
create index on public.inventory_transactions (shop_id, variant_id, created_at);
create index on public.inventory_transactions (document_id);
create trigger ledger_append_only before update or delete on public.inventory_transactions
  for each row execute function app.block_mutation();

create table public.inventory_balances (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  location_id uuid not null,
  variant_id uuid not null,
  batch_id uuid,
  condition public.stock_condition not null,
  qty numeric(14,3) not null default 0 check (qty >= 0),
  change_seq bigint not null default 0,          -- change number of the last operation that touched the row
  updated_at timestamptz not null default now(),
  foreign key (organization_id, location_id) references public.locations(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id)
);
create unique index balances_key on public.inventory_balances (location_id, variant_id, batch_id, condition) nulls not distinct;
create index on public.inventory_balances (variant_id);
create index on public.inventory_balances (shop_id);

create table public.shop_variant_stock (
  shop_id uuid not null,
  variant_id uuid not null,
  organization_id uuid not null,
  on_hand numeric(14,3) not null default 0 check (on_hand >= 0),
  primary key (shop_id, variant_id)
);

create table public.stock_discrepancies (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  op_id uuid,
  sale_id uuid,
  sale_item_id uuid,
  variant_id uuid not null,
  batch_id uuid,
  location_id uuid,
  qty_short numeric(14,3) not null check (qty_short > 0),
  qty_resolved numeric(14,3) not null default 0 check (qty_resolved >= 0),
  status text not null default 'open' check (status in ('open','partly_resolved','resolved','closed_unexplained')),
  note text,
  detected_at timestamptz not null default now(),
  resolved_at timestamptz,
  check (qty_resolved <= qty_short)
);
create index on public.stock_discrepancies (organization_id, status);

create table public.discrepancy_resolutions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  discrepancy_id uuid not null references public.stock_discrepancies(id),
  qty numeric(14,3) not null check (qty >= 0),
  method text not null check (method in ('found_stock','missed_delivery','wrong_product','unexplained')),
  inbound_txn_id uuid,
  outbound_txn_id uuid,
  user_id uuid,
  note text,
  op_id uuid,
  created_at timestamptz not null default now()
);
create trigger discrepancy_resolutions_append_only before update or delete on public.discrepancy_resolutions
  for each row execute function app.block_mutation();

create table public.stock_counts (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  location_id uuid not null,
  document_id uuid,
  status text not null default 'posted' check (status in ('posted','held')),
  counted_by uuid,
  approved_by uuid,
  op_id uuid,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now()
);
create table public.stock_count_lines (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  count_id uuid not null references public.stock_counts(id),
  variant_id uuid not null,
  batch_id uuid,
  condition public.stock_condition not null default 'sellable',
  expected_device numeric(14,3) not null,
  expected_server numeric(14,3) not null,
  counted numeric(14,3) not null check (counted >= 0),
  variance numeric(14,3) not null
);

create table public.reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid,
  kind text not null,
  started_by uuid,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  findings_count int not null default 0
);
create table public.reconciliation_findings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  run_id uuid not null references public.reconciliation_runs(id),
  kind text not null,
  detail jsonb not null,
  expected numeric(14,3),
  actual numeric(14,3),
  status text not null default 'open' check (status in ('open','fixed','dismissed')),
  resolved_by uuid,
  resolved_at timestamptz,
  note text
);

-- restricted cost tables (D7)
create table public.variant_costs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  variant_id uuid not null,
  avg_cost numeric(14,4) not null default 0 check (avg_cost >= 0),
  last_cost numeric(14,4),
  updated_at timestamptz not null default now(),
  unique (shop_id, variant_id)
);
create table public.inventory_transaction_costs (
  transaction_id uuid primary key references public.inventory_transactions(id),
  organization_id uuid not null,
  unit_cost numeric(14,4) not null check (unit_cost >= 0),
  provisional boolean not null default true,
  updated_at timestamptz not null default now()
);
create table public.cost_adjustments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  variant_id uuid not null,
  reference text,
  old_cost numeric(14,4),
  new_cost numeric(14,4) not null,
  reason text,
  user_id uuid,
  op_id uuid,
  created_at timestamptz not null default now()
);
create trigger cost_adjustments_append_only before update or delete on public.cost_adjustments
  for each row execute function app.block_mutation();

-- RLS
do $$
declare t text;
begin
  foreach t in array array['stock_documents','inventory_transactions','inventory_balances','shop_variant_stock',
     'stock_discrepancies','discrepancy_resolutions','stock_counts','stock_count_lines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.is_member(organization_id)))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
  foreach t in array array['reconciliation_runs','reconciliation_findings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.has_perm(organization_id, null, ''stock.adjust'')))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
  foreach t in array array['variant_costs','inventory_transaction_costs','cost_adjustments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.has_perm(organization_id, null, ''cost.view'')))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

insert into app.pull_entities (entity, shop_scoped, restricted) values
  ('stock_documents', true, false), ('inventory_balances', true, false), ('stock_discrepancies', true, false),
  ('stock_counts', true, false), ('variant_costs', true, true);

-- ---------------------------------------------------------------------------
-- Posting primitives
-- ---------------------------------------------------------------------------
create function app.validate_location(p_org uuid, p_shop uuid, p_loc uuid) returns public.locations
language plpgsql security definer set search_path = '' as $$
declare v public.locations%rowtype;
begin
  select * into v from public.locations where id = p_loc and organization_id = p_org;
  if not found then perform app.fail('conflict:invalid_reference', 'Location does not exist.'); end if;
  if v.shop_id <> p_shop then perform app.fail('rejected:invalid_reference', 'Location is in another shop.'); end if;
  if v.archived_at is not null then
    perform app.fail('conflict:archived_reference', 'Location ' || v.name || ' was archived. Choose another or restore it.',
                     jsonb_build_object('locationId', p_loc));
  end if;
  if not v.holds_stock then perform app.fail('rejected:location_holds_no_stock', 'Location ' || v.name || ' does not hold stock.'); end if;
  return v;
end $$;

create function app.validate_variant(p_org uuid, p_variant uuid, p_batch uuid, p_require_live boolean default true)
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
  if v.track_batch and p_batch is null then
    perform app.fail('rejected:batch_required', v.name || ' needs a batch.', null);
  end if;
end $$;

create function app.balance_qty(p_loc uuid, p_variant uuid, p_batch uuid, p_cond public.stock_condition) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce((select qty from public.inventory_balances where location_id = p_loc and variant_id = p_variant
                   and batch_id is not distinct from p_batch and condition = p_cond), 0);
$$;

create function app.ensure_doc(p_ctx jsonb, p_doc uuid, p_type text, p_reference text, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  if p_doc is null then perform app.fail('rejected:invalid_payload', 'documentId missing'); end if;
  if exists (select 1 from public.stock_documents where id = p_doc) then
    perform app.fail('conflict:duplicate', 'This stock document already exists.', null);
  end if;
  insert into public.stock_documents (id, organization_id, shop_id, type, reference, reason, approved_by, op_id, device_id,
                                      created_by, occurred_at)
  values (p_doc, (p_ctx->>'orgId')::uuid, (p_ctx->>'shopId')::uuid, p_type, left(p_reference, 120), left(p_reason, 500),
          nullif(p_ctx->>'approver', '')::uuid, (p_ctx->>'opId')::uuid, (p_ctx->>'deviceId')::uuid,
          (p_ctx->>'actor')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  perform app.log_change((p_ctx->>'orgId')::uuid, (p_ctx->>'shopId')::uuid, 'stock_documents', p_doc);
  return p_doc;
end $$;

create function app.bump_balance(p_org uuid, p_shop uuid, p_loc uuid, p_variant uuid, p_batch uuid,
                                 p_cond public.stock_condition, p_delta numeric) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_delta < 0 then
    -- decrements update the existing row (an INSERT would fail the qty >= 0 check before ON CONFLICT is resolved)
    update public.inventory_balances set qty = qty + p_delta, change_seq = app.cur_seq(), updated_at = now()
     where location_id = p_loc and variant_id = p_variant and batch_id is not distinct from p_batch and condition = p_cond
    returning id into v_id;
    if v_id is null then raise exception 'balance row missing for decrement'; end if;
    perform app.log_change(p_org, p_shop, 'inventory_balances', v_id);
    return;
  end if;
  insert into public.inventory_balances (organization_id, shop_id, location_id, variant_id, batch_id, condition, qty, change_seq)
  values (p_org, p_shop, p_loc, p_variant, p_batch, p_cond, p_delta, app.cur_seq())
  on conflict (location_id, variant_id, batch_id, condition) do update
    set qty = public.inventory_balances.qty + p_delta, change_seq = app.cur_seq(), updated_at = now()
  returning id into v_id;
  perform app.log_change(p_org, p_shop, 'inventory_balances', v_id);
end $$;

create function app.bump_on_hand(p_org uuid, p_shop uuid, p_variant uuid, p_delta numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.shop_variant_stock set on_hand = on_hand + p_delta where shop_id = p_shop and variant_id = p_variant;
  if not found then
    insert into public.shop_variant_stock (shop_id, variant_id, organization_id, on_hand) values (p_shop, p_variant, p_org, p_delta);
  end if;
end $$;

create function app.current_avg_cost(p_shop uuid, p_variant uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select avg_cost from public.variant_costs where shop_id = p_shop and variant_id = p_variant;
$$;

-- One ledger movement. Fails with insufficient_stock (conflict) if the source cannot cover it.
create function app.post_move(p_ctx jsonb, p_doc uuid, p_type text, p_variant uuid, p_batch uuid, p_qty numeric,
                              p_from uuid, p_from_cond public.stock_condition, p_to uuid, p_to_cond public.stock_condition,
                              p_discrepancy uuid default null, p_ref_item uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid; v_have numeric; v_id uuid;
        v_cost numeric; v_name text;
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

create function app.cond(p jsonb, k text, p_default public.stock_condition default 'sellable') returns public.stock_condition
language plpgsql immutable as $$
begin
  return coalesce(nullif(p->>k, '')::public.stock_condition, p_default);
exception when invalid_text_representation then
  perform app.fail('rejected:invalid_payload', 'Unknown stock condition'); return null;
end $$;

-- Adjustments, write-offs and condition changes need stock.adjust from the actor or a named approver (Q12)
create function app.require_adjust_approval(p_ctx jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
begin
  if coalesce((p_ctx->>'override')::boolean, false) then return; end if;
  if app.user_has_perm((p_ctx->>'actor')::uuid, v_org, v_shop, 'stock.adjust') then return; end if;
  if p_ctx->>'approver' is not null and app.user_has_perm((p_ctx->>'approver')::uuid, v_org, v_shop, 'stock.adjust') then
    return;
  end if;
  perform app.fail('conflict:approval_required', 'This change needs approval by a Manager. Your entry is saved.', null);
end $$;

-- ---------------------------------------------------------------------------
-- Stock operations. Lines are all-or-nothing: one bad line holds the whole document.
-- ---------------------------------------------------------------------------
-- stock.in { documentId, reference, reason, lines: [{variantId, batchId, locationId, condition, qty}] }
create function app.op_stock_in(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid;
begin
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'stock_in', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    perform app.validate_variant(v_org, v_var, v_batch);
    perform app.validate_location(v_org, v_shop, v_loc);
    perform app.post_move(p_ctx, v_doc, coalesce(nullif(v_p->>'kind', ''), 'stock_in'), v_var, v_batch,
                          app.req_qty(l, 'qty'), null, null, v_loc, app.cond(l, 'condition'));
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;

-- stock.out { documentId, reason, lines: [{variantId, batchId, locationId, condition, qty}] }  (write-off / own use)
create function app.op_stock_out(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid;
begin
  perform app.require_adjust_approval(p_ctx);
  perform app.req_text(v_p, 'reason', 500);
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'stock_out', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    perform app.validate_variant(v_org, v_var, v_batch, false);
    perform app.validate_location(v_org, v_shop, v_loc);
    perform app.post_move(p_ctx, v_doc, 'stock_out', v_var, v_batch, app.req_qty(l, 'qty'),
                          v_loc, app.cond(l, 'condition'), null, null);
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;

-- stock.transfer { documentId, reference, lines: [{variantId, batchId, fromLocationId, toLocationId, condition, qty}] }
create function app.op_stock_transfer(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_from uuid; v_to uuid; v_cond public.stock_condition;
begin
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'transfer', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId');
    v_from := app.req_uuid(l, 'fromLocationId'); v_to := app.req_uuid(l, 'toLocationId');
    if v_from = v_to then perform app.fail('rejected:invalid_payload', 'Source and destination are the same'); end if;
    perform app.validate_variant(v_org, v_var, v_batch, false);
    perform app.validate_location(v_org, v_shop, v_from);
    perform app.validate_location(v_org, v_shop, v_to);
    v_cond := app.cond(l, 'condition');
    perform app.post_move(p_ctx, v_doc, 'transfer', v_var, v_batch, app.req_qty(l, 'qty'), v_from, v_cond, v_to, v_cond);
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;

-- stock.adjust { documentId, reason, lines: [{variantId, batchId, locationId, condition, delta}] } signed delta
create function app.op_stock_adjust(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid; v_delta numeric; v_cond public.stock_condition;
begin
  perform app.require_adjust_approval(p_ctx);
  perform app.req_text(v_p, 'reason', 500);
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'adjustment', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    v_cond := app.cond(l, 'condition');
    begin v_delta := (l->>'delta')::numeric;
    exception when invalid_text_representation then perform app.fail('rejected:invalid_quantity', 'Invalid delta'); end;
    if v_delta is null or v_delta = 0 or v_delta <> round(v_delta, 3) then
      perform app.fail('rejected:invalid_quantity', 'Adjustment must be a non-zero quantity'); end if;
    perform app.validate_variant(v_org, v_var, v_batch, false);
    perform app.validate_location(v_org, v_shop, v_loc);
    if v_delta > 0 then
      perform app.post_move(p_ctx, v_doc, 'adjust_in', v_var, v_batch, v_delta, null, null, v_loc, v_cond);
    else
      perform app.post_move(p_ctx, v_doc, 'adjust_out', v_var, v_batch, -v_delta, v_loc, v_cond, null, null);
    end if;
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;

-- stock.condition { documentId, reason, lines: [{variantId, batchId, locationId, toLocationId?, fromCondition, toCondition, qty}] }
create function app.op_stock_condition(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid; v_to uuid; v_fc public.stock_condition; v_tc public.stock_condition;
begin
  perform app.require_adjust_approval(p_ctx);
  perform app.req_text(v_p, 'reason', 500);
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'condition', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    v_to := coalesce(app.opt_uuid(l, 'toLocationId'), v_loc);
    v_fc := app.cond(l, 'fromCondition'); v_tc := app.cond(l, 'toCondition');
    if v_fc = v_tc and v_to = v_loc then perform app.fail('rejected:invalid_payload', 'Nothing changes'); end if;
    perform app.validate_variant(v_org, v_var, v_batch, false);
    perform app.validate_location(v_org, v_shop, v_loc);
    if v_to <> v_loc then perform app.validate_location(v_org, v_shop, v_to); end if;
    perform app.post_move(p_ctx, v_doc, 'condition', v_var, v_batch, app.req_qty(l, 'qty'), v_loc, v_fc, v_to, v_tc);
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;

-- stock.count { countId, documentId, locationId, lines: [{variantId, batchId, condition, expected, counted}] }
-- If the server's quantity differs from what the device saw, the count is held (recount or approve explicitly).
create function app.op_stock_count(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_loc uuid := app.req_uuid(v_p, 'locationId'); v_count uuid := app.req_uuid(v_p, 'countId'); v_doc uuid;
        l jsonb; v_var uuid; v_batch uuid; v_cond public.stock_condition; v_server numeric; v_expected numeric;
        v_counted numeric; v_stale jsonb := '[]'::jsonb; v_has_var boolean := false;
        v_accept boolean := coalesce((v_p->>'acceptServerDifference')::boolean, false) or coalesce((p_ctx->>'override')::boolean, false);
begin
  perform app.validate_location(v_org, v_shop, v_loc);
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_cond := app.cond(l, 'condition');
    perform app.validate_variant(v_org, v_var, v_batch, false);
    v_server := app.balance_qty(v_loc, v_var, v_batch, v_cond);
    v_expected := (l->>'expected')::numeric; v_counted := (l->>'counted')::numeric;
    if v_counted is null or v_counted < 0 or v_counted <> round(v_counted, 3) then
      perform app.fail('rejected:invalid_quantity', 'Counted quantity must be zero or more'); end if;
    if v_server <> v_expected then
      v_stale := v_stale || jsonb_build_array(jsonb_build_object('variantId', v_var, 'batchId', v_batch,
                   'condition', v_cond, 'deviceExpected', v_expected, 'serverQty', v_server, 'counted', v_counted));
    end if;
    if v_counted <> v_server then v_has_var := true; end if;
  end loop;
  if jsonb_array_length(v_stale) > 0 and not v_accept then
    perform app.fail('conflict:count_stale', 'Stock changed at this location after the count started. Recount, or approve the difference.',
                     jsonb_build_object('lines', v_stale));
  end if;
  if v_has_var then perform app.require_adjust_approval(p_ctx); end if;
  v_doc := app.ensure_doc(p_ctx, coalesce(app.opt_uuid(v_p, 'documentId'), v_count), 'count', 'Count', v_p->>'reason');
  insert into public.stock_counts (id, organization_id, shop_id, location_id, document_id, counted_by, approved_by, op_id, occurred_at)
  values (v_count, v_org, v_shop, v_loc, v_doc, (p_ctx->>'actor')::uuid, nullif(p_ctx->>'approver', '')::uuid,
          (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := (l->>'variantId')::uuid; v_batch := app.opt_uuid(l, 'batchId'); v_cond := app.cond(l, 'condition');
    v_server := app.balance_qty(v_loc, v_var, v_batch, v_cond); v_counted := (l->>'counted')::numeric;
    insert into public.stock_count_lines (organization_id, count_id, variant_id, batch_id, condition, expected_device,
                                          expected_server, counted, variance)
    values (v_org, v_count, v_var, v_batch, v_cond, coalesce((l->>'expected')::numeric, 0), v_server, v_counted, v_counted - v_server);
    if v_counted > v_server then
      perform app.post_move(p_ctx, v_doc, 'count_gain', v_var, v_batch, v_counted - v_server, null, null, v_loc, v_cond);
    elsif v_counted < v_server then
      perform app.post_move(p_ctx, v_doc, 'count_loss', v_var, v_batch, v_server - v_counted, v_loc, v_cond, null, null);
    end if;
  end loop;
  perform app.log_change(v_org, v_shop, 'stock_counts', v_count);
  return jsonb_build_object('countId', v_count, 'documentId', v_doc);
end $$;

-- discrepancy.resolve { discrepancyId, documentId, method, qty, locationId, note }
-- found_stock / missed_delivery: posts the late inflow and the sale outflow, linked to the discrepancy.
-- unexplained: Manager closes it with a reason; the gap stays on record.
create function app.op_discrepancy_resolve(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_d public.stock_discrepancies%rowtype; v_method text := v_p->>'method'; v_qty numeric; v_loc uuid;
        v_doc uuid; v_in uuid; v_out uuid; v_open numeric;
begin
  perform app.require_adjust_approval(p_ctx);
  select * into v_d from public.stock_discrepancies where id = app.req_uuid(v_p, 'discrepancyId') and organization_id = v_org
    for update;
  if not found then perform app.fail('conflict:invalid_reference', 'Discrepancy not found'); end if;
  if v_d.status in ('resolved','closed_unexplained') then
    perform app.fail('conflict:already_resolved', 'This discrepancy is already closed.', to_jsonb(v_d)); end if;
  v_open := v_d.qty_short - v_d.qty_resolved;
  perform app.req_text(v_p, 'note', 500);
  if v_method = 'unexplained' then
    insert into public.discrepancy_resolutions (organization_id, discrepancy_id, qty, method, user_id, note, op_id)
    values (v_org, v_d.id, 0, 'unexplained', (p_ctx->>'actor')::uuid, v_p->>'note', (p_ctx->>'opId')::uuid);
    update public.stock_discrepancies set status = 'closed_unexplained', note = v_p->>'note', resolved_at = now() where id = v_d.id;
  elsif v_method in ('found_stock','missed_delivery') then
    v_qty := app.req_qty(v_p, 'qty');
    if v_qty > v_open then perform app.fail('rejected:invalid_quantity', 'More than the open shortfall (' || v_open || ')'); end if;
    v_loc := coalesce(app.opt_uuid(v_p, 'locationId'), v_d.location_id);
    perform app.validate_location(v_org, v_shop, v_loc);
    v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'discrepancy', 'Discrepancy ' || left(v_d.id::text, 8), v_p->>'note');
    v_in := app.post_move(p_ctx, v_doc, v_method, v_d.variant_id, v_d.batch_id, v_qty, null, null, v_loc, 'sellable', v_d.id);
    v_out := app.post_move(p_ctx, v_doc, 'sale_shortfall', v_d.variant_id, v_d.batch_id, v_qty, v_loc, 'sellable', null, null, v_d.id);
    insert into public.discrepancy_resolutions (organization_id, discrepancy_id, qty, method, inbound_txn_id, outbound_txn_id,
                                                user_id, note, op_id)
    values (v_org, v_d.id, v_qty, v_method, v_in, v_out, (p_ctx->>'actor')::uuid, v_p->>'note', (p_ctx->>'opId')::uuid);
    update public.stock_discrepancies set qty_resolved = qty_resolved + v_qty,
      status = case when qty_resolved + v_qty >= qty_short then 'resolved' else 'partly_resolved' end,
      resolved_at = case when qty_resolved + v_qty >= qty_short then now() end
    where id = v_d.id;
  else
    perform app.fail('rejected:invalid_payload', 'Unknown resolution method');
  end if;
  perform app.log_change(v_org, v_shop, 'stock_discrepancies', v_d.id);
  return jsonb_build_object('discrepancyId', v_d.id);
end $$;

-- ---------------------------------------------------------------------------
-- Cost operations (sent only with a cost.view user's own session; stored encrypted on the device)
-- ---------------------------------------------------------------------------
create function app.apply_cost_receipt(p_ctx jsonb, p_variant uuid, p_qty numeric, p_unit_cost numeric, p_ref text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_on_hand numeric; v_old numeric; v_prev numeric; v_part numeric; v_new numeric; v_id uuid;
begin
  select on_hand into v_on_hand from public.shop_variant_stock where shop_id = v_shop and variant_id = p_variant;
  v_old := app.current_avg_cost(v_shop, p_variant);
  v_on_hand := coalesce(v_on_hand, 0);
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

-- cost.assign { documentId, lines: [{variantId, unitCost}] } for an inbound stock document
create function app.op_cost_assign(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_doc uuid := app.req_uuid(v_p, 'documentId');
        l jsonb; v_var uuid; v_cost numeric; v_qty numeric;
begin
  if not exists (select 1 from public.stock_documents where id = v_doc and organization_id = v_org) then
    perform app.fail('conflict:invalid_reference', 'Stock document not found'); end if;
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId');
    v_cost := (l->>'unitCost')::numeric;
    if v_cost is null or v_cost < 0 or v_cost <> round(v_cost, 4) then perform app.fail('rejected:invalid_amount', 'Invalid cost'); end if;
    select coalesce(sum(qty), 0) into v_qty from public.inventory_transactions
      where document_id = v_doc and variant_id = v_var and to_location_id is not null and from_location_id is null;
    if v_qty = 0 then perform app.fail('rejected:invalid_reference', 'No inbound line for this product in the document'); end if;
    if exists (select 1 from public.inventory_transaction_costs c join public.inventory_transactions t on t.id = c.transaction_id
               where t.document_id = v_doc and t.variant_id = v_var and not c.provisional) then
      perform app.fail('conflict:cost_already_assigned', 'Cost was already entered for this line.'); end if;
    update public.inventory_transaction_costs c set unit_cost = v_cost, provisional = false, updated_at = now()
      from public.inventory_transactions t where t.id = c.transaction_id and t.document_id = v_doc and t.variant_id = v_var
      and t.to_location_id is not null and t.from_location_id is null;
    perform app.apply_cost_receipt(p_ctx, v_var, v_qty, v_cost, v_doc::text);
  end loop;
  return '{}'::jsonb;
end $$;

-- cost.set_average { variantId, avgCost, reason } opening cost or correction
create function app.op_cost_set_average(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_var uuid := app.req_uuid(v_p, 'variantId'); v_cost numeric := (v_p->>'avgCost')::numeric; v_old numeric; v_id uuid;
begin
  perform app.check_ref('product_variants', v_org, v_var, 'Variant');
  if v_cost is null or v_cost < 0 then perform app.fail('rejected:invalid_amount', 'Invalid cost'); end if;
  perform app.req_text(v_p, 'reason', 300);
  v_old := app.current_avg_cost(v_shop, v_var);
  insert into public.variant_costs (organization_id, shop_id, variant_id, avg_cost, last_cost)
  values (v_org, v_shop, v_var, v_cost, v_cost)
  on conflict (shop_id, variant_id) do update set avg_cost = v_cost, updated_at = now() returning id into v_id;
  insert into public.cost_adjustments (organization_id, shop_id, variant_id, reference, old_cost, new_cost, reason, user_id, op_id)
  values (v_org, v_shop, v_var, 'manual', v_old, v_cost, v_p->>'reason', (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  perform app.log_change(v_org, v_shop, 'variant_costs', v_id);
  return '{}'::jsonb;
end $$;

insert into app.op_types (type, perm, is_stock, is_cost) values
  ('stock.in','stock.move', true, false), ('stock.out','stock.move', true, false),
  ('stock.transfer','stock.move', true, false), ('stock.adjust','stock.move', true, false),
  ('stock.condition','stock.move', true, false), ('stock.count','stock.move', true, false),
  ('discrepancy.resolve','stock.move', true, false),
  ('cost.assign','cost.view', false, true), ('cost.set_average','cost.view', false, true);

-- ---------------------------------------------------------------------------
-- Reconciliation (REC-1, REC-2): reports, never silently fixes
-- ---------------------------------------------------------------------------
create function public.run_reconciliation(p_shop uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_shop public.shops%rowtype; v_run uuid; v_n int := 0; r record;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_shop.organization_id, p_shop, 'stock.adjust');
  insert into public.reconciliation_runs (organization_id, shop_id, kind, started_by)
  values (v_shop.organization_id, p_shop, 'ledger_vs_balances', auth.uid()) returning id into v_run;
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
  -- 2. on-hand lock rows vs balances
  for r in
    select coalesce(s.variant_id, b.variant_id) variant_id, coalesce(b.q, 0) expected, coalesce(s.on_hand, 0) actual
    from public.shop_variant_stock s
    full join (select variant_id, sum(qty) q from public.inventory_balances where shop_id = p_shop group by 1) b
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

-- Owner-approved fix: cached balance set to the ledger sum, audited. The ledger is never changed.
create function public.approve_reconciliation_fix(p_finding uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.reconciliation_findings%rowtype; v_shop uuid; v_id uuid;
begin
  select * into v from public.reconciliation_findings where id = p_finding;
  if not found then perform app.deny('not_found'); end if;
  select shop_id into v_shop from public.reconciliation_runs where id = v.run_id;
  perform app.require_perm(v.organization_id, v_shop, 'org.manage');
  if coalesce(trim(p_note), '') = '' then perform app.deny('reason_required'); end if;
  if v.status <> 'open' then perform app.deny('finding_not_open'); end if;
  perform 1 from public.org_sync_state where organization_id = v.organization_id for update;
  perform app.next_seq(v.organization_id);
  if v.kind = 'balance_mismatch' then
    insert into public.inventory_balances (organization_id, shop_id, location_id, variant_id, batch_id, condition, qty, change_seq)
    values (v.organization_id, v_shop, (v.detail->>'locationId')::uuid, (v.detail->>'variantId')::uuid,
            nullif(v.detail->>'batchId', '')::uuid, (v.detail->>'condition')::public.stock_condition, v.expected, app.cur_seq())
    on conflict (location_id, variant_id, batch_id, condition) do update set qty = v.expected, change_seq = app.cur_seq(), updated_at = now()
    returning id into v_id;
    perform app.log_change(v.organization_id, v_shop, 'inventory_balances', v_id);
  elsif v.kind = 'on_hand_mismatch' then
    update public.shop_variant_stock set on_hand = v.expected where shop_id = v_shop and variant_id = (v.detail->>'variantId')::uuid;
  else
    perform app.deny('finding_needs_manual_correction');
  end if;
  update public.reconciliation_findings set status = 'fixed', resolved_by = auth.uid(), resolved_at = now(), note = p_note where id = p_finding;
  perform app.audit(v.organization_id, v_shop, auth.uid(), null, null, 'reconciliation.fix', 'reconciliation_findings',
                    p_finding::text, jsonb_build_object('actual', v.actual), jsonb_build_object('expected', v.expected, 'note', p_note));
end $$;
