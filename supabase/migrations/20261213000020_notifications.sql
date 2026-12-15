-- Phase 6: in-app notifications (D57). No email, SMS, WhatsApp or other outside service.
--
-- Notifications are DERIVED, read-only facts about business records. A scan (app.notifications_scan) reads the records
-- and keeps one notification row per underlying event (deduplicated by kind + subject); it writes nothing but the
-- notification tables and their change log, so it can never change stock or money. Rows reach devices through the
-- normal pull (offline access after sync); notifications about supplier money travel only on the cost channel
-- (cost_notifications, restricted, stored encrypted on devices, D7). Per-user read/dismiss state and shop settings are
-- changed through apply_operation like everything else, so they work offline.

-- ---------------------------------------------------------------------------
-- 1. Catalogue of kinds: audience (the permission that sees it), scope, threshold default
-- ---------------------------------------------------------------------------
create table app.notification_kinds (
  kind text primary key,
  audience text not null references public.permissions(code),
  scope text not null check (scope in ('shop','organization')),
  cost boolean not null default false,            -- kept in cost_notifications (cost channel)
  event boolean not null default false,           -- a one-off event: never resolved by a later scan
  threshold_default int,                          -- null = the kind has no threshold
  threshold_unit text check (threshold_unit in ('days','hours')),
  label text not null
);
insert into app.notification_kinds values
  ('stock_out',               'stock.move',       'shop',         false, false, null, null,    'Out of stock'),
  ('stock_low',               'stock.move',       'shop',         false, false, null, null,    'Low stock'),
  ('reorder_suggestion',      'po.create',        'shop',         false, false, null, null,    'Reorder suggestion'),
  ('po_overdue',              'po.create',        'shop',         false, false, 0,    'days',  'Overdue purchase order'),
  ('supplier_payment_due',    'cost.view',        'organization', true,  false, 3,    'days',  'Supplier payment due'),
  ('customer_credit_overdue', 'finance.view',     'organization', false, false, 30,   'days',  'Overdue customer credit'),
  ('stock_written_off',       'stock.adjust',     'shop',         false, true,  7,    'days',  'Damaged or expired stock'),
  ('discrepancy_open',        'stock.adjust',     'shop',         false, false, null, null,    'Stock discrepancy'),
  ('approval_pending',        'po.approve',       'shop',         false, false, null, null,    'Approval pending'),
  ('sync_conflict',           'conflict.resolve', 'shop',         false, false, null, null,    'Sync problem'),
  ('device_stale',            'device.manage',    'shop',         false, false, 24,   'hours', 'Device not syncing'),
  ('daily_summary',           'org.manage',       'shop',         false, true,  null, null,    'Daily business summary');

-- Audiences whose notifications may carry amounts (data.money). Everyone else gets quantities and names only.
create function app.notification_money_audience(p_audience text) returns boolean
language sql immutable set search_path = '' as $$ select p_audience in ('finance.view','cost.view','org.manage') $$;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  shop_id uuid,                                    -- null: about the whole organization (customers, suppliers)
  kind text not null references app.notification_kinds(kind),
  subject_key text not null,                       -- deduplication: one row per kind and subject
  audience text not null references public.permissions(code),
  recipient_user_id uuid,                          -- also shown to this user (their own failed operation)
  severity text not null check (severity in ('critical','warning','info')),
  title text not null check (length(title) between 1 and 200),
  body text not null check (length(body) <= 1000),
  link text not null check (link ~ '^/[a-z0-9/_-]*(\?[A-Za-z0-9=&_.-]*)?$'),
  entity text,
  entity_id uuid,
  data jsonb not null default '{}'::jsonb,
  episode int not null default 1 check (episode >= 1),   -- raised again after it was resolved: a new episode
  raised_at timestamptz not null default now(),
  resolved_at timestamptz,
  updated_at timestamptz not null default now(),
  unique nulls not distinct (organization_id, shop_id, kind, subject_key),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id),
  check (app.notification_money_audience(audience) or not data ? 'money')
);
create index notifications_shop on public.notifications (organization_id, shop_id, resolved_at);

-- Same shape; only the cost channel carries it (supplier money is cost data, D7)
create table public.cost_notifications (like public.notifications including defaults including constraints);
alter table public.cost_notifications add primary key (id);
alter table public.cost_notifications add constraint cost_notifications_dedupe
  unique nulls not distinct (organization_id, shop_id, kind, subject_key);
alter table public.cost_notifications add foreign key (organization_id) references public.organizations(id);
alter table public.cost_notifications add foreign key (organization_id, shop_id) references public.shops(organization_id, id);
alter table public.cost_notifications add check (audience = 'cost.view');

-- Per-user state. One row per notification and user; read/dismissed per episode, so a raised-again notification is unread.
create table public.notification_states (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  shop_id uuid,                                    -- the notification's shop (null for organization notifications)
  notification_id uuid not null,
  user_id uuid not null references auth.users(id),
  read_episode int not null default 0 check (read_episode >= 0),
  dismissed_episode int not null default 0 check (dismissed_episode >= 0),
  op_id uuid,
  updated_at timestamptz not null default now(),
  unique (notification_id, user_id)
);

-- Preferences and thresholds. Shop kinds: one row per shop. Organization kinds (customers and suppliers belong to the
-- whole organization): one row with shop_id null. No row = enabled with the default threshold.
create table public.notification_settings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  shop_id uuid,
  kind text not null references app.notification_kinds(kind),
  enabled boolean not null default true,
  threshold int check (threshold between 0 and 3650),
  version int not null default 1,
  updated_at timestamptz not null default now(),
  unique nulls not distinct (organization_id, shop_id, kind),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);

-- last scan per shop (throttle); not pulled
create table app.notification_scans (
  organization_id uuid not null,
  shop_id uuid,                                    -- null: the organization rules
  last_at timestamptz not null,
  unique nulls not distinct (organization_id, shop_id)
);

insert into app.pull_entities (entity, shop_scoped, restricted) values
  ('notifications', true, false), ('cost_notifications', true, true),
  ('notification_states', true, false), ('notification_settings', true, false);

-- ---------------------------------------------------------------------------
-- 3. Row-level security: read only, by audience; no direct writes (only the definer functions below write)
-- ---------------------------------------------------------------------------
-- The caller's permissions as a set, evaluated once per query (D54): shop_id null = the role covers every shop.
create function app.perm_scopes() returns table (organization_id uuid, shop_id uuid, permission_code text)
language sql stable security definer set search_path = '' as $$
  select distinct ur.organization_id, ur.shop_id, rp.permission_code
  from public.user_roles ur
  join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
  join public.role_permissions rp on rp.role_id = ur.role_id
  where ur.user_id = auth.uid();
$$;
revoke execute on function app.perm_scopes() from public, anon;
grant execute on function app.perm_scopes() to authenticated;

alter table public.notifications enable row level security;
alter table public.cost_notifications enable row level security;
alter table public.notification_states enable row level security;
alter table public.notification_settings enable row level security;

-- Visible when the caller holds the audience permission for the shop (or, for organization rows, in any shop), or is
-- the named recipient and still an active member.
create policy notifications_read on public.notifications for select to authenticated using (
  ((organization_id, audience) in (select p.organization_id, p.permission_code from app.perm_scopes() p where p.shop_id is null))
  or ((organization_id, shop_id, audience) in (select p.organization_id, p.shop_id, p.permission_code from app.perm_scopes() p where p.shop_id is not null))
  or (shop_id is null and (organization_id, audience) in (select p.organization_id, p.permission_code from app.perm_scopes() p))
  or (recipient_user_id = (select auth.uid()) and organization_id in (select app.member_orgs())));
create policy cost_notifications_read on public.cost_notifications for select to authenticated using (
  ((organization_id, audience) in (select p.organization_id, p.permission_code from app.perm_scopes() p where p.shop_id is null))
  or ((organization_id, shop_id, audience) in (select p.organization_id, p.shop_id, p.permission_code from app.perm_scopes() p where p.shop_id is not null))
  or (shop_id is null and (organization_id, audience) in (select p.organization_id, p.permission_code from app.perm_scopes() p)));
create policy notification_states_read on public.notification_states for select to authenticated using (
  user_id = (select auth.uid()) and organization_id in (select app.member_orgs()));
create policy notification_settings_read on public.notification_settings for select to authenticated using (
  organization_id in (select app.member_orgs()));

grant select on public.notifications, public.cost_notifications, public.notification_states, public.notification_settings
  to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Helpers
-- ---------------------------------------------------------------------------
create function app.fmt_qty(n numeric) returns text language sql immutable set search_path = '' as $$
  select case when n = trunc(n) then trunc(n)::text else rtrim(rtrim(n::text, '0'), '.') end $$;
create function app.fmt_money(n numeric) returns text language sql immutable set search_path = '' as $$
  select '₹' || to_char(n, 'FM99,99,99,99,990.00') $$;

-- enabled and threshold for a kind (defaults when no row)
create function app.notification_setting(p_org uuid, p_shop uuid, p_kind text, out enabled boolean, out threshold int)
language sql stable security definer set search_path = '' as $$
  select coalesce(s.enabled, true), coalesce(s.threshold, k.threshold_default)
  from app.notification_kinds k
  left join public.notification_settings s on s.organization_id = p_org and s.kind = k.kind
    and s.shop_id is not distinct from (case when k.scope = 'shop' then p_shop end)
  where k.kind = p_kind;
$$;

-- ---------------------------------------------------------------------------
-- 5. The scan. Candidates are collected in a temporary table, then merged:
--    new -> inserted; resolved and seen again -> reopened as a new episode; open and changed -> updated;
--    open, not an event, and no longer true (or the kind was switched off) -> resolved.
--    Only changed rows are logged, all under one change number.
-- ---------------------------------------------------------------------------
create function app.notif_merge(p_org uuid, p_shop uuid, p_scope text, p_now timestamptz) returns int
language plpgsql security definer set search_path = '' as $$
declare t text; r record; n int := 0;
begin
  foreach t in array array['notifications','cost_notifications'] loop
    for r in execute format($q$
      with c as (select * from pg_temp.notif_candidates where tbl = %1$L),
      ins as (
        insert into public.%1$I as x (organization_id, shop_id, kind, subject_key, audience, recipient_user_id, severity,
                               title, body, link, entity, entity_id, data, raised_at, updated_at)
        select organization_id, shop_id, kind, subject_key, audience, recipient_user_id, severity, title, body, link,
               entity, entity_id, data, $1, $1 from c
        on conflict (organization_id, shop_id, kind, subject_key) do update set
          episode = case when x.resolved_at is not null then x.episode + 1 else x.episode end,
          raised_at = case when x.resolved_at is not null then $1 else x.raised_at end,
          resolved_at = null,
          recipient_user_id = excluded.recipient_user_id, severity = excluded.severity, title = excluded.title,
          body = excluded.body, link = excluded.link, entity = excluded.entity, entity_id = excluded.entity_id,
          data = excluded.data, updated_at = $1
        where x.resolved_at is not null or (x.recipient_user_id, x.severity, x.title, x.body, x.link, x.data)
              is distinct from (excluded.recipient_user_id, excluded.severity, excluded.title, excluded.body, excluded.link, excluded.data)
        returning x.id, x.organization_id, x.shop_id),
      res as (
        update public.%1$I x set resolved_at = $1, updated_at = $1
        from app.notification_kinds k
        where k.kind = x.kind and k.scope = $4 and not k.event and k.cost = (%1$L = 'cost_notifications')
          and x.organization_id = $2 and x.shop_id is not distinct from $3 and x.resolved_at is null
          and not exists (select 1 from c where c.kind = x.kind and c.subject_key = x.subject_key)
        returning x.id, x.organization_id, x.shop_id)
      select * from ins union all select * from res $q$, t)
      using p_now, p_org, p_shop, p_scope
    loop
      perform app.log_change(r.organization_id, r.shop_id, t, r.id);
      n := n + 1;
    end loop;
  end loop;
  return n;
end $$;

-- the candidate set of one scan: a temporary table, emptied at the start of each scan, dropped at commit
create function app.notif_candidates_reset() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if to_regclass('pg_temp.notif_candidates') is null then
    create temporary table notif_candidates (tbl text, organization_id uuid, shop_id uuid, kind text,
      subject_key text, audience text, recipient_user_id uuid, severity text, title text, body text, link text,
      entity text, entity_id uuid, data jsonb) on commit drop;
  else
    delete from pg_temp.notif_candidates where true;   -- safeupdate (API roles) refuses a DELETE without WHERE
  end if;
end $$;

create function app.notif_add(p_kind text, p_org uuid, p_shop uuid, p_key text, p_severity text, p_title text, p_body text,
                              p_link text, p_entity text, p_entity_id uuid, p_data jsonb, p_recipient uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into pg_temp.notif_candidates
  select case when k.cost then 'cost_notifications' else 'notifications' end, p_org, p_shop, p_kind, p_key, k.audience,
         p_recipient, p_severity, left(p_title, 200), left(p_body, 1000), p_link, p_entity, p_entity_id, coalesce(p_data, '{}'::jsonb)
  from app.notification_kinds k where k.kind = p_kind;
end $$;

-- Shop rules for one shop at a given time
create function app.notifications_scan_shop(p_shop uuid, p_now timestamptz) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_today date := app.business_date(p_now); r record; s record; v_on boolean; v_th int;
  v_shop public.shops%rowtype;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then raise exception 'unknown shop'; end if;
  v_org := v_shop.organization_id;
  perform app.notif_candidates_reset();

  -- Stock: out of stock, low stock, reorder suggestion. Available = sellable in storage minus active reservations
  -- there, as on the device (computeAlerts); thresholds are the product's own stock settings.
  for r in
    with storage as (select id from public.locations where organization_id = v_org and shop_id = p_shop
                     and kind = 'storage' and archived_at is null),
    phys as (select b.variant_id, sum(b.qty) q from public.inventory_balances b
             where b.organization_id = v_org and b.shop_id = p_shop and b.condition = 'sellable'
               and b.location_id in (select id from storage) group by 1),
    resv as (select sr.variant_id, sum(sr.qty) q from public.stock_reservations sr
             where sr.organization_id = v_org and sr.shop_id = p_shop and sr.status = 'active'
               and sr.location_id in (select id from storage) group by 1)
    select st.variant_id, v.product_id, p.name || coalesce(' – ' || v.name, '') label,
           greatest(coalesce(ph.q, 0) - coalesce(rs.q, 0), 0) avail, st.min_stock, st.max_stock, st.reorder_qty,
           exists (select 1 from public.purchase_orders po join public.purchase_order_items pi on pi.po_id = po.id
                   where po.organization_id = v_org and po.shop_id = p_shop and pi.variant_id = st.variant_id
                     and po.status in ('draft','approved','partially_received')) on_order
    from public.shop_variant_settings st
    join public.product_variants v on v.id = st.variant_id and v.archived_at is null
    join public.products p on p.id = v.product_id and p.archived_at is null
    left join phys ph on ph.variant_id = st.variant_id
    left join resv rs on rs.variant_id = st.variant_id
    where st.organization_id = v_org and st.shop_id = p_shop
  loop
    if r.avail <= 0 then
      if (app.notification_setting(v_org, p_shop, 'stock_out')).enabled then
        perform app.notif_add('stock_out', v_org, p_shop, r.variant_id::text, 'critical', r.label || ' is out of stock',
          'Nothing left to sell' || case when r.min_stock > 0 then ' (minimum ' || app.fmt_qty(r.min_stock) || ').' else '.' end,
          '/products/view?id=' || r.product_id, 'product_variants', r.variant_id,
          jsonb_build_object('variantId', r.variant_id, 'available', r.avail, 'min', r.min_stock));
      end if;
    elsif r.min_stock > 0 and r.avail <= r.min_stock then
      if (app.notification_setting(v_org, p_shop, 'stock_low')).enabled then
        perform app.notif_add('stock_low', v_org, p_shop, r.variant_id::text, 'warning', r.label || ' is running low',
          app.fmt_qty(r.avail) || ' left (minimum ' || app.fmt_qty(r.min_stock) || ').',
          '/products/view?id=' || r.product_id, 'product_variants', r.variant_id,
          jsonb_build_object('variantId', r.variant_id, 'available', r.avail, 'min', r.min_stock));
      end if;
    else
      continue;
    end if;
    -- simpleReorder (src/modules/domain.ts): reorder quantity, else up to maximum, else twice the minimum
    declare v_sug numeric := case when r.reorder_qty > 0 then r.reorder_qty
                                  when r.max_stock is not null and r.max_stock > r.avail then r.max_stock - r.avail
                                  when r.min_stock >= r.avail then r.min_stock * 2 - r.avail end;
    begin
      if v_sug > 0 and not r.on_order and (app.notification_setting(v_org, p_shop, 'reorder_suggestion')).enabled then
        perform app.notif_add('reorder_suggestion', v_org, p_shop, r.variant_id::text, 'info',
          'Reorder ' || r.label, 'Suggested order: ' || app.fmt_qty(v_sug) || ' (' || app.fmt_qty(r.avail) || ' available).',
          '/purchases/edit', 'product_variants', r.variant_id,
          jsonb_build_object('variantId', r.variant_id, 'suggest', v_sug, 'available', r.avail));
      end if;
    end;
  end loop;

  -- Purchase orders past their expected date (plus the grace days), still not fully received
  select * into s from app.notification_setting(v_org, p_shop, 'po_overdue');
  if s.enabled then
    for r in select po.id, po.po_no, po.expected_date, su.name supplier from public.purchase_orders po
             join public.suppliers su on su.id = po.supplier_id
             where po.organization_id = v_org and po.shop_id = p_shop and po.status in ('approved','partially_received')
               and po.expected_date is not null and v_today > po.expected_date + s.threshold loop
      perform app.notif_add('po_overdue', v_org, p_shop, r.id::text, 'warning', 'Order ' || r.po_no || ' is overdue',
        r.supplier || ': expected ' || to_char(r.expected_date, 'DD Mon YYYY') || ', ' || (v_today - r.expected_date) || ' day(s) late.',
        '/purchases/view?id=' || r.id, 'purchase_orders', r.id,
        jsonb_build_object('expected', r.expected_date, 'daysLate', v_today - r.expected_date));
    end loop;
  end if;

  -- Damaged, expired or written-off stock recorded in the last N days (one per stock document; an event)
  select * into s from app.notification_setting(v_org, p_shop, 'stock_written_off');
  if s.enabled then
    for r in select d.id, d.type, d.reason, d.occurred_at, count(*) lines, sum(t.qty) qty,
                    bool_or(t.txn_type = 'write_off') wo, bool_or(t.to_condition = 'expired' or t.from_condition = 'expired') exp,
                    min(p.name || coalesce(' – ' || v.name, '')) first_label
             from public.stock_documents d
             join public.inventory_transactions t on t.document_id = d.id
             join public.product_variants v on v.id = t.variant_id join public.products p on p.id = v.product_id
             where d.organization_id = v_org and d.shop_id = p_shop and d.status = 'posted'
               and d.occurred_at >= p_now - make_interval(days => coalesce(s.threshold, 7))
               and (t.txn_type = 'write_off'
                    or (t.to_condition in ('damaged','expired') and t.from_condition is distinct from t.to_condition))
             group by d.id loop
      perform app.notif_add('stock_written_off', v_org, p_shop, r.id::text, 'warning',
        case when r.wo then 'Stock written off' when r.exp then 'Expired stock recorded' else 'Damaged stock recorded' end,
        app.fmt_qty(r.qty) || ' unit(s) of ' || r.first_label || case when r.lines > 1 then ' and ' || (r.lines - 1) || ' more line(s)' else '' end
          || coalesce(' — ' || nullif(r.reason, ''), '') || '.',
        '/stock/history', 'stock_documents', r.id,
        jsonb_build_object('documentType', r.type, 'qty', r.qty, 'lines', r.lines, 'occurredAt', r.occurred_at));
    end loop;
  end if;

  -- Open stock discrepancies (sold without recorded stock): need a manager's resolution
  if (app.notification_setting(v_org, p_shop, 'discrepancy_open')).enabled then
    for r in select d.id, d.qty_short - d.qty_resolved open_qty, d.detected_at, p.name || coalesce(' – ' || v.name, '') label
             from public.stock_discrepancies d join public.product_variants v on v.id = d.variant_id
             join public.products p on p.id = v.product_id
             where d.organization_id = v_org and d.shop_id = p_shop and d.status in ('open','partly_resolved') loop
      perform app.notif_add('discrepancy_open', v_org, p_shop, r.id::text, 'critical', 'Stock discrepancy: ' || r.label,
        app.fmt_qty(r.open_qty) || ' sold without recorded stock since ' || to_char(app.business_date(r.detected_at), 'DD Mon YYYY') || '. Needs resolution.',
        '/stock/discrepancies', 'stock_discrepancies', r.id, jsonb_build_object('openQty', r.open_qty));
    end loop;
  end if;

  -- Approvals waiting: draft purchase orders (the approver). A count that differs from the server is refused as a
  -- conflict (count_stale), so it arrives as a sync problem below.
  if (app.notification_setting(v_org, p_shop, 'approval_pending')).enabled then
    for r in select po.id, po.po_no, su.name supplier from public.purchase_orders po join public.suppliers su on su.id = po.supplier_id
             where po.organization_id = v_org and po.shop_id = p_shop and po.status = 'draft' loop
      perform app.notif_add('approval_pending', v_org, p_shop, 'po:' || r.id, 'info', 'Order ' || r.po_no || ' needs approval',
        'Purchase order for ' || r.supplier || ' is waiting for approval.', '/purchases/view?id=' || r.id, 'purchase_orders', r.id, '{}'::jsonb);
    end loop;
  end if;

  -- Operations the server refused (open conflicts): resolvers, and the person who recorded it
  if (app.notification_setting(v_org, p_shop, 'sync_conflict')).enabled then
    for r in select c.id, c.op_type, c.message, c.restricted, c.actor_user_id from public.sync_conflicts c
             where c.organization_id = v_org and c.shop_id = p_shop and c.status = 'open' loop
      perform app.notif_add('sync_conflict', v_org, p_shop, r.id::text, 'critical', 'Could not save: ' || replace(r.op_type, '.', ' '),
        case when r.restricted then 'A cost entry needs attention in the Sync Centre.' else r.message end,
        '/sync', 'sync_conflicts', r.id, jsonb_build_object('opType', r.op_type), r.actor_user_id);
    end loop;
  end if;

  -- Devices with unsent work that have not synced for N hours
  select * into s from app.notification_setting(v_org, p_shop, 'device_stale');
  if s.enabled then
    for r in select d.id, d.name, d.pending_count, d.last_seen_at from public.devices d
             where d.organization_id = v_org and d.shop_id = p_shop and d.status = 'active' and d.pending_count > 0
               and coalesce(d.last_seen_at, d.created_at) < p_now - make_interval(hours => s.threshold) loop
      perform app.notif_add('device_stale', v_org, p_shop, r.id::text, 'critical', 'Device ' || r.name || ' has unsynced work',
        r.pending_count || ' change(s) waiting; last synced ' || coalesce(to_char(r.last_seen_at at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI'), 'never') || '.',
        '/admin/devices', 'devices', r.id, jsonb_build_object('pending', r.pending_count));
    end loop;
  end if;

  -- Daily summary of the previous business day, for the owner (an event, one per day)
  if (app.notification_setting(v_org, p_shop, 'daily_summary')).enabled and app.business_date(v_shop.created_at) <= v_today - 1 then
    declare d date := v_today - 1; v_bills int; v_sales numeric; v_credit numeric; v_ret numeric; v_exp numeric; v_paid numeric;
    begin
      select count(*), coalesce(sum(grand_total), 0), coalesce(sum(credit_total), 0) into v_bills, v_sales, v_credit
        from public.sales where shop_id = p_shop and app.business_date(occurred_at) = d;
      select coalesce(sum(refund_total), 0) into v_ret from public.sales_returns where shop_id = p_shop and app.business_date(occurred_at) = d;
      select coalesce(sum(amount), 0) into v_exp from public.expenses where shop_id = p_shop and expense_date = d;
      select coalesce(sum(amount), 0) into v_paid from public.customer_payments where shop_id = p_shop and app.business_date(occurred_at) = d;
      perform app.notif_add('daily_summary', v_org, p_shop, d::text, 'info', 'Summary for ' || to_char(d, 'DD Mon YYYY'),
        v_bills || ' bill(s), sales ' || app.fmt_money(v_sales) || ', returns ' || app.fmt_money(v_ret) || ', expenses '
          || app.fmt_money(v_exp) || ', credit given ' || app.fmt_money(v_credit) || ', customer payments ' || app.fmt_money(v_paid) || '.',
        '/reports', null, null,
        jsonb_build_object('date', d, 'bills', v_bills, 'money', jsonb_build_object('sales', v_sales, 'returns', v_ret,
          'expenses', v_exp, 'creditGiven', v_credit, 'customerPayments', v_paid)));
    end;
  end if;

  return app.notif_merge(v_org, p_shop, 'shop', p_now);
end $$;

-- Organization rules (customers and suppliers belong to the whole organization)
create function app.notifications_scan_org(p_org uuid, p_now timestamptz) returns int
language plpgsql security definer set search_path = '' as $$
declare v_today date := app.business_date(p_now); r record; s record;
begin
  perform app.notif_candidates_reset();

  -- Customer credit older than N days. Ageing takes payments and credit refunds against the oldest credit first; the
  -- balance itself is app.customer_due (report_dues). Nothing is allocated or stored: this only decides the reminder.
  select * into s from app.notification_setting(p_org, null, 'customer_credit_overdue');
  if s.enabled then
    for r in
      with c as (
        select cu.id, cu.name, app.customer_due(cu.id) due,
          coalesce((select sum(sa.credit_total) from public.sales sa where sa.customer_id = cu.id
                    and app.business_date(sa.occurred_at) < v_today - s.threshold), 0) old_credit,
          coalesce((select sum(sp.amount) from public.sale_payments sp join public.sales sa on sa.id = sp.sale_id
                    where sa.customer_id = cu.id and sp.kind = 'refund' and sp.method = 'credit'), 0)
          + coalesce((select sum(cp.amount) from public.customer_payments cp where cp.customer_id = cu.id), 0) reductions
        from public.customers cu where cu.organization_id = p_org)
      select *, least(due, greatest(old_credit - reductions, 0)) overdue from c where due > 0
    loop
      if r.overdue > 0 then
        perform app.notif_add('customer_credit_overdue', p_org, null, r.id::text, 'warning', r.name || ': credit overdue',
          app.fmt_money(r.overdue) || ' of ' || app.fmt_money(r.due) || ' due is older than ' || s.threshold || ' day(s).',
          '/customers/view?id=' || r.id, 'customers', r.id,
          jsonb_build_object('money', jsonb_build_object('overdue', r.overdue, 'due', r.due), 'days', s.threshold));
      end if;
    end loop;
  end if;

  -- Supplier payments due within N days or overdue. Balance = report_dues (invoices − payments − returns − credits);
  -- invoices fall due on their due date (invoice date when none); amounts paid or credited settle the earliest first.
  select * into s from app.notification_setting(p_org, null, 'supplier_payment_due');
  if s.enabled then
    for r in
      with red as (
        select su.id, su.name,
          coalesce((select sum(amount) from public.supplier_payments where supplier_id = su.id), 0)
          + coalesce((select sum(amount) from public.purchase_return_costs where supplier_id = su.id), 0)
          + coalesce((select sum(amount) from public.supplier_return_credits where supplier_id = su.id), 0) reductions,
          coalesce((select sum(amount) from public.purchase_invoices where supplier_id = su.id), 0) invoiced
        from public.suppliers su where su.organization_id = p_org),
      inv as (
        select i.supplier_id, coalesce(i.due_date, i.invoice_date) due_on,
               sum(i.amount) over (partition by i.supplier_id order by coalesce(i.due_date, i.invoice_date), i.invoice_date, i.id) cum
        from public.purchase_invoices i where i.organization_id = p_org)
      select red.id, red.name, red.invoiced - red.reductions balance,
        least(red.invoiced - red.reductions, greatest(coalesce((select max(cum) from inv where inv.supplier_id = red.id
              and inv.due_on <= v_today + s.threshold), 0) - red.reductions, 0)) due_now,
        least(red.invoiced - red.reductions, greatest(coalesce((select max(cum) from inv where inv.supplier_id = red.id
              and inv.due_on < v_today), 0) - red.reductions, 0)) overdue,
        (select min(due_on) from inv where inv.supplier_id = red.id and inv.cum > red.reductions) first_due
      from red where red.invoiced - red.reductions > 0
    loop
      if r.due_now > 0 then
        perform app.notif_add('supplier_payment_due', p_org, null, r.id::text, case when r.overdue > 0 then 'critical' else 'warning' end,
          case when r.overdue > 0 then 'Payment overdue: ' else 'Payment due soon: ' end || r.name,
          app.fmt_money(r.due_now) || ' due' || case when r.overdue > 0 then ' (' || app.fmt_money(r.overdue) || ' overdue)' else '' end
            || ', earliest due ' || to_char(r.first_due, 'DD Mon YYYY') || '. Balance ' || app.fmt_money(r.balance) || '.',
          '/suppliers/view?id=' || r.id, 'suppliers', r.id,
          jsonb_build_object('firstDue', r.first_due,
            'money', jsonb_build_object('dueNow', r.due_now, 'overdue', r.overdue, 'balance', r.balance)));
      end if;
    end loop;
  end if;

  return app.notif_merge(p_org, null, 'organization', p_now);
end $$;

revoke execute on function app.notifications_scan_shop(uuid, timestamptz), app.notifications_scan_org(uuid, timestamptz),
  app.notif_candidates_reset(),
  app.notif_merge(uuid, uuid, text, timestamptz),
  app.notif_add(text, uuid, uuid, text, text, text, text, text, text, uuid, jsonb, uuid),
  app.notification_setting(uuid, uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Entry points
--    notifications_refresh: called by an enrolled device during sync (device credentials, like sync_pull); scans its
--    shop and its organization at most once a minute each. notifications_scan: service role only (tests, or a
--    scheduled job inside the database if one is added later; still no outside service).
-- ---------------------------------------------------------------------------
create function public.notifications_refresh(p_device uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype; v_shop int := 0; v_org int := 0; v_now timestamptz := now(); v_ran boolean := false;
begin
  v_dev := app.auth_device(p_device, p_secret);
  if v_dev.status <> 'active' then return jsonb_build_object('scanned', false, 'reason', v_dev.status); end if;
  if not exists (select 1 from app.notification_scans where organization_id = v_dev.organization_id
                 and shop_id = v_dev.shop_id and last_at > v_now - interval '1 minute') then
    insert into app.notification_scans values (v_dev.organization_id, v_dev.shop_id, v_now)
      on conflict (organization_id, shop_id) do update set last_at = excluded.last_at;
    v_shop := app.notifications_scan_shop(v_dev.shop_id, v_now); v_ran := true;
  end if;
  if not exists (select 1 from app.notification_scans where organization_id = v_dev.organization_id
                 and shop_id is null and last_at > v_now - interval '1 minute') then
    insert into app.notification_scans values (v_dev.organization_id, null, v_now)
      on conflict (organization_id, shop_id) do update set last_at = excluded.last_at;
    v_org := app.notifications_scan_org(v_dev.organization_id, v_now); v_ran := true;
  end if;
  return jsonb_build_object('scanned', v_ran, 'changed', v_shop + v_org);
end $$;
revoke execute on function public.notifications_refresh(uuid, text) from public, anon;
grant execute on function public.notifications_refresh(uuid, text) to authenticated;

create function public.notifications_scan(p_shop uuid, p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (select organization_id from public.shops where id = p_shop); a int; b int;
begin
  a := app.notifications_scan_shop(p_shop, p_now);
  b := app.notifications_scan_org(v_org, p_now);
  return jsonb_build_object('shop', a, 'organization', b);
end $$;
revoke execute on function public.notifications_scan(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.notifications_scan(uuid, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- 7. Operations (through apply_operation, so they work offline and replay safely)
--    notification.mark { notificationId, episode, read?, dismissed? }   the actor's own state only
--    notification.settings_set { kind, scope?: 'shop'|'organization', enabled, threshold? }
-- ---------------------------------------------------------------------------
create function app.op_notification_mark(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_actor uuid := (p_ctx->>'actor')::uuid;
        v_id uuid := app.req_uuid(v_p, 'notificationId'); v_ep int; n public.notifications%rowtype; v_sid uuid; v_cost boolean := false;
begin
  if not (v_p ? 'read' or v_p ? 'dismissed') then perform app.fail('rejected:invalid_payload', 'Nothing to change'); end if;
  begin v_ep := (v_p->>'episode')::int; exception when others then v_ep := null; end;
  if v_ep is null or v_ep < 1 then perform app.fail('rejected:invalid_payload', 'Invalid episode'); end if;
  select * into n from public.notifications where id = v_id and organization_id = v_org;
  if not found then
    select * into n from public.cost_notifications where id = v_id and organization_id = v_org;
    v_cost := found;
  end if;
  if n.id is null then perform app.fail('rejected:invalid_reference', 'Notification not found'); end if;
  if n.recipient_user_id is distinct from v_actor and not app.user_has_perm(v_actor, v_org, n.shop_id, n.audience) then
    perform app.fail('rejected:permission_denied', 'This notification is not for you');
  end if;
  insert into public.notification_states as x (organization_id, shop_id, notification_id, user_id, read_episode,
                                               dismissed_episode, op_id, updated_at)
  values (v_org, n.shop_id, n.id, v_actor,
          case when (v_p->>'read')::boolean or (v_p->>'dismissed')::boolean then v_ep else 0 end,
          case when (v_p->>'dismissed')::boolean then v_ep else 0 end, (p_ctx->>'opId')::uuid, now())
  on conflict (notification_id, user_id) do update set
    read_episode = case when v_p ? 'read' then case when (v_p->>'read')::boolean then greatest(x.read_episode, v_ep) else 0 end
                        when (v_p->>'dismissed')::boolean then greatest(x.read_episode, v_ep) else x.read_episode end,
    dismissed_episode = case when v_p ? 'dismissed' then case when (v_p->>'dismissed')::boolean then greatest(x.dismissed_episode, v_ep) else 0 end
                             else x.dismissed_episode end,
    op_id = excluded.op_id, updated_at = now()
  returning id into v_sid;
  perform app.log_change(v_org, n.shop_id, 'notification_states', v_sid);
  return jsonb_build_object('stateId', v_sid);
end $$;

create function app.op_notification_settings_set(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_actor uuid := (p_ctx->>'actor')::uuid; k app.notification_kinds%rowtype; v_target uuid; v_th int; v_id uuid;
begin
  select * into k from app.notification_kinds where kind = v_p->>'kind';
  if not found then perform app.fail('rejected:invalid_payload', 'Unknown notification kind'); end if;
  if coalesce(v_p->>'scope', k.scope) <> k.scope then perform app.fail('rejected:invalid_payload', 'Wrong scope for this kind'); end if;
  if jsonb_typeof(v_p->'enabled') is distinct from 'boolean' then perform app.fail('rejected:invalid_payload', 'enabled is required'); end if;
  if v_p ? 'threshold' and jsonb_typeof(v_p->'threshold') <> 'null' then
    if k.threshold_unit is null then perform app.fail('rejected:invalid_payload', 'This kind has no threshold'); end if;
    begin v_th := (v_p->>'threshold')::int; exception when others then v_th := null; end;
    if v_th is null or v_th < 0 or v_th > 3650 or (v_p->>'threshold')::numeric <> v_th then
      perform app.fail('rejected:invalid_payload', 'Threshold must be a whole number from 0 to 3650'); end if;
  end if;
  if k.scope = 'shop' then
    v_target := v_shop;
    if not app.user_has_perm(v_actor, v_org, v_shop, 'shop.manage') then
      perform app.fail('rejected:permission_denied', 'Changing notification settings needs Shop management'); end if;
  else
    v_target := null;    -- organization settings: a role that covers every shop
    if not exists (select 1 from public.user_roles ur
                   join public.memberships m on m.organization_id = ur.organization_id and m.user_id = ur.user_id and m.status = 'active'
                   join public.role_permissions rp on rp.role_id = ur.role_id
                   where ur.user_id = v_actor and ur.organization_id = v_org and ur.shop_id is null and rp.permission_code = 'shop.manage') then
      perform app.fail('rejected:permission_denied', 'Business-wide notification settings need Shop management for every shop'); end if;
  end if;
  insert into public.notification_settings as x (organization_id, shop_id, kind, enabled, threshold, updated_at)
  values (v_org, v_target, k.kind, (v_p->>'enabled')::boolean, v_th, now())
  on conflict (organization_id, shop_id, kind) do update set enabled = excluded.enabled,
    threshold = case when v_p ? 'threshold' then excluded.threshold else x.threshold end,
    version = x.version + 1, updated_at = now()
  returning id into v_id;
  perform app.log_change(v_org, v_target, 'notification_settings', v_id);
  return jsonb_build_object('settingId', v_id);
end $$;
revoke execute on function app.op_notification_mark(jsonb), app.op_notification_settings_set(jsonb) from public, anon, authenticated;

insert into app.op_types (type, perm, is_stock, is_cost, is_sale) values
  ('notification.mark', null, false, false, false),
  ('notification.settings_set', null, false, false, false);
