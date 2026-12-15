-- Scheduled notification scan inside the database (D59): pg_cron, part of Postgres in Supabase, no outside service.
--
-- 1. Every scan (device sync, service role, scheduler) goes through app.notif_scan_locked: a transaction-level advisory
--    lock per organization (its shop and organization scans alike) serialises concurrent scans of the same scope, so
--    the second one finds nothing to change. The rows were already protected by their unique key; the lock also keeps
--    one change log entry per change. The scan itself is the one from migration 20 (one exception: daily summaries
--    catch up missed days, below).
-- 2. app.notifications_scheduled() (a procedure) scans every scope not scanned for 10 minutes, committing after each, so
--    locks are short and a failure in one shop is recorded and skipped. Each run is logged in app.notification_scan_runs.
--    A missed or failed run loses nothing: state kinds are recomputed from the records each time, damage/write-off
--    events look back 7 days, daily summaries catch up 7 days.
-- 3. pg_cron runs it every 15 minutes (job "notifications-scan"). public.notification_schedule_status / _enable /
--    _disable (service role) monitor and repair the job.

-- ---------------------------------------------------------------------------
-- Scan: daily summaries catch up (rest unchanged from migration 20)
-- ---------------------------------------------------------------------------
create or replace function app.notifications_scan_shop(p_shop uuid, p_now timestamptz) returns int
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

  -- Daily summaries for the owner (events, one per business day). Missed days are caught up, up to 7 days back, so a
  -- scheduler or device that was off does not lose them; a summary in that window is corrected if late offline work for
  -- its day arrives (same row, never a second one).
  if (app.notification_setting(v_org, p_shop, 'daily_summary')).enabled then
    declare d date; v_bills int; v_sales numeric; v_credit numeric; v_ret numeric; v_exp numeric; v_paid numeric;
    begin
      for d in select g::date from generate_series(greatest(v_today - 7, app.business_date(v_shop.created_at)), v_today - 1, interval '1 day') g loop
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
      end loop;
    end;
  end if;

  return app.notif_merge(v_org, p_shop, 'shop', p_now);
end $$;

-- ---------------------------------------------------------------------------
-- The one locked entry point. Records the scan time for throttling and monitoring.
-- ---------------------------------------------------------------------------
create function app.notif_scan_locked(p_org uuid, p_shop uuid, p_now timestamptz) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  -- one lock per organization for its shop and organization scans (re-entrant within a transaction). A lock per shop and
  -- another per organization deadlocked when a refresh (shop, then organization) met a run going the other way.
  perform pg_advisory_xact_lock(hashtextextended('notifications:' || p_org, 0));
  if p_shop is null then n := app.notifications_scan_org(p_org, p_now);
  else n := app.notifications_scan_shop(p_shop, p_now); end if;
  insert into app.notification_scans (organization_id, shop_id, last_at) values (p_org, p_shop, clock_timestamp())
    on conflict (organization_id, shop_id) do update set last_at = excluded.last_at;
  return n;
end $$;
revoke execute on function app.notif_scan_locked(uuid, uuid, timestamptz) from public, anon, authenticated;

-- device sync: same throttle as before (once a minute per scope), now through the lock
create or replace function public.notifications_refresh(p_device uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype; v_shop int := 0; v_org int := 0; v_now timestamptz := now(); v_ran boolean := false;
begin
  v_dev := app.auth_device(p_device, p_secret);
  if v_dev.status <> 'active' then return jsonb_build_object('scanned', false, 'reason', v_dev.status); end if;
  if not exists (select 1 from app.notification_scans where organization_id = v_dev.organization_id
                 and shop_id = v_dev.shop_id and last_at > v_now - interval '1 minute') then
    v_shop := app.notif_scan_locked(v_dev.organization_id, v_dev.shop_id, v_now); v_ran := true;
  end if;
  if not exists (select 1 from app.notification_scans where organization_id = v_dev.organization_id
                 and shop_id is null and last_at > v_now - interval '1 minute') then
    v_org := app.notif_scan_locked(v_dev.organization_id, null, v_now); v_ran := true;
  end if;
  return jsonb_build_object('scanned', v_ran, 'changed', v_shop + v_org);
end $$;

create or replace function public.notifications_scan(p_shop uuid, p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := (select organization_id from public.shops where id = p_shop); a int; b int;
begin
  a := app.notif_scan_locked(v_org, p_shop, p_now);
  b := app.notif_scan_locked(v_org, null, p_now);
  return jsonb_build_object('shop', a, 'organization', b);
end $$;

-- ---------------------------------------------------------------------------
-- Scheduled runs
-- ---------------------------------------------------------------------------
create table app.notification_scan_runs (
  id bigint generated always as identity primary key,
  mode text not null check (mode in ('cron','manual')),
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,                         -- null: the run stopped part-way (its committed scopes are kept)
  due int not null default 0,
  scanned int not null default 0,
  failed int not null default 0,
  changed int not null default 0,
  errors jsonb not null default '[]'::jsonb        -- first 50: organization, shop, message
);

-- scopes due: active shops (and their organizations) not scanned within p_min_age, least recently scanned first, at most
-- p_limit per run (work per run stays bounded; with more scopes than that they are covered in rotation)
create function app.notification_due_scopes(p_now timestamptz, p_min_age interval, p_limit int default null, p_orgs uuid[] default null)
returns table (organization_id uuid, shop_id uuid)
language sql stable security definer set search_path = '' as $$
  select d.organization_id, d.shop_id from (
  select s.organization_id, s.id shop_id from public.shops s
  where s.archived_at is null and (p_orgs is null or s.organization_id = any (p_orgs)) and not exists (select 1 from app.notification_scans x where x.organization_id = s.organization_id
    and x.shop_id = s.id and x.last_at > p_now - p_min_age)
  union all
  select o.id, null::uuid from public.organizations o
  where (p_orgs is null or o.id = any (p_orgs))
    and exists (select 1 from public.shops s where s.organization_id = o.id and s.archived_at is null)
    and not exists (select 1 from app.notification_scans x where x.organization_id = o.id and x.shop_id is null
      and x.last_at > p_now - p_min_age)) d
  left join app.notification_scans x on x.organization_id = d.organization_id and x.shop_id is not distinct from d.shop_id
  order by x.last_at nulls first, d.organization_id, d.shop_id nulls first
  limit p_limit;
$$;

-- the chosen scopes in organization order: a run that holds several organization locks takes them in one fixed order
create function app.notification_due_scopes_ordered(p_now timestamptz, p_min_age interval, p_limit int default null, p_orgs uuid[] default null)
returns table (organization_id uuid, shop_id uuid)
language sql stable security definer set search_path = '' as $$
  select * from app.notification_due_scopes(p_now, p_min_age, p_limit, p_orgs) d order by d.organization_id, d.shop_id nulls first;
$$;

-- one scope; a failure is caught (its changes roll back to the savepoint) and reported, never raised
create function app.notification_scheduled_step(p_org uuid, p_shop uuid, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  n := app.notif_scan_locked(p_org, p_shop, p_now);
  return jsonb_build_object('ok', true, 'changed', n);
exception when others then
  return jsonb_build_object('ok', false, 'organization', p_org, 'shop', p_shop, 'message', left(sqlerrm, 300));
end $$;

create function app.notification_run_finish(p_run bigint, p_due int, p_results jsonb) returns void
language sql security definer set search_path = '' as $$
  update app.notification_scan_runs set finished_at = clock_timestamp(), due = p_due,
    scanned = (select count(*) from jsonb_array_elements(p_results) r where (r->>'ok')::boolean),
    failed = (select count(*) from jsonb_array_elements(p_results) r where not (r->>'ok')::boolean),
    changed = (select coalesce(sum((r->>'changed')::int), 0) from jsonb_array_elements(p_results) r where (r->>'ok')::boolean),
    errors = coalesce((select jsonb_agg(r) from (select r from jsonb_array_elements(p_results) r where not (r->>'ok')::boolean limit 50) e), '[]'::jsonb)
  where id = p_run;
$$;

-- pg_cron calls this procedure: one transaction per scope, so locks are held briefly and finished scopes are kept
-- Not security definer and no SET clause: Postgres allows COMMIT only then. It runs as the job owner (postgres) and
-- every name is schema-qualified.
create procedure app.notifications_scheduled(p_min_age interval default interval '10 minutes', p_max_scopes int default 500)
language plpgsql as $$
declare v_run bigint; r record; v_res jsonb; v_all jsonb := '[]'::jsonb; v_due int := 0;
begin
  insert into app.notification_scan_runs (mode) values ('cron') returning id into v_run;
  commit;
  for r in select * from app.notification_due_scopes_ordered(now(), p_min_age, p_max_scopes) loop
    v_res := app.notification_scheduled_step(r.organization_id, r.shop_id, now());
    v_all := v_all || jsonb_build_array(v_res);
    v_due := v_due + 1;
    commit;
  end loop;
  perform app.notification_run_finish(v_run, v_due, v_all);
  commit;
end $$;

-- The same run in one call, for tests and manual catch-up (service role). Same steps, same throttle, one transaction.
-- p_orgs: only these organizations (repair: "rescan this business now"; tests)
create function public.notifications_run_scheduled(p_now timestamptz default now(), p_min_age interval default interval '10 minutes',
  p_max_scopes int default 500, p_orgs uuid[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_run bigint; r record; v_res jsonb; v_all jsonb := '[]'::jsonb; v_due int := 0;
begin
  insert into app.notification_scan_runs (mode) values ('manual') returning id into v_run;
  for r in select * from app.notification_due_scopes_ordered(p_now, p_min_age, p_max_scopes, p_orgs) loop
    v_res := app.notification_scheduled_step(r.organization_id, r.shop_id, p_now);
    v_all := v_all || jsonb_build_array(v_res);
    v_due := v_due + 1;
  end loop;
  perform app.notification_run_finish(v_run, v_due, v_all);
  return (select jsonb_build_object('run', id, 'due', due, 'scanned', scanned, 'failed', failed, 'changed', changed, 'errors', errors)
          from app.notification_scan_runs where id = v_run);
end $$;

-- ---------------------------------------------------------------------------
-- Monitoring and repair (service role)
-- ---------------------------------------------------------------------------
create function public.notification_schedule_status() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_job jsonb; v_cron jsonb;
begin
  if to_regclass('cron.job') is not null then
    execute $q$select to_jsonb(j) from (select jobid, jobname, schedule, command, active from cron.job where jobname = 'notifications-scan') j$q$ into v_job;
    execute $q$select coalesce(jsonb_agg(d), '[]'::jsonb) from (select d.status, d.start_time, d.end_time, left(d.return_message, 200) message
      from cron.job_run_details d where d.command = 'call app.notifications_scheduled()'   -- survives a disable/enable (new job id)
      order by d.start_time desc limit 5) d$q$ into v_cron;
  end if;
  return jsonb_build_object(
    'cronInstalled', to_regclass('cron.job') is not null,
    'job', v_job,
    'cronRuns', coalesce(v_cron, '[]'::jsonb),
    'runs', coalesce((select jsonb_agg(x) from (select id, mode, started_at, finished_at, due, scanned, failed, changed, errors
      from app.notification_scan_runs order by id desc limit 5) x), '[]'::jsonb),
    'unfinishedRuns', (select count(*) from app.notification_scan_runs where finished_at is null and started_at < now() - interval '1 hour'),
    'staleScopes', (select count(*) from app.notification_due_scopes(now(), interval '1 hour')),
    'oldestScanAt', (select min(x.last_at) from app.notification_scans x));
end $$;

create function public.notification_schedule_enable(p_schedule text default '*/15 * * * *') returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if to_regclass('cron.job') is null then raise exception 'pg_cron is not installed in this database'; end if;
  -- cron.schedule with an existing name replaces that job: safe to repeat
  execute 'select cron.schedule($1, $2, $3)' using 'notifications-scan', p_schedule, 'call app.notifications_scheduled()';
  return public.notification_schedule_status();
end $$;

create function public.notification_schedule_disable() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if to_regclass('cron.job') is not null and exists (select 1 from cron.job where jobname = 'notifications-scan') then
    execute 'select cron.unschedule($1)' using 'notifications-scan';
  end if;
  return public.notification_schedule_status();
end $$;

revoke execute on function app.notification_due_scopes(timestamptz, interval, int, uuid[]),
  app.notification_due_scopes_ordered(timestamptz, interval, int, uuid[]), app.notification_scheduled_step(uuid, uuid, timestamptz),
  app.notification_run_finish(bigint, int, jsonb) from public, anon, authenticated;
revoke execute on procedure app.notifications_scheduled(interval, int) from public, anon, authenticated;
revoke execute on function public.notifications_run_scheduled(timestamptz, interval, int, uuid[]), public.notification_schedule_status(),
  public.notification_schedule_enable(text), public.notification_schedule_disable() from public, anon, authenticated;
grant execute on function public.notifications_run_scheduled(timestamptz, interval, int, uuid[]), public.notification_schedule_status(),
  public.notification_schedule_enable(text), public.notification_schedule_disable() to service_role;

-- ---------------------------------------------------------------------------
-- Install pg_cron where the database offers it, and schedule the job (every 15 minutes)
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform public.notification_schedule_enable('*/15 * * * *');
  else
    raise notice 'pg_cron is not available: notifications are refreshed during device syncs only (see DEV_SETUP)';
  end if;
end $$;
