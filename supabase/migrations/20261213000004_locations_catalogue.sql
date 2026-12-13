-- Smart Shop OS: locations and catalogue, with their operation handlers.

create type public.stock_condition as enum ('sellable','damaged','expired','quarantined');

create table public.location_types (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 40),
  rank int not null default 0,
  archived_at timestamptz,
  version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

create table public.locations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  parent_id uuid,
  type_id uuid,
  code text not null check (code ~ '^[A-Za-z0-9._-]{1,16}$'),
  name text not null check (length(trim(name)) between 1 and 80),
  description text,
  kind text not null default 'storage' check (kind in ('storage','receiving','transit')),
  holds_stock boolean not null default true,
  capacity numeric(14,3) check (capacity is null or capacity > 0),
  sort_order int not null default 0,
  archived_at timestamptz,
  version int not null default 1,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  foreign key (organization_id, parent_id) references public.locations(organization_id, id),
  foreign key (organization_id, type_id) references public.location_types(organization_id, id)
);
create unique index locations_code_unique on public.locations (shop_id, parent_id, lower(code)) nulls not distinct
  where archived_at is null;
create index on public.locations (organization_id, shop_id);
create index on public.locations (parent_id);

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  parent_id uuid,
  name text not null check (length(trim(name)) between 1 and 80),
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, parent_id) references public.categories(organization_id, id)
);
create unique index categories_name_unique on public.categories (organization_id, parent_id, lower(name)) nulls not distinct
  where archived_at is null;

create table public.brands (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 80),
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);
create unique index brands_name_unique on public.brands (organization_id, lower(name)) where archived_at is null;

create table public.units (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 20),
  allow_decimal boolean not null default false,
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);
create unique index units_name_unique on public.units (organization_id, lower(name)) where archived_at is null;

create table public.tax_categories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 60),
  hsn_code text check (hsn_code is null or hsn_code ~ '^[0-9]{2,8}$'),
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

-- rates are data with validity periods, never code
create table public.tax_rates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  tax_category_id uuid not null,
  rate numeric(5,2) not null check (rate >= 0 and rate <= 100),
  components jsonb not null default '{}'::jsonb,
  valid_from date not null,
  valid_to date,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, tax_category_id) references public.tax_categories(organization_id, id),
  check (valid_to is null or valid_to >= valid_from)
);
create index on public.tax_rates (tax_category_id, valid_from);

create table public.shop_tax_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  registration text not null default 'unconfirmed'
    check (registration in ('unconfirmed','unregistered','composition','regular')),
  gstin text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  state_code text,
  price_mode text not null default 'inclusive' check (price_mode in ('inclusive','exclusive')),
  valid_from date not null default current_date,
  version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (shop_id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 160),
  description text,
  category_id uuid, brand_id uuid, unit_id uuid, tax_category_id uuid,
  hsn_code text check (hsn_code is null or hsn_code ~ '^[0-9]{2,8}$'),
  track_batch boolean not null default false,
  track_expiry boolean not null default false,
  image_path text,
  archived_at timestamptz, version int not null default 1,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, category_id) references public.categories(organization_id, id),
  foreign key (organization_id, brand_id) references public.brands(organization_id, id),
  foreign key (organization_id, unit_id) references public.units(organization_id, id),
  foreign key (organization_id, tax_category_id) references public.tax_categories(organization_id, id)
);
create index products_name_trgm on public.products using gin (name extensions.gin_trgm_ops);
create index on public.products (organization_id, category_id);

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  product_id uuid not null,
  is_default boolean not null default false,
  name text,                                   -- null for the hidden default variant
  sku text not null check (length(sku) between 1 and 40),
  attributes jsonb not null default '{}'::jsonb,
  selling_price numeric(14,2) not null default 0 check (selling_price >= 0),
  mrp numeric(14,2) check (mrp is null or mrp >= 0),
  price_includes_tax boolean not null default true,
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, product_id) references public.products(organization_id, id)
);
create unique index variants_sku_unique on public.product_variants (organization_id, lower(sku));
create unique index variants_one_default on public.product_variants (product_id) where is_default;
create index on public.product_variants (product_id);

create table public.product_barcodes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  variant_id uuid not null,
  barcode text not null check (barcode ~ '^[A-Za-z0-9-]{3,48}$'),
  created_at timestamptz not null default now(),
  unique (organization_id, barcode),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id)
);
create index on public.product_barcodes (variant_id);

create table public.shop_variant_settings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  variant_id uuid not null,
  min_stock numeric(14,3) not null default 0 check (min_stock >= 0),
  max_stock numeric(14,3) check (max_stock is null or max_stock >= 0),
  reorder_qty numeric(14,3) not null default 0 check (reorder_qty >= 0),
  default_location_id uuid,
  version int not null default 1,
  updated_at timestamptz not null default now(),
  unique (shop_id, variant_id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id),
  foreign key (organization_id, default_location_id) references public.locations(organization_id, id)
);

create table public.batches (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  variant_id uuid not null,
  batch_no text not null check (length(batch_no) between 1 and 40),
  expiry_date date,
  mrp numeric(14,2),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (variant_id, batch_no),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id)
);
create index on public.batches (expiry_date);

-- ---------------------------------------------------------------------------
-- RLS: members read; nobody writes directly
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['location_types','locations','categories','brands','units','tax_categories','tax_rates',
    'shop_tax_profiles','products','product_variants','product_barcodes','shop_variant_settings','batches'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.is_member(organization_id)))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
    insert into app.pull_entities (entity, shop_scoped) values (t, t in ('locations','shop_tax_profiles','shop_variant_settings'));
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Defaults for new organizations and shops
-- ---------------------------------------------------------------------------
create function app.seed_shop_defaults(p_org uuid, p_shop uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.locations (organization_id, shop_id, code, name, kind, sort_order)
  values (p_org, p_shop, 'RCV', 'Receiving', 'receiving', -2) returning id into v_id;
  perform app.log_change(p_org, p_shop, 'locations', v_id);
  insert into public.locations (organization_id, shop_id, code, name, kind, sort_order)
  values (p_org, p_shop, 'TRANSIT', 'In transit', 'transit', -1) returning id into v_id;
  perform app.log_change(p_org, p_shop, 'locations', v_id);
  insert into public.shop_tax_profiles (organization_id, shop_id) values (p_org, p_shop) returning id into v_id;
  perform app.log_change(p_org, p_shop, 'shop_tax_profiles', v_id);
end $$;

create function app.seed_org_defaults(p_org uuid, p_shop uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record; v_id uuid;
begin
  for r in select * from (values ('Floor',1),('Wall',2),('Block',3),('Shelf',4)) t(n, k) loop
    insert into public.location_types (organization_id, name, rank) values (p_org, r.n, r.k) returning id into v_id;
    perform app.log_change(p_org, null, 'location_types', v_id);
  end loop;
  for r in select * from (values ('pcs',false),('kg',true),('g',true),('litre',true),('ml',true),('box',false),('m',true)) t(n, d) loop
    insert into public.units (organization_id, name, allow_decimal) values (p_org, r.n, r.d) returning id into v_id;
    perform app.log_change(p_org, null, 'units', v_id);
  end loop;
  insert into public.tax_categories (organization_id, name) values (p_org, 'No tax') returning id into v_id;
  perform app.log_change(p_org, null, 'tax_categories', v_id);
  insert into public.tax_rates (organization_id, tax_category_id, rate, valid_from) values (p_org, v_id, 0, '2000-01-01')
    returning id into v_id;
  perform app.log_change(p_org, null, 'tax_rates', v_id);
  perform app.seed_shop_defaults(p_org, p_shop);
  perform app.seed_finance_defaults(p_org);
end $$;

-- ---------------------------------------------------------------------------
-- Generic merge for master-data edits.
-- payload: { id, fields: {...}, base: {...} | null }
--   create when the row does not exist (base null);
--   update merges field by field: a field changed on the server since `base` and set differently
--   by the device is a conflict ("same field edited"); different fields merge.
-- Returns the row after the change.
-- ---------------------------------------------------------------------------
create function app.upsert_entity(p_ctx jsonb, p_table text, p_allowed text[], p_extra jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_payload jsonb := p_ctx->'payload';
  v_org uuid := (p_ctx->>'orgId')::uuid;
  v_id uuid := app.req_uuid(v_payload, 'id');
  v_fields jsonb := '{}'::jsonb; v_base jsonb := v_payload->'base'; v_cur jsonb; v_merged jsonb := '{}'::jsonb;
  k text; v_conflicts text[] := '{}'; v_cols text; v_sets text; v_row jsonb;
begin
  if jsonb_typeof(v_payload->'fields') is distinct from 'object' then
    perform app.fail('rejected:invalid_payload', 'fields missing');
  end if;
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_fields
  from jsonb_each(v_payload->'fields') where key = any(p_allowed);
  execute format('select to_jsonb(t) from public.%I t where t.id = $1', p_table) into v_cur using v_id;

  if v_cur is null then
    v_merged := v_fields || p_extra || jsonb_build_object('id', v_id, 'organization_id', v_org);
    select string_agg(quote_ident(key), ',') into v_cols from jsonb_object_keys(v_merged) key;
    execute format('insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1)',
                   p_table, v_cols, v_cols, p_table) using v_merged;
  else
    if (v_cur->>'organization_id')::uuid <> v_org then perform app.fail('rejected:invalid_reference', 'Not found'); end if;
    for k in select jsonb_object_keys(v_fields) loop
      if v_cur->k is not distinct from v_fields->k then continue; end if;
      if v_base is null or not (v_base ? k) or v_cur->k is not distinct from v_base->k then
        v_merged := v_merged || jsonb_build_object(k, v_fields->k);
      else
        v_conflicts := v_conflicts || k;
      end if;
    end loop;
    if array_length(v_conflicts, 1) > 0 then
      perform app.fail('conflict:same_field_edited',
        'Someone else changed ' || array_to_string(v_conflicts, ', ') || ' after this edit was made. Your entry is saved.',
        jsonb_build_object('current', v_cur, 'fields', to_jsonb(v_conflicts)));
    end if;
    if v_merged <> '{}'::jsonb then
      select string_agg(format('%I = r.%I', key, key), ', ') into v_sets from jsonb_object_keys(v_merged) key;
      execute format('update public.%I t set %s, version = t.version + 1, updated_at = now() '
                     'from jsonb_populate_record(null::public.%I, $1) r where t.id = $2', p_table, v_sets, p_table)
        using v_merged, v_id;
    end if;
  end if;
  execute format('select to_jsonb(t) from public.%I t where t.id = $1', p_table) into v_row using v_id;
  perform app.log_change(v_org, (v_row->>'shop_id')::uuid, p_table, v_id);
  return v_row;
exception
  when unique_violation then
    perform app.fail('conflict:duplicate', 'A record with the same name or code already exists.',
                     jsonb_build_object('constraint', sqlerrm));
  when foreign_key_violation then
    perform app.fail('conflict:invalid_reference', 'A referenced record does not exist.', null);
  when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
    perform app.fail('rejected:invalid_payload', 'Invalid value: ' || sqlerrm, null);
end $$;

-- verifies that an id refers to a live record of this organization
create function app.check_ref(p_table text, p_org uuid, p_id uuid, p_label text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  if p_id is null then return null; end if;
  execute format('select to_jsonb(t) from public.%I t where t.id = $1 and t.organization_id = $2', p_table)
    into v using p_id, p_org;
  if v is null then perform app.fail('conflict:invalid_reference', p_label || ' does not exist.', null); end if;
  if v ? 'archived_at' and v->>'archived_at' is not null then
    perform app.fail('conflict:archived_reference', p_label || ' was archived. Choose another or restore it.',
                     jsonb_build_object('id', p_id));
  end if;
  return v;
end $$;

-- ---------------------------------------------------------------------------
-- Locations
-- ---------------------------------------------------------------------------
create function app.op_location_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
  v_p jsonb := p_ctx->'payload'; v_f jsonb := v_p->'fields'; v_id uuid := app.req_uuid(v_p, 'id');
  v_parent uuid; v_par jsonb; v_cur public.locations%rowtype; v_row jsonb;
begin
  select * into v_cur from public.locations where id = v_id;
  if found and v_cur.shop_id <> v_shop then perform app.fail('rejected:invalid_reference', 'Location belongs to another shop'); end if;
  if found and v_cur.archived_at is not null then
    perform app.fail('conflict:archived_reference', 'This location was archived. Restore it first.', to_jsonb(v_cur));
  end if;
  if v_f ? 'parent_id' then
    v_parent := app.opt_uuid(v_f, 'parent_id');
    if v_parent is not null then
      v_par := app.check_ref('locations', v_org, v_parent, 'Parent location');
      if (v_par->>'shop_id')::uuid <> v_shop then perform app.fail('rejected:invalid_reference', 'Parent is in another shop'); end if;
      if v_par->>'kind' <> 'storage' then perform app.fail('rejected:invalid_parent', 'Only storage locations can contain others'); end if;
      -- cannot move under itself or a descendant
      if exists (with recursive up as (select id, parent_id from public.locations where id = v_parent
                 union all select l.id, l.parent_id from public.locations l join up on l.id = up.parent_id)
                 select 1 from up where id = v_id) then
        perform app.fail('conflict:cycle', 'A location cannot be moved inside itself.', null);
      end if;
    end if;
  end if;
  if v_f ? 'type_id' then perform app.check_ref('location_types', v_org, app.opt_uuid(v_f, 'type_id'), 'Location type'); end if;
  if not found and v_f ? 'kind' and v_f->>'kind' <> 'storage' then
    perform app.fail('rejected:invalid_payload', 'Only storage locations can be created; Receiving and Transit exist already');
  end if;
  v_row := app.upsert_entity(p_ctx, 'locations',
    array['parent_id','type_id','code','name','description','holds_stock','capacity','sort_order'],
    jsonb_build_object('shop_id', v_shop, 'created_by', p_ctx->>'actor'));
  return jsonb_build_object('location', v_row->'id');
end $$;

create function app.op_location_archive(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(p_ctx->'payload', 'id');
        v public.locations%rowtype; v_qty numeric;
begin
  select * into v from public.locations where id = v_id and organization_id = v_org and shop_id = (p_ctx->>'shopId')::uuid;
  if not found then perform app.fail('conflict:invalid_reference', 'Location not found'); end if;
  if v.archived_at is not null then return '{}'::jsonb; end if;
  if v.kind <> 'storage' then perform app.fail('rejected:protected_location', 'Receiving and Transit cannot be archived'); end if;
  if exists (select 1 from public.locations where parent_id = v_id and archived_at is null) then
    perform app.fail('conflict:has_children', 'Archive or move the locations inside it first.', null);
  end if;
  select coalesce(sum(qty), 0) into v_qty from public.inventory_balances where location_id = v_id;
  if v_qty > 0 then
    perform app.fail('conflict:location_holds_stock', 'This location still holds ' || v_qty || ' units. Move them first.',
                     jsonb_build_object('qty', v_qty));
  end if;
  update public.locations set archived_at = now(), version = version + 1, updated_at = now() where id = v_id;
  update public.shop_variant_settings set default_location_id = null where default_location_id = v_id;
  perform app.log_change(v_org, v.shop_id, 'locations', v_id);
  return '{}'::jsonb;
end $$;

create function app.op_location_restore(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(p_ctx->'payload', 'id'); v public.locations%rowtype;
begin
  select * into v from public.locations where id = v_id and organization_id = v_org;
  if not found then perform app.fail('conflict:invalid_reference', 'Location not found'); end if;
  if v.parent_id is not null and exists (select 1 from public.locations where id = v.parent_id and archived_at is not null) then
    perform app.fail('conflict:archived_reference', 'Restore the parent location first.', null);
  end if;
  begin
    update public.locations set archived_at = null, version = version + 1, updated_at = now() where id = v_id;
  exception when unique_violation then
    perform app.fail('conflict:duplicate', 'Another location with this code exists in the same place.', null);
  end;
  perform app.log_change(v_org, v.shop_id, 'locations', v_id);
  return '{}'::jsonb;
end $$;

create function app.op_location_type_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform app.upsert_entity(p_ctx, 'location_types', array['name','rank','archived_at']);
  return '{}'::jsonb;
end $$;

-- ---------------------------------------------------------------------------
-- Catalogue master data
-- ---------------------------------------------------------------------------
create function app.op_category_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_f jsonb := p_ctx->'payload'->'fields';
        v_id uuid := app.req_uuid(p_ctx->'payload', 'id'); v_parent uuid;
begin
  v_parent := app.opt_uuid(v_f, 'parent_id');
  if v_parent is not null then
    perform app.check_ref('categories', v_org, v_parent, 'Parent category');
    if exists (with recursive up as (select id, parent_id from public.categories where id = v_parent
               union all select c.id, c.parent_id from public.categories c join up on c.id = up.parent_id)
               select 1 from up where id = v_id) then
      perform app.fail('conflict:cycle', 'A category cannot be placed inside itself.', null);
    end if;
  end if;
  perform app.upsert_entity(p_ctx, 'categories', array['parent_id','name','archived_at']);
  return '{}'::jsonb;
end $$;

create function app.op_brand_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin perform app.upsert_entity(p_ctx, 'brands', array['name','archived_at']); return '{}'::jsonb; end $$;

create function app.op_unit_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin perform app.upsert_entity(p_ctx, 'units', array['name','allow_decimal','archived_at']); return '{}'::jsonb; end $$;

-- payload: { id, fields: {name, hsn_code}, base, rate?: "18.00", validFrom?: "2027-04-01" }
create function app.op_tax_category_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(v_p, 'id');
        v_rate numeric; v_from date; v_rid uuid;
begin
  perform app.upsert_entity(p_ctx, 'tax_categories', array['name','hsn_code','archived_at']);
  if v_p ? 'rate' then
    v_rate := (v_p->>'rate')::numeric;
    if v_rate < 0 or v_rate > 100 or v_rate <> round(v_rate, 2) then perform app.fail('rejected:invalid_payload', 'Invalid rate'); end if;
    v_from := coalesce((v_p->>'validFrom')::date, (p_ctx->>'occurredAt')::date);
    update public.tax_rates set valid_to = v_from - 1
     where tax_category_id = v_id and valid_to is null and valid_from < v_from;
    -- a rate not yet in force is replaced (sales keep their own snapshot of the rate charged)
    for v_rid in delete from public.tax_rates where tax_category_id = v_id and valid_from >= v_from returning id loop
      perform app.log_change(v_org, null, 'tax_rates', v_rid, 'delete');
    end loop;
    insert into public.tax_rates (organization_id, tax_category_id, rate, valid_from)
    values (v_org, v_id, v_rate, v_from) returning id into v_rid;
    for v_rid in select id from public.tax_rates where tax_category_id = v_id loop
      perform app.log_change(v_org, null, 'tax_rates', v_rid);
    end loop;
  end if;
  return '{}'::jsonb;
end $$;

create function app.op_shop_tax_profile_set(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_f jsonb := p_ctx->'payload'->'fields'; v_shop uuid := (p_ctx->>'shopId')::uuid; v_id uuid;
begin
  -- registration changes are legal facts: Owner (org.manage) only
  if not app.user_has_perm((p_ctx->>'actor')::uuid, (p_ctx->>'orgId')::uuid, v_shop, 'org.manage') then
    perform app.fail('rejected:permission_denied', 'Only the Owner changes tax registration.');
  end if;
  begin
    update public.shop_tax_profiles set
      registration = coalesce(v_f->>'registration', registration),
      gstin = case when v_f ? 'gstin' then nullif(v_f->>'gstin', '') else gstin end,
      state_code = case when v_f ? 'state_code' then v_f->>'state_code' else state_code end,
      price_mode = coalesce(v_f->>'price_mode', price_mode),
      version = version + 1, updated_at = now()
    where shop_id = v_shop returning id into v_id;
  exception when check_violation then
    perform app.fail('rejected:invalid_payload', 'Invalid tax profile value');
  end;
  perform app.log_change((p_ctx->>'orgId')::uuid, v_shop, 'shop_tax_profiles', v_id);
  return '{}'::jsonb;
end $$;

-- ---------------------------------------------------------------------------
-- Products and variants
-- product.create payload: { id, fields: {name, category_id, ...}, variants: [{id, is_default, name, sku,
--   selling_price, mrp, price_includes_tax, attributes, barcodes: [..]}], settings?: {min_stock, reorder_qty, ...} }
-- ---------------------------------------------------------------------------
create function app.check_price_perm(p_ctx jsonb, p_price numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(p_price, 0) <> 0 and not app.user_has_perm((p_ctx->>'actor')::uuid, (p_ctx->>'orgId')::uuid,
       (p_ctx->>'shopId')::uuid, 'catalogue.prices') then
    perform app.fail('rejected:price_permission', 'You may add products but not set prices.', null);
  end if;
end $$;

create function app.product_refs(p_ctx jsonb, p_f jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid;
begin
  if p_f ? 'category_id' then perform app.check_ref('categories', v_org, app.opt_uuid(p_f, 'category_id'), 'Category'); end if;
  if p_f ? 'brand_id' then perform app.check_ref('brands', v_org, app.opt_uuid(p_f, 'brand_id'), 'Brand'); end if;
  if p_f ? 'unit_id' then perform app.check_ref('units', v_org, app.opt_uuid(p_f, 'unit_id'), 'Unit'); end if;
  if p_f ? 'tax_category_id' then perform app.check_ref('tax_categories', v_org, app.opt_uuid(p_f, 'tax_category_id'), 'Tax category'); end if;
end $$;

create function app.upsert_variant(p_ctx jsonb, p_product uuid, p_v jsonb, p_base jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(p_v, 'id'); v_bc text; v_bid uuid;
        v_cur public.product_variants%rowtype;
begin
  select * into v_cur from public.product_variants where id = v_id;
  if found and v_cur.product_id <> p_product then perform app.fail('rejected:invalid_reference', 'Variant of another product'); end if;
  if p_v ? 'selling_price' and (not found or v_cur.selling_price is distinct from (p_v->>'selling_price')::numeric) then
    perform app.check_price_perm(p_ctx, (p_v->>'selling_price')::numeric);
  end if;
  if p_v ? 'mrp' and (not found or v_cur.mrp is distinct from (p_v->>'mrp')::numeric) then
    perform app.check_price_perm(p_ctx, (p_v->>'mrp')::numeric);
  end if;
  if not found and coalesce(p_v->>'sku', '') = '' then
    perform app.fail('rejected:invalid_payload', 'SKU missing (the app generates one)');
  end if;
  perform app.upsert_entity(jsonb_set(p_ctx, '{payload}', jsonb_build_object('id', v_id,
        'fields', p_v - 'id' - 'barcodes', 'base', p_base)),
    'product_variants', array['name','sku','attributes','selling_price','mrp','price_includes_tax','archived_at'],
    jsonb_build_object('product_id', p_product, 'is_default', coalesce((p_v->>'is_default')::boolean, false)));
  if jsonb_typeof(p_v->'barcodes') = 'array' then
    for v_bc in select jsonb_array_elements_text(p_v->'barcodes') loop
      perform app.add_barcode(v_org, v_id, v_bc);
    end loop;
  end if;
  return v_id;
end $$;

create function app.add_barcode(p_org uuid, p_variant uuid, p_code text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_existing uuid; v_id uuid;
begin
  select variant_id into v_existing from public.product_barcodes where organization_id = p_org and barcode = trim(p_code);
  if v_existing = p_variant then return; end if;
  if v_existing is not null then
    perform app.fail('conflict:duplicate_barcode', 'Barcode ' || p_code || ' already belongs to another product.',
                     jsonb_build_object('barcode', p_code, 'variantId', v_existing));
  end if;
  begin
    insert into public.product_barcodes (organization_id, variant_id, barcode) values (p_org, p_variant, trim(p_code))
      returning id into v_id;
  exception when check_violation then
    perform app.fail('rejected:invalid_barcode', 'Barcode must be 3-48 letters, digits or dashes.');
  end;
  perform app.log_change(p_org, null, 'product_barcodes', v_id);
end $$;

create function app.op_product_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_id uuid := app.req_uuid(v_p, 'id'); v_v jsonb; v_defaults int := 0;
begin
  if exists (select 1 from public.products where id = v_id) then
    perform app.fail('conflict:duplicate', 'This product already exists.', null);
  end if;
  perform app.req_text(v_p->'fields', 'name', 160);
  perform app.product_refs(p_ctx, v_p->'fields');
  perform app.upsert_entity(p_ctx, 'products',
    array['name','description','category_id','brand_id','unit_id','tax_category_id','hsn_code','track_batch','track_expiry'],
    jsonb_build_object('created_by', p_ctx->>'actor'));
  if jsonb_typeof(v_p->'variants') <> 'array' or jsonb_array_length(v_p->'variants') = 0 then
    perform app.fail('rejected:invalid_payload', 'A product needs at least its default variant');
  end if;
  for v_v in select jsonb_array_elements(v_p->'variants') loop
    if coalesce((v_v->>'is_default')::boolean, false) then v_defaults := v_defaults + 1; end if;
    perform app.upsert_variant(p_ctx, v_id, v_v, null);
  end loop;
  if v_defaults <> 1 then perform app.fail('rejected:invalid_payload', 'Exactly one default variant is required'); end if;
  if jsonb_typeof(v_p->'settings') = 'object' then
    perform app.set_variant_settings(p_ctx, (select (x->>'id')::uuid from jsonb_array_elements(v_p->'variants') x
                                             where (x->>'is_default')::boolean limit 1), v_p->'settings');
  end if;
  return jsonb_build_object('productId', v_id);
end $$;

-- product.update: { id, fields, base } merge semantics
create function app.op_product_update(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_id uuid := app.req_uuid(p_ctx->'payload', 'id');
begin
  if not exists (select 1 from public.products where id = v_id and organization_id = (p_ctx->>'orgId')::uuid) then
    perform app.fail('conflict:invalid_reference', 'Product not found');
  end if;
  perform app.product_refs(p_ctx, p_ctx->'payload'->'fields');
  perform app.upsert_entity(p_ctx, 'products',
    array['name','description','category_id','brand_id','unit_id','tax_category_id','hsn_code','track_batch','track_expiry',
          'image_path','archived_at']);
  return '{}'::jsonb;
end $$;

-- variant.upsert: { productId, variant: {...}, base }
create function app.op_variant_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_prod jsonb;
begin
  v_prod := app.check_ref('products', (p_ctx->>'orgId')::uuid, app.req_uuid(v_p, 'productId'), 'Product');
  if coalesce((v_p->'variant'->>'is_default')::boolean, false)
     and not exists (select 1 from public.product_variants where id = (v_p->'variant'->>'id')::uuid) then
    perform app.fail('rejected:invalid_payload', 'Only one default variant per product');
  end if;
  perform app.upsert_variant(p_ctx, (v_prod->>'id')::uuid, (v_p->'variant') - 'is_default', v_p->'base');
  return '{}'::jsonb;
end $$;

create function app.op_barcode_add(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_var uuid := app.req_uuid(p_ctx->'payload', 'variantId');
begin
  perform app.check_ref('product_variants', v_org, v_var, 'Variant');
  perform app.add_barcode(v_org, v_var, app.req_text(p_ctx->'payload', 'barcode', 48));
  return '{}'::jsonb;
end $$;

create function app.op_barcode_remove(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid;
begin
  delete from public.product_barcodes where organization_id = v_org and barcode = p_ctx->'payload'->>'barcode'
    and variant_id = app.req_uuid(p_ctx->'payload', 'variantId') returning id into v_id;
  if v_id is not null then perform app.log_change(v_org, null, 'product_barcodes', v_id, 'delete'); end if;
  return '{}'::jsonb;
end $$;

create function app.set_variant_settings(p_ctx jsonb, p_variant uuid, p_s jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid; v_id uuid; v_loc uuid;
begin
  v_loc := app.opt_uuid(p_s, 'default_location_id');
  if v_loc is not null then perform app.check_ref('locations', v_org, v_loc, 'Default location'); end if;
  begin
    insert into public.shop_variant_settings (organization_id, shop_id, variant_id, min_stock, max_stock, reorder_qty,
                                              default_location_id)
    values (v_org, v_shop, p_variant, coalesce((p_s->>'min_stock')::numeric, 0), (p_s->>'max_stock')::numeric,
            coalesce((p_s->>'reorder_qty')::numeric, 0), v_loc)
    on conflict (shop_id, variant_id) do update set
      min_stock = case when p_s ? 'min_stock' then coalesce((p_s->>'min_stock')::numeric, 0) else shop_variant_settings.min_stock end,
      max_stock = case when p_s ? 'max_stock' then (p_s->>'max_stock')::numeric else shop_variant_settings.max_stock end,
      reorder_qty = case when p_s ? 'reorder_qty' then coalesce((p_s->>'reorder_qty')::numeric, 0) else shop_variant_settings.reorder_qty end,
      default_location_id = case when p_s ? 'default_location_id' then v_loc else shop_variant_settings.default_location_id end,
      version = shop_variant_settings.version + 1, updated_at = now()
    returning id into v_id;
  exception when check_violation or invalid_text_representation then
    perform app.fail('rejected:invalid_payload', 'Invalid stock settings');
  end;
  perform app.log_change(v_org, v_shop, 'shop_variant_settings', v_id);
end $$;

create function app.op_variant_settings_set(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_var uuid := app.req_uuid(p_ctx->'payload', 'variantId');
begin
  perform app.check_ref('product_variants', (p_ctx->>'orgId')::uuid, v_var, 'Variant');
  perform app.set_variant_settings(p_ctx, v_var, p_ctx->'payload'->'settings');
  return '{}'::jsonb;
end $$;

-- batch.create: { id, variantId, batchNo, expiryDate, mrp }
create function app.op_batch_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(v_p, 'id');
        v_var uuid := app.req_uuid(v_p, 'variantId'); v_existing uuid;
begin
  perform app.check_ref('product_variants', v_org, v_var, 'Variant');
  select id into v_existing from public.batches where variant_id = v_var and batch_no = trim(v_p->>'batchNo');
  if v_existing is not null and v_existing <> v_id then
    perform app.fail('conflict:duplicate_batch', 'This batch number already exists for the product.',
                     jsonb_build_object('batchId', v_existing));
  end if;
  insert into public.batches (id, organization_id, variant_id, batch_no, expiry_date, mrp)
  values (v_id, v_org, v_var, app.req_text(v_p, 'batchNo', 40), (v_p->>'expiryDate')::date, (v_p->>'mrp')::numeric)
  on conflict (id) do nothing;
  perform app.log_change(v_org, null, 'batches', v_id);
  return '{}'::jsonb;
end $$;

insert into app.op_types (type, perm) values
  ('location.upsert','shop.manage'), ('location.archive','shop.manage'), ('location.restore','shop.manage'),
  ('location_type.upsert','shop.manage'),
  ('category.upsert','catalogue.edit'), ('brand.upsert','catalogue.edit'), ('unit.upsert','catalogue.edit'),
  ('tax_category.upsert','catalogue.prices'), ('shop_tax_profile.set', null),
  ('product.create','catalogue.edit'), ('product.update','catalogue.edit'), ('variant.upsert','catalogue.edit'),
  ('barcode.add','catalogue.edit'), ('barcode.remove','catalogue.edit'), ('variant_settings.set','catalogue.edit'),
  ('batch.create','stock.move');
