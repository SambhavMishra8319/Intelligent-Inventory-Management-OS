-- Smart Shop OS: foundation (tenancy, roles, permissions, audit, helpers)
-- Security model: the database is the boundary. Tables are readable through RLS only;
-- all business writes go through security-definer functions (apply_operation and admin RPCs).

create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_trgm with schema extensions;

create schema if not exists app;            -- private helpers, NOT exposed through the Data API
revoke all on schema app from public;
grant usage on schema app to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  settings jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.shops (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  code text not null check (code ~ '^[A-Z0-9-]{1,12}$'),
  name text not null check (length(trim(name)) between 1 and 120),
  address text,
  timezone text not null default 'Asia/Kolkata',
  allow_stock_shortfall boolean not null default false,
  primary_device_id uuid,
  archived_at timestamptz,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, code)
);

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  full_name text,
  created_at timestamptz not null default now()
);

create table public.memberships (
  organization_id uuid not null references public.organizations(id),
  user_id uuid not null references auth.users(id),
  status text not null default 'active' check (status in ('active','disabled')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index on public.memberships (user_id);

create table public.permissions (
  code text primary key,
  description text not null
);

create table public.roles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  code text not null,
  name text not null,
  is_system boolean not null default false,
  unique (organization_id, code),
  unique (organization_id, id)
);

create table public.role_permissions (
  organization_id uuid not null,
  role_id uuid not null,
  permission_code text not null references public.permissions(code),
  primary key (role_id, permission_code),
  foreign key (organization_id, role_id) references public.roles(organization_id, id) on delete cascade
);

create table public.user_roles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  user_id uuid not null references auth.users(id),
  role_id uuid not null,
  shop_id uuid,                                   -- null = all shops
  discount_limit_pct numeric(5,2) not null default 0 check (discount_limit_pct between 0 and 100),
  approval_limit numeric(14,2) not null default 0 check (approval_limit >= 0),
  created_at timestamptz not null default now(),
  foreign key (organization_id, role_id) references public.roles(organization_id, id) on delete cascade,
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  foreign key (organization_id, user_id) references public.memberships(organization_id, user_id)
);
create unique index user_roles_unique on public.user_roles (user_id, role_id, shop_id) nulls not distinct;
create index on public.user_roles (organization_id, user_id);

-- ---------------------------------------------------------------------------
-- Audit log (append only)
-- ---------------------------------------------------------------------------
create table public.audit_logs (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id),
  shop_id uuid,
  actor_user_id uuid,
  device_id uuid,
  op_id uuid,
  action text not null,
  entity text not null,
  entity_id text,
  before jsonb,
  after jsonb,
  restricted boolean not null default false,     -- contains cost: readable only with cost.view
  at timestamptz not null default now()
);
create index on public.audit_logs (organization_id, at desc);

create function app.block_mutation() returns trigger language plpgsql as $$
begin
  raise exception 'append_only: % rows cannot be %', tg_table_name, lower(tg_op) using errcode = '42501';
end $$;

create trigger audit_logs_append_only before update or delete on public.audit_logs
  for each row execute function app.block_mutation();

-- ---------------------------------------------------------------------------
-- Permission catalogue (codes used by RLS, functions and the client)
-- ---------------------------------------------------------------------------
insert into public.permissions (code, description) values
 ('org.manage','Manage organization and billing'),
 ('users.manage','Users and roles'),
 ('shop.manage','Shop structure and locations'),
 ('catalogue.edit','Edit products (without prices)'),
 ('catalogue.prices','Edit selling prices'),
 ('cost.view','See and enter cost price, profit and valuation'),
 ('stock.move','Stock in, transfer, count'),
 ('stock.adjust','Approve adjustments, damage and write-offs'),
 ('po.create','Create purchase orders and receive goods'),
 ('po.approve','Approve purchase orders'),
 ('sale.create','Sell'),
 ('sale.discount','Discount or price override'),
 ('sale.return','Sales return / exchange'),
 ('customer.edit','Create and edit customers'),
 ('supplier.edit','Create and edit suppliers'),
 ('expense.create','Record expenses'),
 ('finance.view','Expenses and financial reports'),
 ('finance.profit','See net profit'),
 ('report.view','Inventory and sales reports'),
 ('audit.view','Audit log'),
 ('device.manage','Register or revoke devices'),
 ('device.primary','Change the primary writing device'),
 ('conflict.resolve','Resolve any conflict'),
 ('conflict.own','Retry or edit own failed operations');

-- ---------------------------------------------------------------------------
-- Helpers. Security definer so RLS policies can call them without recursion.
-- All set an empty search_path and refer to objects by schema.
-- ---------------------------------------------------------------------------
create function app.is_member(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m
                 where m.organization_id = p_org and m.user_id = auth.uid() and m.status = 'active');
$$;

create function app.user_has_perm(p_user uuid, p_org uuid, p_shop uuid, p_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.user_roles ur
    join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
    join public.role_permissions rp on rp.role_id = ur.role_id
    where ur.user_id = p_user and ur.organization_id = p_org
      and rp.permission_code = p_code
      and (ur.shop_id is null or p_shop is null or ur.shop_id = p_shop));
$$;

create function app.has_perm(p_org uuid, p_shop uuid, p_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.user_has_perm(auth.uid(), p_org, p_shop, p_code);
$$;

-- largest limit across the user's roles that carry the permission
create function app.user_limit(p_user uuid, p_org uuid, p_shop uuid, p_code text, p_kind text) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(max(case when p_kind = 'discount' then ur.discount_limit_pct else ur.approval_limit end), 0)
  from public.user_roles ur
  join public.role_permissions rp on rp.role_id = ur.role_id and rp.permission_code = p_code
  join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
  where ur.user_id = p_user and ur.organization_id = p_org and (ur.shop_id is null or ur.shop_id = p_shop);
$$;

create function app.audit(p_org uuid, p_shop uuid, p_actor uuid, p_device uuid, p_op uuid,
                          p_action text, p_entity text, p_entity_id text,
                          p_before jsonb, p_after jsonb, p_restricted boolean default false)
returns void language sql security definer set search_path = '' as $$
  insert into public.audit_logs (organization_id, shop_id, actor_user_id, device_id, op_id, action, entity,
                                 entity_id, before, after, restricted)
  values (p_org, p_shop, p_actor, p_device, p_op, p_action, p_entity, p_entity_id, p_before, p_after, p_restricted);
$$;

create function app.fail(p_code text, p_message text, p_server_view jsonb default null) returns void
language plpgsql as $$
begin
  -- business failure: caught by apply_operation, recorded as conflict/rejection
  raise exception using errcode = 'SS001', message = p_code,
    detail = jsonb_build_object('message', p_message, 'serverView', p_server_view)::text;
end $$;

create function app.deny(p_message text) returns void language plpgsql as $$
begin
  raise exception using errcode = '42501', message = p_message;
end $$;

-- ---------------------------------------------------------------------------
-- Profiles are created for every auth user
-- ---------------------------------------------------------------------------
create function app.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)))
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function app.handle_new_user();

-- ---------------------------------------------------------------------------
-- System roles for a new organization (PRD section 4 defaults)
-- ---------------------------------------------------------------------------
create function app.create_system_roles(p_org uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select * from (values
    ('owner','Owner', array(select code from public.permissions)),
    ('admin','Admin', array['users.manage','shop.manage','catalogue.edit','catalogue.prices','cost.view','stock.move',
        'stock.adjust','po.create','po.approve','sale.create','sale.discount','sale.return','customer.edit',
        'supplier.edit','expense.create','finance.view','finance.profit','report.view','audit.view','device.manage',
        'conflict.resolve','conflict.own']),
    ('manager','Manager', array['shop.manage','catalogue.edit','catalogue.prices','cost.view','stock.move','stock.adjust',
        'po.create','po.approve','sale.create','sale.discount','sale.return','customer.edit','supplier.edit',
        'expense.create','finance.view','report.view','conflict.resolve','conflict.own']),
    ('inventory','Inventory staff', array['catalogue.edit','stock.move','po.create','conflict.own']),
    ('sales','Sales staff', array['sale.create','sale.discount','customer.edit','conflict.own'])
  ) as t(code, name, perms)
  loop
    with ins as (
      insert into public.roles (organization_id, code, name, is_system) values (p_org, r.code, r.name, true)
      returning id)
    insert into public.role_permissions (organization_id, role_id, permission_code)
    select p_org, ins.id, unnest(r.perms) from ins;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- RLS on everything in this file
-- ---------------------------------------------------------------------------
alter table public.organizations enable row level security;
alter table public.shops enable row level security;
alter table public.profiles enable row level security;
alter table public.memberships enable row level security;
alter table public.permissions enable row level security;
alter table public.roles enable row level security;
alter table public.role_permissions enable row level security;
alter table public.user_roles enable row level security;
alter table public.audit_logs enable row level security;

create policy org_read on public.organizations for select to authenticated using ((select app.is_member(id)));
create policy shop_read on public.shops for select to authenticated using ((select app.is_member(organization_id)));
create policy profile_read on public.profiles for select to authenticated using (
  id = (select auth.uid()) or exists (
    select 1 from public.memberships m1 join public.memberships m2 on m1.organization_id = m2.organization_id
    where m1.user_id = (select auth.uid()) and m1.status = 'active' and m2.user_id = profiles.id));
create policy membership_read on public.memberships for select to authenticated using ((select app.is_member(organization_id)));
create policy permission_read on public.permissions for select to authenticated using (true);
create policy role_read on public.roles for select to authenticated using ((select app.is_member(organization_id)));
create policy role_perm_read on public.role_permissions for select to authenticated using ((select app.is_member(organization_id)));
create policy user_role_read on public.user_roles for select to authenticated using ((select app.is_member(organization_id)));
create policy audit_read on public.audit_logs for select to authenticated using (
  (select app.has_perm(organization_id, null, 'audit.view'))
  and (not restricted or (select app.has_perm(organization_id, null, 'cost.view'))));

grant select on public.organizations, public.shops, public.profiles, public.memberships, public.permissions,
  public.roles, public.role_permissions, public.user_roles, public.audit_logs to authenticated;
grant all on all tables in schema public to service_role;
revoke all on all functions in schema app from public, anon;
grant execute on function app.is_member(uuid), app.has_perm(uuid, uuid, text), app.user_has_perm(uuid, uuid, uuid, text)
  to authenticated;
