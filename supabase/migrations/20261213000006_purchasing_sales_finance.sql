-- Smart Shop OS: suppliers, purchasing, customers, POS sales, returns, expenses.

-- default limits per role when an assignment does not give them
create function app.default_role_limits() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_code text;
begin
  if new.discount_limit_pct = 0 and new.approval_limit = 0 then
    select code into v_code from public.roles where id = new.role_id;
    new.discount_limit_pct := case v_code when 'owner' then 100 when 'admin' then 100 when 'manager' then 20
                                          when 'sales' then 5 else 0 end;
    new.approval_limit := case v_code when 'owner' then 999999999999 when 'admin' then 999999999999
                                      when 'manager' then 50000 else 0 end;
  end if;
  return new;
end $$;
create trigger user_roles_default_limits before insert on public.user_roles
  for each row execute function app.default_role_limits();
update public.user_roles ur set discount_limit_pct = 100, approval_limit = 999999999999
  from public.roles r where r.id = ur.role_id and r.code in ('owner','admin') and ur.discount_limit_pct = 0;

-- ---------------------------------------------------------------------------
-- Suppliers and purchasing
-- ---------------------------------------------------------------------------
create table public.suppliers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 120),
  contact_name text, phone text, email text, address text,
  gstin text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  lead_time_days int not null default 7 check (lead_time_days between 0 and 365),
  notes text,
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);
create unique index suppliers_name_unique on public.suppliers (organization_id, lower(name)) where archived_at is null;

create table public.supplier_products (          -- restricted: supplier prices
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  supplier_id uuid not null,
  variant_id uuid not null,
  supplier_sku text,
  price numeric(14,4),
  updated_at timestamptz not null default now(),
  unique (supplier_id, variant_id),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id)
);

create table public.purchase_orders (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  po_no text not null,
  status text not null default 'draft'
    check (status in ('draft','approved','partially_received','received','cancelled','closed')),
  expected_date date,
  notes text,
  created_by uuid, approved_by uuid, approved_at timestamptz, cancelled_reason text,
  op_id uuid,
  version int not null default 1,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, po_no),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);
create table public.purchase_order_items (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  po_id uuid not null,
  variant_id uuid not null,
  qty_ordered numeric(14,3) not null check (qty_ordered > 0),
  qty_received numeric(14,3) not null default 0 check (qty_received >= 0),
  unique (organization_id, id),
  foreign key (organization_id, po_id) references public.purchase_orders(organization_id, id),
  foreign key (organization_id, variant_id) references public.product_variants(organization_id, id)
);
create table public.purchase_order_item_costs (   -- restricted
  id uuid primary key,                             -- = purchase_order_items.id
  organization_id uuid not null,
  shop_id uuid not null,
  unit_cost numeric(14,4) not null check (unit_cost >= 0),
  foreign key (id) references public.purchase_order_items(id)
);

create table public.goods_receipts (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  po_id uuid,
  supplier_id uuid not null,
  document_id uuid not null,
  location_id uuid not null,
  reference text,
  received_by uuid,
  op_id uuid,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id),
  foreign key (organization_id, po_id) references public.purchase_orders(organization_id, id)
);
create table public.goods_receipt_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  receipt_id uuid not null references public.goods_receipts(id),
  po_item_id uuid references public.purchase_order_items(id),
  variant_id uuid not null,
  batch_id uuid,
  qty numeric(14,3) not null check (qty > 0)
);

create table public.purchase_invoices (            -- restricted (amounts)
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  receipt_id uuid references public.goods_receipts(id),
  invoice_no text not null,
  invoice_date date not null,
  due_date date,
  amount numeric(14,2) not null check (amount >= 0),
  tax_amount numeric(14,2) not null default 0 check (tax_amount >= 0),
  op_id uuid,
  created_at timestamptz not null default now(),
  unique (supplier_id, invoice_no),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id)
);

create table public.purchase_returns (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  receipt_id uuid references public.goods_receipts(id),
  document_id uuid not null,
  reason text not null,
  created_by uuid,
  op_id uuid,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id)
);
create table public.purchase_return_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  return_id uuid not null references public.purchase_returns(id),
  variant_id uuid not null,
  batch_id uuid,
  location_id uuid not null,
  condition public.stock_condition not null,
  qty numeric(14,3) not null check (qty > 0)
);
create table public.purchase_return_costs (        -- restricted: value credited by the supplier, at average cost
  id uuid primary key,                              -- = purchase_returns.id
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  amount numeric(14,2) not null
);

create table public.supplier_payments (             -- restricted
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  supplier_id uuid not null,
  amount numeric(14,2) not null check (amount > 0),
  method text not null check (method in ('cash','upi','card','bank','cheque')),
  reference text,
  paid_at date not null,
  op_id uuid,
  created_by uuid,
  created_at timestamptz not null default now(),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id)
);
create table public.supplier_payment_allocations (  -- restricted
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  payment_id uuid not null references public.supplier_payments(id),
  invoice_id uuid not null references public.purchase_invoices(id),
  amount numeric(14,2) not null check (amount > 0)
);

-- ---------------------------------------------------------------------------
-- Customers and sales
-- ---------------------------------------------------------------------------
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 120),
  phone text check (phone is null or phone ~ '^[0-9+ -]{6,20}$'),
  email text, address text,
  gstin text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  credit_limit numeric(14,2) not null default 0 check (credit_limit >= 0),
  notes text,
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);
create index on public.customers (organization_id, phone);

create table public.sales (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  device_id uuid not null,
  document_no text not null,
  customer_id uuid,
  status text not null default 'completed' check (status in ('completed','quarantined')),
  bill_type text not null default 'bill' check (bill_type in ('bill')),    -- tax invoices disabled (D18)
  price_mode text not null check (price_mode in ('inclusive','exclusive')),
  subtotal numeric(14,2) not null,          -- sum of gross line amounts
  discount_total numeric(14,2) not null,
  taxable_total numeric(14,2) not null,
  tax_total numeric(14,2) not null,
  grand_total numeric(14,2) not null,
  paid_total numeric(14,2) not null,
  credit_total numeric(14,2) not null default 0,
  tax_profile jsonb not null,
  issues jsonb not null default '[]'::jsonb,
  notes text,
  created_by uuid,
  op_id uuid not null,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, document_no),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id)
);
create index on public.sales (shop_id, occurred_at desc);
create index on public.sales (customer_id);

create table public.sale_items (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  sale_id uuid not null references public.sales(id),
  line_no int not null,
  variant_id uuid not null,
  batch_id uuid,
  location_id uuid,
  name text not null,
  sku text,
  hsn_code text,
  qty numeric(14,3) not null check (qty > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  discount numeric(14,2) not null default 0 check (discount >= 0),
  taxable_value numeric(14,2) not null,
  tax_rate numeric(5,2) not null default 0,
  tax_amount numeric(14,2) not null default 0,
  line_total numeric(14,2) not null,
  qty_returned numeric(14,3) not null default 0 check (qty_returned >= 0 and qty_returned <= qty)
);
create index on public.sale_items (sale_id);
create index on public.sale_items (variant_id);

create table public.sale_item_costs (              -- restricted
  id uuid primary key references public.sale_items(id),
  organization_id uuid not null,
  shop_id uuid not null,
  unit_cost numeric(14,4) not null,
  provisional boolean not null default false
);

create table public.sale_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  sale_id uuid not null references public.sales(id),
  return_id uuid,
  kind text not null default 'payment' check (kind in ('payment','refund')),
  method text not null check (method in ('cash','upi','card','credit')),
  amount numeric(14,2) not null check (amount > 0),
  reference text,
  occurred_at timestamptz not null
);
create index on public.sale_payments (sale_id);

create table public.sales_returns (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  sale_id uuid not null references public.sales(id),
  device_id uuid not null,
  document_no text not null,
  reason text not null,
  refund_total numeric(14,2) not null,
  refund_method text not null check (refund_method in ('cash','upi','card','credit')),
  document_id uuid,
  approved_by uuid,
  created_by uuid,
  op_id uuid not null,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, document_no)
);
create table public.sales_return_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  return_id uuid not null references public.sales_returns(id),
  sale_item_id uuid not null references public.sale_items(id),
  qty numeric(14,3) not null check (qty > 0),
  restock text not null check (restock in ('sellable','damaged','none')),
  location_id uuid,
  amount numeric(14,2) not null,
  tax_amount numeric(14,2) not null default 0
);

create table public.customer_payments (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  customer_id uuid not null,
  amount numeric(14,2) not null check (amount > 0),
  method text not null check (method in ('cash','upi','card','bank')),
  reference text,
  op_id uuid,
  created_by uuid,
  occurred_at timestamptz not null,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id)
);

create table public.document_series (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  device_id uuid not null,
  document_type text not null,
  financial_year text not null,
  prefix text not null,
  last_seen_no int not null default 0,
  unique (device_id, document_type, financial_year)
);

-- ---------------------------------------------------------------------------
-- Expenses
-- ---------------------------------------------------------------------------
create table public.expense_categories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 60),
  archived_at timestamptz, version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, id)
);
create table public.expenses (
  id uuid primary key,
  organization_id uuid not null,
  shop_id uuid not null,
  category_id uuid not null,
  amount numeric(14,2) not null check (amount <> 0),        -- negative only for reversals
  paid_via text not null check (paid_via in ('cash','upi','card','bank','cheque')),
  expense_date date not null,
  payee text,
  note text,
  reversal_of uuid references public.expenses(id),
  created_by uuid,
  op_id uuid,
  created_at timestamptz not null default now(),
  foreign key (organization_id, category_id) references public.expense_categories(organization_id, id),
  check ((amount > 0) = (reversal_of is null))
);
create unique index expenses_one_reversal on public.expenses (reversal_of) where reversal_of is not null;
create index on public.expenses (shop_id, expense_date);

create function app.seed_finance_defaults(p_org uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare n text; v_id uuid;
begin
  foreach n in array array['Rent','Electricity','Salaries','Transport','Repairs','Packaging','Other'] loop
    insert into public.expense_categories (organization_id, name) values (p_org, n) returning id into v_id;
    perform app.log_change(p_org, null, 'expense_categories', v_id);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- RLS and pull registry
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['suppliers','purchase_orders','purchase_order_items','goods_receipts','goods_receipt_items',
     'purchase_returns','purchase_return_items','customers','sales','sale_items','sale_payments','sales_returns',
     'sales_return_items','customer_payments','document_series','expense_categories'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.is_member(organization_id)))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
  foreach t in array array['supplier_products','purchase_order_item_costs','purchase_invoices','purchase_return_costs',
     'supplier_payments','supplier_payment_allocations','sale_item_costs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.has_perm(organization_id, null, ''cost.view'')))',
                   t || '_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;
alter table public.expenses enable row level security;
create policy expenses_read on public.expenses for select to authenticated
  using ((select app.has_perm(organization_id, shop_id, 'finance.view')));
grant select on public.expenses to authenticated;

insert into app.pull_entities (entity, shop_scoped, restricted) values
  ('suppliers', false, false), ('purchase_orders', true, false), ('purchase_order_items', true, false),
  ('goods_receipts', true, false), ('goods_receipt_items', true, false), ('purchase_returns', true, false),
  ('purchase_return_items', true, false), ('customers', false, false), ('sales', true, false), ('sale_items', true, false),
  ('sale_payments', true, false), ('sales_returns', true, false), ('sales_return_items', true, false),
  ('customer_payments', true, false), ('document_series', true, false), ('expense_categories', false, false),
  ('expenses', true, false),
  ('supplier_products', false, true), ('purchase_order_item_costs', true, true), ('purchase_invoices', true, true),
  ('purchase_return_costs', true, true), ('supplier_payments', true, true), ('sale_item_costs', true, true);

-- ---------------------------------------------------------------------------
-- Supplier / customer master data
-- ---------------------------------------------------------------------------
create function app.op_supplier_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform app.upsert_entity(p_ctx, 'suppliers',
    array['name','contact_name','phone','email','address','gstin','lead_time_days','notes','archived_at']);
  return '{}'::jsonb;
end $$;

create function app.op_customer_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_f jsonb := p_ctx->'payload'->'fields';
begin
  if v_f ? 'credit_limit' and not app.user_has_perm((p_ctx->>'actor')::uuid, (p_ctx->>'orgId')::uuid,
       (p_ctx->>'shopId')::uuid, 'finance.view') then
    perform app.fail('rejected:permission_denied', 'Only managers set credit limits.');
  end if;
  perform app.upsert_entity(p_ctx, 'customers',
    array['name','phone','email','address','gstin','credit_limit','notes','archived_at']);
  return '{}'::jsonb;
end $$;

-- ---------------------------------------------------------------------------
-- Purchase orders
-- po.create { id, poNo, supplierId, expectedDate, notes, items: [{id, variantId, qty}] }
-- ---------------------------------------------------------------------------
create function app.op_po_create(p_ctx jsonb) returns jsonb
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
    perform app.validate_variant(v_org, app.req_uuid(i, 'variantId'), null);
    insert into public.purchase_order_items (id, organization_id, shop_id, po_id, variant_id, qty_ordered)
    values (v_iid, v_org, v_shop, v_id, (i->>'variantId')::uuid, app.req_qty(i, 'qty'));
    perform app.log_change(v_org, v_shop, 'purchase_order_items', v_iid);
  end loop;
  perform app.log_change(v_org, v_shop, 'purchase_orders', v_id);
  return jsonb_build_object('poId', v_id);
end $$;

-- po.approve { id }: approval limit applies to the order value when prices are known
create function app.op_po_approve(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_po public.purchase_orders%rowtype; v_value numeric; v_limit numeric;
        v_who uuid := coalesce(nullif(p_ctx->>'approver', '')::uuid, (p_ctx->>'actor')::uuid);
begin
  select * into v_po from public.purchase_orders where id = app.req_uuid(p_ctx->'payload', 'id') and organization_id = v_org for update;
  if not found then perform app.fail('conflict:invalid_reference', 'Order not found'); end if;
  if v_po.status <> 'draft' then perform app.fail('conflict:invalid_state', 'Only a draft order can be approved (now ' || v_po.status || ')', to_jsonb(v_po)); end if;
  if not app.user_has_perm(v_who, v_org, v_po.shop_id, 'po.approve') then
    perform app.fail('conflict:approval_required', 'A manager must approve this order.'); end if;
  select coalesce(sum(i.qty_ordered * c.unit_cost), 0) into v_value
  from public.purchase_order_items i join public.purchase_order_item_costs c on c.id = i.id where i.po_id = v_po.id;
  v_limit := app.user_limit(v_who, v_org, v_po.shop_id, 'po.approve', 'approval');
  if v_value > v_limit then
    perform app.fail('conflict:over_approval_limit', 'Order value is above your approval limit.', jsonb_build_object('limit', v_limit));
  end if;
  update public.purchase_orders set status = 'approved', approved_by = v_who, approved_at = now(), version = version + 1,
    updated_at = now() where id = v_po.id;
  perform app.log_change(v_org, v_po.shop_id, 'purchase_orders', v_po.id);
  return '{}'::jsonb;
end $$;

create function app.op_po_cancel(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_po public.purchase_orders%rowtype;
begin
  select * into v_po from public.purchase_orders where id = app.req_uuid(p_ctx->'payload', 'id') and organization_id = v_org for update;
  if not found then perform app.fail('conflict:invalid_reference', 'Order not found'); end if;
  if v_po.status not in ('draft','approved','partially_received') then
    perform app.fail('conflict:invalid_state', 'This order can no longer be cancelled (' || v_po.status || ')'); end if;
  update public.purchase_orders set status = case when v_po.status = 'partially_received' then 'closed' else 'cancelled' end,
    cancelled_reason = app.req_text(p_ctx->'payload', 'reason', 300), version = version + 1, updated_at = now() where id = v_po.id;
  perform app.log_change(v_org, v_po.shop_id, 'purchase_orders', v_po.id);
  return '{}'::jsonb;
end $$;

-- purchase.receive { receiptId, documentId, poId?, supplierId, locationId, reference, acceptOverDelivery?,
--                    lines: [{poItemId?, variantId, batchId?, condition?, qty}] }
create function app.op_purchase_receive(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'receiptId'); v_po public.purchase_orders%rowtype; v_loc uuid; v_doc uuid; l jsonb;
        v_item public.purchase_order_items%rowtype; v_qty numeric; v_var uuid; v_batch uuid; v_over jsonb := '[]'::jsonb;
        v_rid uuid; v_all boolean;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  v_loc := app.req_uuid(v_p, 'locationId');
  perform app.validate_location(v_org, v_shop, v_loc);
  if app.opt_uuid(v_p, 'poId') is not null then
    select * into v_po from public.purchase_orders where id = (v_p->>'poId')::uuid and organization_id = v_org for update;
    if not found then perform app.fail('conflict:invalid_reference', 'Order not found'); end if;
    if v_po.status not in ('approved','partially_received') then
      perform app.fail('conflict:invalid_state', 'Goods can be received only against an approved order (now ' || v_po.status || ')', to_jsonb(v_po));
    end if;
  end if;
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'receipt', v_p->>'reference', 'Goods receipt');
  insert into public.goods_receipts (id, organization_id, shop_id, po_id, supplier_id, document_id, location_id, reference,
                                     received_by, op_id, occurred_at)
  values (v_id, v_org, v_shop, v_po.id, (v_p->>'supplierId')::uuid, v_doc, v_loc, v_p->>'reference',
          (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_qty := app.req_qty(l, 'qty'); v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId');
    perform app.validate_variant(v_org, v_var, v_batch, false);
    if app.opt_uuid(l, 'poItemId') is not null then
      select * into v_item from public.purchase_order_items where id = (l->>'poItemId')::uuid and po_id = v_po.id for update;
      if not found or v_item.variant_id <> v_var then perform app.fail('rejected:invalid_reference', 'Order line mismatch'); end if;
      if v_item.qty_received + v_qty > v_item.qty_ordered then
        v_over := v_over || jsonb_build_array(jsonb_build_object('poItemId', v_item.id, 'ordered', v_item.qty_ordered,
                    'alreadyReceived', v_item.qty_received, 'receiving', v_qty));
      end if;
      update public.purchase_order_items set qty_received = qty_received + v_qty where id = v_item.id;
      perform app.log_change(v_org, v_shop, 'purchase_order_items', v_item.id);
    end if;
    insert into public.goods_receipt_items (organization_id, shop_id, receipt_id, po_item_id, variant_id, batch_id, qty)
    values (v_org, v_shop, v_id, app.opt_uuid(l, 'poItemId'), v_var, v_batch, v_qty) returning id into v_rid;
    perform app.post_move(p_ctx, v_doc, 'receipt', v_var, v_batch, v_qty, null, null, v_loc, app.cond(l, 'condition'), null, v_rid);
    perform app.log_change(v_org, v_shop, 'goods_receipt_items', v_rid);
  end loop;
  if jsonb_array_length(v_over) > 0 and not (coalesce((v_p->>'acceptOverDelivery')::boolean, false)
      and (app.user_has_perm((p_ctx->>'actor')::uuid, v_org, v_shop, 'po.approve')
           or app.user_has_perm(nullif(p_ctx->>'approver','')::uuid, v_org, v_shop, 'po.approve')))
     and not coalesce((p_ctx->>'override')::boolean, false) then
    perform app.fail('conflict:over_receipt', 'More than ordered would be received. Accept as over-delivery, or correct.',
                     jsonb_build_object('lines', v_over));
  end if;
  if v_po.id is not null then
    select bool_and(qty_received >= qty_ordered) into v_all from public.purchase_order_items where po_id = v_po.id;
    update public.purchase_orders set status = case when v_all then 'received' else 'partially_received' end,
      version = version + 1, updated_at = now() where id = v_po.id;
    perform app.log_change(v_org, v_shop, 'purchase_orders', v_po.id);
  end if;
  perform app.log_change(v_org, v_shop, 'goods_receipts', v_id);
  return jsonb_build_object('receiptId', v_id, 'documentId', v_doc);
end $$;

-- purchase.return { returnId, documentId, supplierId, receiptId?, reason, lines: [{variantId, batchId, locationId, condition, qty}] }
create function app.op_purchase_return(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'returnId'); v_doc uuid; l jsonb; v_rid uuid; v_value numeric := 0;
        v_qty numeric; v_var uuid; v_loc uuid; v_cond public.stock_condition;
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
    insert into public.purchase_return_items (organization_id, shop_id, return_id, variant_id, batch_id, location_id, condition, qty)
    values (v_org, v_shop, v_id, v_var, app.opt_uuid(l, 'batchId'), v_loc, v_cond, v_qty) returning id into v_rid;
    perform app.post_move(p_ctx, v_doc, 'purchase_return', v_var, app.opt_uuid(l, 'batchId'), v_qty, v_loc, v_cond, null, null, null, v_rid);
    perform app.log_change(v_org, v_shop, 'purchase_return_items', v_rid);
    v_value := v_value + round(v_qty * coalesce(app.current_avg_cost(v_shop, v_var), 0), 2);
  end loop;
  insert into public.purchase_return_costs (id, organization_id, shop_id, supplier_id, amount)
  values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, v_value);
  perform app.log_change(v_org, v_shop, 'purchase_returns', v_id);
  perform app.log_change(v_org, v_shop, 'purchase_return_costs', v_id);
  return jsonb_build_object('returnId', v_id);
end $$;

-- cost.po_prices { poId, items: [{poItemId, unitCost}] }
create function app.op_cost_po_prices(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (p_ctx->>'orgId')::uuid; v_po public.purchase_orders%rowtype; i jsonb;
begin
  select * into v_po from public.purchase_orders where id = app.req_uuid(p_ctx->'payload', 'poId') and organization_id = v_org;
  if not found then perform app.fail('conflict:invalid_reference', 'Order not found'); end if;
  if v_po.status not in ('draft','approved') then perform app.fail('conflict:invalid_state', 'Prices are fixed once receiving starts'); end if;
  for i in select jsonb_array_elements(p_ctx->'payload'->'items') loop
    if not exists (select 1 from public.purchase_order_items where id = app.req_uuid(i, 'poItemId') and po_id = v_po.id) then
      perform app.fail('rejected:invalid_reference', 'Order line not found'); end if;
    insert into public.purchase_order_item_costs (id, organization_id, shop_id, unit_cost)
    values ((i->>'poItemId')::uuid, v_org, v_po.shop_id, app.req_money(i, 'unitCost'))
    on conflict (id) do update set unit_cost = excluded.unit_cost;
    perform app.log_change(v_org, v_po.shop_id, 'purchase_order_item_costs', (i->>'poItemId')::uuid);
  end loop;
  return '{}'::jsonb;
end $$;

-- cost.purchase_invoice { id, supplierId, receiptId?, invoiceNo, invoiceDate, dueDate?, amount, taxAmount }
create function app.op_cost_purchase_invoice(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  begin
    insert into public.purchase_invoices (id, organization_id, shop_id, supplier_id, receipt_id, invoice_no, invoice_date,
                                          due_date, amount, tax_amount, op_id)
    values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, app.opt_uuid(v_p, 'receiptId'), app.req_text(v_p, 'invoiceNo', 40),
            (v_p->>'invoiceDate')::date, (v_p->>'dueDate')::date, app.req_money(v_p, 'amount'),
            coalesce(app.req_money(v_p || jsonb_build_object('taxAmount', coalesce(v_p->>'taxAmount','0')), 'taxAmount'), 0),
            (p_ctx->>'opId')::uuid);
  exception when unique_violation then
    perform app.fail('conflict:duplicate_invoice', 'This supplier invoice number is already recorded.');
  end;
  perform app.log_change(v_org, v_shop, 'purchase_invoices', v_id);
  return '{}'::jsonb;
end $$;

-- cost.supplier_payment { id, supplierId, amount, method, reference, paidAt, allocations: [{invoiceId, amount}] }
create function app.op_cost_supplier_payment(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id'); a jsonb; v_amount numeric; v_alloc numeric := 0;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  v_amount := app.req_money(v_p, 'amount', false);
  begin
    insert into public.supplier_payments (id, organization_id, shop_id, supplier_id, amount, method, reference, paid_at, op_id, created_by)
    values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, v_amount, v_p->>'method', v_p->>'reference',
            coalesce((v_p->>'paidAt')::date, (p_ctx->>'occurredAt')::date), (p_ctx->>'opId')::uuid, (p_ctx->>'actor')::uuid);
  exception when check_violation then perform app.fail('rejected:invalid_payload', 'Invalid payment method');
  end;
  for a in select jsonb_array_elements(coalesce(v_p->'allocations', '[]'::jsonb)) loop
    if not exists (select 1 from public.purchase_invoices where id = app.req_uuid(a, 'invoiceId')
                   and supplier_id = (v_p->>'supplierId')::uuid) then
      perform app.fail('rejected:invalid_reference', 'Invoice of another supplier'); end if;
    v_alloc := v_alloc + app.req_money(a, 'amount', false);
    insert into public.supplier_payment_allocations (organization_id, shop_id, payment_id, invoice_id, amount)
    values (v_org, v_shop, v_id, (a->>'invoiceId')::uuid, (a->>'amount')::numeric);
  end loop;
  if v_alloc > v_amount then perform app.fail('rejected:invalid_amount', 'Allocations exceed the payment'); end if;
  perform app.log_change(v_org, v_shop, 'supplier_payments', v_id);
  return '{}'::jsonb;
end $$;

-- cost.supplier_price { supplierId, variantId, price, supplierSku }
create function app.op_cost_supplier_price(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  perform app.check_ref('product_variants', v_org, app.req_uuid(v_p, 'variantId'), 'Variant');
  insert into public.supplier_products (organization_id, supplier_id, variant_id, supplier_sku, price)
  values (v_org, (v_p->>'supplierId')::uuid, (v_p->>'variantId')::uuid, v_p->>'supplierSku', app.req_money(v_p, 'price'))
  on conflict (supplier_id, variant_id) do update set price = excluded.price, supplier_sku = excluded.supplier_sku, updated_at = now()
  returning id into v_id;
  perform app.log_change(v_org, null, 'supplier_products', v_id);
  return '{}'::jsonb;
end $$;

-- ---------------------------------------------------------------------------
-- Sale arithmetic (mirrored exactly in src/lib/money/tax.ts)
--   gross = round(qty * unit_price, 2); net = gross - discount
--   inclusive:  taxable = round(net * 100 / (100 + rate), 2); tax = net - taxable; total = net
--   exclusive:  taxable = net; tax = round(net * rate / 100, 2); total = net + tax
--   Tax is charged only when the shop's registration is 'regular'; otherwise rate = 0.
-- ---------------------------------------------------------------------------
create function app.line_amounts(p_qty numeric, p_price numeric, p_discount numeric, p_rate numeric, p_mode text)
returns table (gross numeric, taxable numeric, tax numeric, total numeric)
language plpgsql immutable as $$
declare v_net numeric;
begin
  gross := round(p_qty * p_price, 2);
  v_net := gross - p_discount;
  if p_mode = 'inclusive' then
    taxable := round(v_net * 100 / (100 + p_rate), 2); tax := v_net - taxable; total := v_net;
  else
    taxable := v_net; tax := round(v_net * p_rate / 100, 2); total := v_net + tax;
  end if;
  return next;
end $$;

create function app.tax_rate_for(p_variant uuid, p_on date) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce((select tr.rate from public.product_variants pv join public.products p on p.id = pv.product_id
                   join public.tax_rates tr on tr.tax_category_id = p.tax_category_id
                   where pv.id = p_variant and tr.valid_from <= p_on and (tr.valid_to is null or tr.valid_to >= p_on)
                   order by tr.valid_from desc limit 1), 0);
$$;

create function app.customer_due(p_customer uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce((select sum(credit_total) from public.sales where customer_id = p_customer), 0)
       - coalesce((select sum(sp.amount) from public.sale_payments sp join public.sales s on s.id = sp.sale_id
                   where s.customer_id = p_customer and sp.kind = 'refund' and sp.method = 'credit'), 0)
       - coalesce((select sum(amount) from public.customer_payments where customer_id = p_customer), 0);
$$;

-- sale.complete
-- { saleId, documentId, documentNo, financialYear, customerId?, priceMode, notes,
--   lines: [{id, variantId, batchId?, locationId, name, sku, hsn, qty, unitPrice, discount, taxRate,
--            taxableValue, taxAmount, lineTotal}],
--   payments: [{method, amount, reference}], totals: {subtotal, discountTotal, taxableTotal, taxTotal, grandTotal} }
-- A completed sale is never rejected for a business reason: it is recorded; problems become issues and
-- stock shortfalls become discrepancies (D14).
create function app.op_sale_complete(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
  v_actor uuid := (p_ctx->>'actor')::uuid; v_approver uuid := nullif(p_ctx->>'approver', '')::uuid;
  v_id uuid := app.req_uuid(v_p, 'saleId'); v_doc uuid; v_no text := v_p->>'documentNo';
  v_issues jsonb := '[]'::jsonb; v_profile public.shop_tax_profiles%rowtype; v_mode text;
  l jsonb; pmt jsonb; v_line int := 0; v_var uuid; v_loc uuid; v_qty numeric; v_price numeric; v_disc numeric;
  v_rate numeric; v_srv_rate numeric; a record; v_sub numeric := 0; v_dtot numeric := 0; v_ttot numeric := 0;
  v_taxtot numeric := 0; v_grand numeric := 0; v_paid numeric := 0; v_credit numeric := 0;
  v_remaining numeric; b record; v_take numeric; v_disc_id uuid; v_short numeric; v_cost numeric;
  v_limit numeric; v_cur_price numeric; v_archived boolean; v_customer public.customers%rowtype; v_seq int;
  v_charges_tax boolean; v_on date := ((p_ctx->>'occurredAt')::timestamptz at time zone 'Asia/Kolkata')::date;
  v_discrepancies jsonb := '[]'::jsonb;
begin
  if exists (select 1 from public.sales where id = v_id) then perform app.fail('conflict:duplicate', 'Sale already recorded'); end if;
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'A sale needs at least one line'); end if;
  select * into v_profile from public.shop_tax_profiles where shop_id = v_shop;
  v_charges_tax := v_profile.registration = 'regular';
  v_mode := coalesce(v_p->>'priceMode', v_profile.price_mode);
  if v_mode not in ('inclusive','exclusive') then v_mode := 'inclusive'; end if;

  if v_no is null or v_no !~ ('^' || (p_ctx->>'seriesCode') || '/') then
    v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'document_number_format', 'documentNo', v_no));
    v_no := coalesce(v_no, 'X') || '';
  end if;
  if exists (select 1 from public.sales where organization_id = v_org and document_no = v_no) then
    v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'duplicate_document_number', 'documentNo', v_no));
    v_no := v_no || '-D' || left(v_id::text, 4);
  end if;

  if app.opt_uuid(v_p, 'customerId') is not null then
    select * into v_customer from public.customers where id = (v_p->>'customerId')::uuid and organization_id = v_org;
    if not found then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'unknown_customer'));
    end if;
  end if;

  v_doc := app.ensure_doc(p_ctx, coalesce(app.opt_uuid(v_p, 'documentId'), v_id), 'sale', v_no, null);
  insert into public.sales (id, organization_id, shop_id, device_id, document_no, customer_id, price_mode, subtotal,
    discount_total, taxable_total, tax_total, grand_total, paid_total, credit_total, tax_profile, notes, created_by, op_id, occurred_at)
  values (v_id, v_org, v_shop, (p_ctx->>'deviceId')::uuid, v_no, v_customer.id, v_mode, 0, 0, 0, 0, 0, 0, 0,
    jsonb_build_object('registration', v_profile.registration, 'gstin', v_profile.gstin, 'chargesTax', v_charges_tax),
    v_p->>'notes', v_actor, (p_ctx->>'opId')::uuid, (p_ctx->>'occurredAt')::timestamptz);

  v_limit := greatest(app.user_limit(v_actor, v_org, v_shop, 'sale.discount', 'discount'),
                      coalesce(app.user_limit(v_approver, v_org, v_shop, 'sale.discount', 'discount'), 0));

  for l in select jsonb_array_elements(v_p->'lines') loop
    v_line := v_line + 1;
    v_var := app.req_uuid(l, 'variantId'); v_loc := app.opt_uuid(l, 'locationId');
    v_qty := app.req_qty(l, 'qty'); v_price := app.req_money(l, 'unitPrice');
    v_disc := coalesce(app.req_money(l || jsonb_build_object('discount', coalesce(l->>'discount', '0')), 'discount'), 0);
    v_rate := coalesce((l->>'taxRate')::numeric, 0);
    if not exists (select 1 from public.product_variants where id = v_var and organization_id = v_org) then
      perform app.fail('rejected:invalid_reference', 'Unknown product in sale line ' || v_line);
    end if;
    select (pv.archived_at is not null or p.archived_at is not null), pv.selling_price into v_archived, v_cur_price
      from public.product_variants pv join public.products p on p.id = pv.product_id where pv.id = v_var;
    if v_archived then v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'archived_product', 'line', v_line)); end if;
    v_srv_rate := case when v_charges_tax then app.tax_rate_for(v_var, v_on) else 0 end;
    if v_srv_rate <> v_rate then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'tax_rate_mismatch', 'line', v_line,
                    'device', v_rate, 'server', v_srv_rate));
    end if;
    select * into a from app.line_amounts(v_qty, v_price, v_disc, v_rate, v_mode);
    if v_disc > a.gross then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'discount_exceeds_line', 'line', v_line));
    end if;
    if a.gross > 0 and (v_disc / a.gross * 100 > v_limit
        or (v_price < v_cur_price and (v_cur_price - v_price) / nullif(v_cur_price, 0) * 100 > v_limit)) then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'discount_over_limit', 'line', v_line, 'limitPct', v_limit));
    end if;
    if (l ? 'lineTotal' and (l->>'lineTotal')::numeric <> a.total) or (l ? 'taxAmount' and (l->>'taxAmount')::numeric <> a.tax) then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'line_arithmetic_mismatch', 'line', v_line,
                    'deviceTotal', l->>'lineTotal', 'serverTotal', a.total));
    end if;
    -- device values are what the customer was charged: they are recorded as sent
    insert into public.sale_items (id, organization_id, shop_id, sale_id, line_no, variant_id, batch_id, location_id, name, sku,
      hsn_code, qty, unit_price, discount, taxable_value, tax_rate, tax_amount, line_total)
    values (app.req_uuid(l, 'id'), v_org, v_shop, v_id, v_line, v_var, app.opt_uuid(l, 'batchId'), v_loc,
      coalesce(nullif(l->>'name', ''), 'Item'), l->>'sku', l->>'hsn', v_qty, v_price, v_disc,
      coalesce((l->>'taxableValue')::numeric, a.taxable), v_rate, coalesce((l->>'taxAmount')::numeric, a.tax),
      coalesce((l->>'lineTotal')::numeric, a.total));
    v_sub := v_sub + a.gross; v_dtot := v_dtot + v_disc;
    v_ttot := v_ttot + coalesce((l->>'taxableValue')::numeric, a.taxable);
    v_taxtot := v_taxtot + coalesce((l->>'taxAmount')::numeric, a.tax);
    v_grand := v_grand + coalesce((l->>'lineTotal')::numeric, a.total);

    -- stock: take what exists at the line's location (FEFO across batches when none given); record the rest
    v_remaining := v_qty;
    if v_loc is not null and exists (select 1 from public.locations where id = v_loc and shop_id = v_shop) then
      for b in
        select ib.batch_id, ib.qty from public.inventory_balances ib left join public.batches bt on bt.id = ib.batch_id
        where ib.location_id = v_loc and ib.variant_id = v_var and ib.condition = 'sellable' and ib.qty > 0
          and (app.opt_uuid(l, 'batchId') is null or ib.batch_id = (l->>'batchId')::uuid)
        order by bt.expiry_date nulls last, bt.batch_no nulls first
        for update of ib
      loop
        exit when v_remaining <= 0;
        v_take := least(b.qty, v_remaining);
        perform app.post_move(p_ctx, v_doc, 'sale', v_var, b.batch_id, v_take, v_loc, 'sellable', null, null, null,
                              (l->>'id')::uuid);
        v_remaining := v_remaining - v_take;
      end loop;
    else
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'unknown_location', 'line', v_line));
    end if;
    v_cost := app.current_avg_cost(v_shop, v_var);
    insert into public.sale_item_costs (id, organization_id, shop_id, unit_cost, provisional)
    values ((l->>'id')::uuid, v_org, v_shop, coalesce(v_cost, 0), v_cost is null or v_remaining > 0);
    perform app.log_change(v_org, v_shop, 'sale_item_costs', (l->>'id')::uuid);
    if v_remaining > 0 then
      insert into public.stock_discrepancies (organization_id, shop_id, op_id, sale_id, sale_item_id, variant_id, batch_id,
                                              location_id, qty_short)
      values (v_org, v_shop, (p_ctx->>'opId')::uuid, v_id, (l->>'id')::uuid, v_var, app.opt_uuid(l, 'batchId'),
              case when exists (select 1 from public.locations where id = v_loc and shop_id = v_shop) then v_loc end, v_remaining)
      returning id into v_disc_id;
      perform app.log_change(v_org, v_shop, 'stock_discrepancies', v_disc_id);
      v_discrepancies := v_discrepancies || jsonb_build_array(jsonb_build_object('discrepancyId', v_disc_id, 'line', v_line,
                           'qtyShort', v_remaining));
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'stock_shortfall', 'line', v_line,
                    'qtyShort', v_remaining, 'discrepancyId', v_disc_id));
    end if;
    perform app.log_change(v_org, v_shop, 'sale_items', (l->>'id')::uuid);
  end loop;

  for pmt in select jsonb_array_elements(coalesce(v_p->'payments', '[]'::jsonb)) loop
    if pmt->>'method' not in ('cash','upi','card','credit') or coalesce((pmt->>'amount')::numeric, 0) <= 0 then
      perform app.fail('rejected:invalid_payload', 'Invalid payment line');
    end if;
    insert into public.sale_payments (organization_id, shop_id, sale_id, method, amount, reference, occurred_at)
    values (v_org, v_shop, v_id, pmt->>'method', (pmt->>'amount')::numeric, pmt->>'reference', (p_ctx->>'occurredAt')::timestamptz);
    if pmt->>'method' = 'credit' then v_credit := v_credit + (pmt->>'amount')::numeric;
    else v_paid := v_paid + (pmt->>'amount')::numeric; end if;
  end loop;
  if v_paid + v_credit <> v_grand then
    v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'payment_mismatch', 'paid', v_paid + v_credit, 'total', v_grand));
  end if;
  if v_credit > 0 then
    if v_customer.id is null then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'credit_without_customer'));
    elsif app.customer_due(v_customer.id) + v_credit > v_customer.credit_limit then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'credit_limit_exceeded',
                    'limit', v_customer.credit_limit, 'due', app.customer_due(v_customer.id) + v_credit));
    end if;
  end if;
  if v_p ? 'totals' and ((v_p->'totals'->>'grandTotal')::numeric is distinct from v_grand) then
    v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'total_mismatch',
                  'device', v_p->'totals'->>'grandTotal', 'server', v_grand));
  end if;

  update public.sales set subtotal = v_sub, discount_total = v_dtot, taxable_total = v_ttot, tax_total = v_taxtot,
    grand_total = v_grand, paid_total = v_paid, credit_total = v_credit, issues = v_issues where id = v_id;
  perform app.log_change(v_org, v_shop, 'sale_payments', x.id) from public.sale_payments x where x.sale_id = v_id;

  -- document series: highest number seen per device and financial year
  v_seq := nullif(regexp_replace(split_part(v_no, '/', 3), '[^0-9].*$', ''), '')::int;
  if v_seq is not null then
    insert into public.document_series (organization_id, shop_id, device_id, document_type, financial_year, prefix, last_seen_no)
    values (v_org, v_shop, (p_ctx->>'deviceId')::uuid, 'sale', coalesce(split_part(v_no, '/', 2), ''), p_ctx->>'seriesCode', v_seq)
    on conflict (device_id, document_type, financial_year) do update
      set last_seen_no = greatest(public.document_series.last_seen_no, excluded.last_seen_no);
  end if;
  perform app.log_change(v_org, v_shop, 'sales', v_id);
  return jsonb_build_object('saleId', v_id, 'documentNo', v_no, 'issues', v_issues, 'discrepancies', v_discrepancies);
end $$;

-- sale.return { returnId, documentId, saleId, documentNo, reason, refundMethod, refundTotal,
--               lines: [{saleItemId, qty, restock: sellable|damaged|none, locationId}] }
create function app.op_sale_return(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'returnId'); v_sale public.sales%rowtype; v_doc uuid; l jsonb;
        v_item public.sale_items%rowtype; v_qty numeric; v_amount numeric; v_tax numeric; v_total numeric := 0;
        v_loc uuid; v_rid uuid; v_actor uuid := (p_ctx->>'actor')::uuid; v_pay uuid; v_method text := v_p->>'refundMethod';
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
    v_amount := round(v_item.line_total * v_qty / v_item.qty, 2);
    v_tax := round(v_item.tax_amount * v_qty / v_item.qty, 2);
    v_total := v_total + v_amount;
    v_loc := app.opt_uuid(l, 'locationId');
    insert into public.sales_return_items (organization_id, shop_id, return_id, sale_item_id, qty, restock, location_id, amount, tax_amount)
    values (v_org, v_shop, v_id, v_item.id, v_qty, coalesce(l->>'restock', 'sellable'), v_loc, v_amount, v_tax) returning id into v_rid;
    update public.sale_items set qty_returned = qty_returned + v_qty where id = v_item.id;
    if coalesce(l->>'restock', 'sellable') in ('sellable','damaged') then
      if v_loc is null then perform app.fail('rejected:invalid_payload', 'Choose where the returned goods go'); end if;
      perform app.validate_location(v_org, v_shop, v_loc);
      perform app.post_move(p_ctx, v_doc, 'sale_return', v_item.variant_id, v_item.batch_id, v_qty, null, null, v_loc,
                            (l->>'restock')::public.stock_condition, null, v_rid);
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

-- customer.payment { id, customerId, amount, method, reference }
create function app.op_customer_payment(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  perform app.check_ref('customers', v_org, app.req_uuid(v_p, 'customerId'), 'Customer');
  begin
    insert into public.customer_payments (id, organization_id, shop_id, customer_id, amount, method, reference, op_id, created_by, occurred_at)
    values (v_id, v_org, v_shop, (v_p->>'customerId')::uuid, app.req_money(v_p, 'amount', false), v_p->>'method', v_p->>'reference',
            (p_ctx->>'opId')::uuid, (p_ctx->>'actor')::uuid, (p_ctx->>'occurredAt')::timestamptz);
  exception when check_violation then perform app.fail('rejected:invalid_payload', 'Invalid payment method');
  end;
  perform app.log_change(v_org, v_shop, 'customer_payments', v_id);
  return '{}'::jsonb;
end $$;

-- expense.create { id, categoryId, amount, paidVia, expenseDate, payee, note }
create function app.op_expense_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  perform app.check_ref('expense_categories', v_org, app.req_uuid(v_p, 'categoryId'), 'Expense category');
  begin
    insert into public.expenses (id, organization_id, shop_id, category_id, amount, paid_via, expense_date, payee, note, created_by, op_id)
    values (v_id, v_org, v_shop, (v_p->>'categoryId')::uuid, app.req_money(v_p, 'amount', false), v_p->>'paidVia',
            coalesce((v_p->>'expenseDate')::date, (p_ctx->>'occurredAt')::date), v_p->>'payee', v_p->>'note',
            (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  exception when check_violation then perform app.fail('rejected:invalid_payload', 'Invalid payment method');
            when unique_violation then perform app.fail('conflict:duplicate', 'Expense exists');
  end;
  perform app.log_change(v_org, v_shop, 'expenses', v_id);
  return '{}'::jsonb;
end $$;

-- expense.reverse { id (new), reversalOf, reason }: posted records are never edited
create function app.op_expense_reverse(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_e public.expenses%rowtype;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  select * into v_e from public.expenses where id = app.req_uuid(v_p, 'reversalOf') and organization_id = v_org;
  if not found or v_e.reversal_of is not null then perform app.fail('conflict:invalid_reference', 'Expense not found'); end if;
  begin
    insert into public.expenses (id, organization_id, shop_id, category_id, amount, paid_via, expense_date, payee, note,
                                 reversal_of, created_by, op_id)
    values (v_id, v_org, v_e.shop_id, v_e.category_id, -v_e.amount, v_e.paid_via, (p_ctx->>'occurredAt')::date, v_e.payee,
            app.req_text(v_p, 'reason', 300), v_e.id, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  exception when unique_violation then perform app.fail('conflict:already_reversed', 'This expense was already reversed');
  end;
  perform app.log_change(v_org, v_e.shop_id, 'expenses', v_id);
  return '{}'::jsonb;
end $$;

create function app.op_expense_category_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin perform app.upsert_entity(p_ctx, 'expense_categories', array['name','archived_at']); return '{}'::jsonb; end $$;

insert into app.op_types (type, perm, is_stock, is_cost, is_sale) values
  ('supplier.upsert','supplier.edit', false, false, false), ('customer.upsert','customer.edit', false, false, false),
  ('po.create','po.create', false, false, false), ('po.approve','po.create', false, false, false),
  ('po.cancel','po.approve', false, false, false),
  ('purchase.receive','po.create', true, false, false), ('purchase.return','po.create', true, false, false),
  ('cost.po_prices','cost.view', false, true, false), ('cost.purchase_invoice','cost.view', false, true, false),
  ('cost.supplier_payment','cost.view', false, true, false), ('cost.supplier_price','cost.view', false, true, false),
  ('sale.complete','sale.create', true, false, true), ('sale.return','sale.create', true, false, true),
  ('customer.payment','sale.create', false, false, false),
  ('expense.create','expense.create', false, false, false), ('expense.reverse','finance.view', false, false, false),
  ('expense_category.upsert','finance.view', false, false, false);

-- Sale lines vs ledger outflow + recorded shortfall (REC check 3)
create function app.sale_line_mismatches(p_shop uuid)
returns table (sale_item_id uuid, expected numeric, actual numeric)
language sql stable security definer set search_path = '' as $$
  select si.id, si.qty,
         coalesce((select sum(t.qty) from public.inventory_transactions t where t.ref_item_id = si.id and t.txn_type = 'sale'), 0)
       + coalesce((select sum(d.qty_short) from public.stock_discrepancies d where d.sale_item_id = si.id), 0)
  from public.sale_items si
  where si.shop_id = p_shop
    and si.qty <> coalesce((select sum(t.qty) from public.inventory_transactions t where t.ref_item_id = si.id and t.txn_type = 'sale'), 0)
              + coalesce((select sum(d.qty_short) from public.stock_discrepancies d where d.sale_item_id = si.id), 0);
$$;
