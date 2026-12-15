-- D61: browser errors from shop devices are kept in the database (no outside error service).
--
-- A device catches uncaught errors and unhandled promise rejections, keeps up to 50 distinct ones in its own storage
-- (merged by fingerprint, with a count), and sends them with its sync, authenticated by the device secret like
-- notifications_refresh. Visible to people with device.manage in that shop (Owner, Admin) under the same once-per-query
-- permission sets as D54. Nothing here touches business data.
--
-- Limits, so a broken device cannot flood the table: at most 50 entries per call; texts are cut (message 500, stack
-- 4,000, path 200, build 64, user agent 300); one row per device, fingerprint and India business day (repeats add to
-- count); at most 200 rows per device per day (more are counted as dropped in the reply); rows older than 90 days are
-- removed for that device on each report.

create table public.client_errors (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  shop_id uuid not null,
  device_id uuid not null references public.devices(id),
  user_id uuid,
  kind text not null check (kind in ('error', 'unhandledrejection', 'render')),
  fingerprint text not null check (length(fingerprint) between 1 and 64),
  message text not null,
  stack text,
  path text,
  build text,
  user_agent text,
  day date not null,
  first_at timestamptz not null,
  last_at timestamptz not null,
  count int not null default 1 check (count > 0),
  received_at timestamptz not null default now(),
  unique (device_id, fingerprint, day),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);
create index on public.client_errors (organization_id, shop_id, last_at desc);

alter table public.client_errors enable row level security;
create policy client_errors_read on public.client_errors for select to authenticated using (
  ((organization_id, 'device.manage') in (select p.organization_id, p.permission_code from app.perm_scopes() p where p.shop_id is null))
  or ((organization_id, shop_id, 'device.manage') in (select p.organization_id, p.shop_id, p.permission_code from app.perm_scopes() p where p.shop_id is not null)));
revoke all on public.client_errors from anon;
grant select on public.client_errors to authenticated;

create function public.report_client_errors(p_device uuid, p_secret text, p_errors jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_dev public.devices%rowtype; e jsonb; v_user uuid; v_at timestamptz; v_last timestamptz; v_day date; v_kind text;
  v_count int; v_today int; v_accepted int := 0; v_dropped int := 0;
begin
  v_dev := app.auth_device(p_device, p_secret);
  if jsonb_typeof(p_errors) is distinct from 'array' then perform app.deny('malformed_payload'); end if;
  delete from public.client_errors where device_id = v_dev.id and last_at < now() - interval '90 days';
  for e in select value from jsonb_array_elements(p_errors) with ordinality as t(value, n) where n <= 50 loop
    v_kind := e->>'kind';
    if v_kind not in ('error', 'unhandledrejection', 'render') or coalesce(e->>'fingerprint', '') = '' or coalesce(e->>'message', '') = '' then
      v_dropped := v_dropped + 1; continue;
    end if;
    begin
      v_at := least(coalesce((e->>'firstAt')::timestamptz, now()), now());
      v_last := least(greatest(coalesce((e->>'lastAt')::timestamptz, v_at), v_at), now());
      v_count := greatest(least(coalesce((e->>'count')::int, 1), 1000000), 1);
      v_user := nullif(e->>'userId', '')::uuid;
    exception when others then
      v_dropped := v_dropped + 1; continue;
    end;
    -- the person is recorded only if they are an active member of this organization
    if v_user is not null and not exists (select 1 from public.memberships m where m.organization_id = v_dev.organization_id
                                           and m.user_id = v_user and m.status = 'active') then
      v_user := null;
    end if;
    v_day := (v_last at time zone 'Asia/Kolkata')::date;
    if not exists (select 1 from public.client_errors where device_id = v_dev.id and fingerprint = left(e->>'fingerprint', 64) and day = v_day) then
      select count(*) into v_today from public.client_errors where device_id = v_dev.id and day = v_day;
      if v_today >= 200 then v_dropped := v_dropped + 1; continue; end if;
    end if;
    insert into public.client_errors (organization_id, shop_id, device_id, user_id, kind, fingerprint, message, stack, path, build,
                                      user_agent, day, first_at, last_at, count)
    values (v_dev.organization_id, v_dev.shop_id, v_dev.id, v_user, v_kind, left(e->>'fingerprint', 64), left(e->>'message', 500),
            left(e->>'stack', 4000), left(e->>'path', 200), left(e->>'build', 64), left(e->>'userAgent', 300), v_day, v_at, v_last, v_count)
    on conflict (device_id, fingerprint, day) do update
      set count = public.client_errors.count + excluded.count,
          first_at = least(public.client_errors.first_at, excluded.first_at),
          last_at = greatest(public.client_errors.last_at, excluded.last_at),
          user_id = coalesce(excluded.user_id, public.client_errors.user_id),
          received_at = now();
    v_accepted := v_accepted + 1;
  end loop;
  v_dropped := v_dropped + greatest(jsonb_array_length(p_errors) - 50, 0);
  return jsonb_build_object('accepted', v_accepted, 'dropped', v_dropped);
end $$;
revoke all on function public.report_client_errors(uuid, text, jsonb) from public, anon;
grant execute on function public.report_client_errors(uuid, text, jsonb) to authenticated;
