-- Smart Shop OS: devices, sync operations, change log, apply_operation and sync_pull.

alter table public.memberships add column id uuid not null default gen_random_uuid() unique;
alter table public.role_permissions add column id uuid not null default gen_random_uuid() unique;

create table public.org_sync_state (
  organization_id uuid primary key references public.organizations(id),
  change_seq bigint not null default 0,
  epoch uuid not null default gen_random_uuid()
);

create table public.devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  shop_id uuid not null,
  name text not null check (length(trim(name)) between 1 and 80),
  series_code text not null check (series_code ~ '^[A-Z]{1,3}$'),
  auth_user_id uuid unique references auth.users(id),
  secret_hash text not null,
  status text not null default 'active' check (status in ('active','retired','lost')),
  last_seen_at timestamptz,
  last_cursor bigint,
  last_cost_cursor bigint,
  clock_skew_ms bigint,
  app_version text,
  schema_version int,
  pending_count int,
  resync_required boolean not null default false,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id),
  revoke_reason text,
  unique (organization_id, id),
  unique (shop_id, series_code),
  foreign key (organization_id, shop_id) references public.shops(organization_id, id)
);
alter table public.shops add constraint shops_primary_device_fk
  foreign key (primary_device_id) references public.devices(id);

create table public.device_users (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  device_id uuid not null,
  user_id uuid not null references auth.users(id),
  enrolled_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (device_id, user_id),
  foreign key (organization_id, device_id) references public.devices(organization_id, id)
);

create table public.sync_operations (
  op_id uuid primary key,
  organization_id uuid not null references public.organizations(id),
  shop_id uuid not null,
  device_id uuid not null,
  device_seq bigint not null,
  type text not null,
  type_version int not null,
  actor_user_id uuid not null,
  approver_user_id uuid,
  submitted_by uuid not null,
  payload jsonb not null,
  payload_hash text,
  depends_on uuid[] not null default '{}',
  status text not null check (status in ('applied','applied_with_issue','conflict','rejected','quarantined',
                                         'superseded','discarded','approved')),
  result jsonb,
  server_seq bigint,
  supersedes uuid,
  is_cost boolean not null default false,
  occurred_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, device_id) references public.devices(organization_id, id)
);
create index on public.sync_operations (organization_id, recorded_at desc);
create index on public.sync_operations (device_id, device_seq);

create table public.sync_conflicts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  shop_id uuid not null,
  device_id uuid not null,
  op_id uuid not null references public.sync_operations(op_id),
  op_type text not null,
  actor_user_id uuid,
  reason_code text not null,
  message text not null,
  device_view jsonb,
  server_view jsonb,
  status text not null default 'open' check (status in ('open','resolved')),
  resolution text check (resolution in ('retried','superseded','discarded','approved','rejected')),
  resolved_by uuid,
  resolved_at timestamptz,
  note text,
  restricted boolean not null default false,
  created_at timestamptz not null default now()
);
create index on public.sync_conflicts (organization_id, status);
create index on public.sync_conflicts (op_id);

create table public.change_log (
  organization_id uuid not null references public.organizations(id),
  change_seq bigint not null,
  shop_id uuid,
  entity text not null,
  entity_id uuid not null,
  action text not null check (action in ('upsert','delete')),
  restricted boolean not null default false,
  primary key (organization_id, change_seq, entity, entity_id)
);

-- ---------------------------------------------------------------------------
-- Operation registry: which handler, which permission, stock or cost operation
-- ---------------------------------------------------------------------------
create table app.op_types (
  type text primary key,
  perm text,                       -- permission required of the actor (null = checked in handler)
  is_stock boolean not null default false,
  is_cost boolean not null default false,
  is_sale boolean not null default false
);

-- entities a device may pull, and whether they are cost-restricted
create table app.pull_entities (
  entity text primary key,          -- = table name in public
  shop_scoped boolean not null,
  restricted boolean not null default false
);

-- ---------------------------------------------------------------------------
-- Sequencing and change log
-- ---------------------------------------------------------------------------
create function app.hash_secret(p text) returns text language sql immutable set search_path = '' as $$
  select encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex');
$$;

-- Locks the organization's counter (serializes writes) and allocates ONE change number for the
-- current operation; every row touched by the operation is logged under that number.
create function app.next_seq(p_org uuid) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v bigint;
begin
  update public.org_sync_state set change_seq = change_seq + 1 where organization_id = p_org
  returning change_seq into v;
  if v is null then raise exception 'org_sync_state missing for %', p_org; end if;
  perform set_config('app.cur_seq', v::text, true);
  perform set_config('app.cur_org', p_org::text, true);
  return v;
end $$;

create function app.cur_seq() returns bigint language sql stable as $$
  select nullif(current_setting('app.cur_seq', true), '')::bigint;
$$;

create function app.log_change(p_org uuid, p_shop uuid, p_entity text, p_id uuid, p_action text default 'upsert')
returns void language plpgsql security definer set search_path = '' as $$
declare v_seq bigint := app.cur_seq(); v_restricted boolean;
begin
  if v_seq is null or current_setting('app.cur_org', true) <> p_org::text then
    v_seq := app.next_seq(p_org);
  end if;
  select pe.restricted into v_restricted from app.pull_entities pe where pe.entity = p_entity;
  insert into public.change_log (organization_id, change_seq, shop_id, entity, entity_id, action, restricted)
  values (p_org, v_seq, p_shop, p_entity, p_id, p_action, coalesce(v_restricted, false))
  on conflict do nothing;
end $$;

-- ---------------------------------------------------------------------------
-- Validation helpers used by operation handlers
-- ---------------------------------------------------------------------------
create function app.req_uuid(p jsonb, k text) returns uuid language plpgsql immutable as $$
begin
  if p->>k is null then perform app.fail('rejected:invalid_payload', 'Missing ' || k); end if;
  return (p->>k)::uuid;
exception when invalid_text_representation then
  perform app.fail('rejected:invalid_payload', 'Invalid id in ' || k); return null;
end $$;

create function app.opt_uuid(p jsonb, k text) returns uuid language plpgsql immutable as $$
begin
  return nullif(p->>k, '')::uuid;
exception when invalid_text_representation then
  perform app.fail('rejected:invalid_payload', 'Invalid id in ' || k); return null;
end $$;

-- positive quantity, at most 3 decimals
create function app.req_qty(p jsonb, k text) returns numeric language plpgsql immutable as $$
declare v numeric;
begin
  v := (p->>k)::numeric;
  if v is null or v <= 0 or v <> round(v, 3) or v > 99999999999 then
    perform app.fail('rejected:invalid_quantity', 'Quantity must be positive with at most 3 decimals');
  end if;
  return v;
exception when invalid_text_representation then
  perform app.fail('rejected:invalid_quantity', 'Quantity is not a number'); return null;
end $$;

create function app.req_money(p jsonb, k text, p_allow_zero boolean default true) returns numeric
language plpgsql immutable as $$
declare v numeric;
begin
  v := (p->>k)::numeric;
  if v is null or v < 0 or (not p_allow_zero and v = 0) or v <> round(v, 2) or v > 999999999999 then
    perform app.fail('rejected:invalid_amount', 'Invalid amount in ' || k);
  end if;
  return v;
exception when invalid_text_representation then
  perform app.fail('rejected:invalid_amount', 'Amount is not a number'); return null;
end $$;

create function app.req_text(p jsonb, k text, p_max int default 200) returns text language plpgsql immutable as $$
declare v text := nullif(trim(p->>k), '');
begin
  if v is null then perform app.fail('rejected:invalid_payload', k || ' is required'); end if;
  if length(v) > p_max then perform app.fail('rejected:invalid_payload', k || ' is too long'); end if;
  return v;
end $$;

-- ---------------------------------------------------------------------------
-- apply_operation: the single business write path
-- ---------------------------------------------------------------------------
create function public.apply_operation(p_op jsonb, p_device_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_op_id uuid; v_type text; v_org uuid; v_shop uuid; v_actor uuid; v_approver uuid; v_supersedes uuid;
  v_dev public.devices%rowtype;
  v_def app.op_types%rowtype;
  v_existing public.sync_operations%rowtype;
  v_shop_row public.shops%rowtype;
  v_retry boolean := coalesce((p_op->>'retry')::boolean, false);
  v_is_retry boolean := false;
  v_seq bigint; v_result jsonb; v_status text; v_reason text; v_message text; v_server_view jsonb;
  v_detail text; v_dep uuid; v_ctx jsonb; v_conflict_id uuid;
begin
  if v_uid is null then perform app.deny('not_authenticated'); end if;
  begin
    v_op_id := (p_op->>'opId')::uuid; v_org := (p_op->>'organizationId')::uuid;
    v_shop := (p_op->>'shopId')::uuid; v_actor := (p_op->>'actorUserId')::uuid;
    v_approver := nullif(p_op->>'approverUserId', '')::uuid; v_supersedes := nullif(p_op->>'supersedes', '')::uuid;
    v_dev.id := (p_op->>'deviceId')::uuid;
  exception when invalid_text_representation then
    perform app.deny('malformed_envelope');
  end;
  v_type := p_op->>'type';
  if v_op_id is null or v_org is null or v_shop is null or v_actor is null or v_type is null
     or jsonb_typeof(p_op->'payload') is distinct from 'object' or (p_op->>'deviceSeq') is null
     or (p_op->>'occurredAt') is null then
    perform app.deny('malformed_envelope');
  end if;
  if coalesce((p_op->>'protocol')::int, 0) <> 1 then perform app.deny('unsupported_protocol'); end if;

  -- 1. device and caller
  select * into v_dev from public.devices where id = (p_op->>'deviceId')::uuid;
  if not found or v_dev.secret_hash <> app.hash_secret(p_device_secret) then perform app.deny('device_auth_failed'); end if;
  if v_dev.organization_id <> v_org or v_dev.shop_id <> v_shop then perform app.deny('device_scope_mismatch'); end if;
  if v_dev.status = 'lost' then perform app.deny('device_revoked'); end if;
  if v_uid is distinct from v_dev.auth_user_id then
    if v_uid <> v_actor or not exists (select 1 from public.device_users du
        where du.device_id = v_dev.id and du.user_id = v_uid and du.revoked_at is null) then
      perform app.deny('caller_not_enrolled');
    end if;
  end if;

  select * into v_def from app.op_types where type = v_type;
  if v_def.is_cost and v_uid = v_dev.auth_user_id then perform app.deny('cost_requires_user_session'); end if;

  -- 2. serialize the organization
  perform 1 from public.org_sync_state where organization_id = v_org for update;

  -- 3. idempotency
  select * into v_existing from public.sync_operations where op_id = v_op_id;
  if found then
    if v_existing.organization_id <> v_org or v_existing.type <> v_type or v_existing.payload <> (p_op->'payload')
       or v_existing.device_id <> v_dev.id then
      perform app.audit(v_org, v_shop, v_uid, v_dev.id, v_op_id, 'security.op_id_reuse', 'sync_operations',
                        v_op_id::text, null, jsonb_build_object('type', v_type), true);
      return jsonb_build_object('status', 'rejected', 'reason', 'op_id_reused',
                                'message', 'This operation id was already used with different content.');
    end if;
    if v_retry and v_existing.status in ('conflict','rejected') then
      v_is_retry := true;
    else
      return coalesce(v_existing.result, '{}'::jsonb) || jsonb_build_object(
        'status', 'duplicate', 'originalStatus', v_existing.status, 'serverSeq', v_existing.server_seq);
    end if;
  end if;

  update public.devices set last_seen_at = now() where id = v_dev.id;

  -- 4. dependencies: wait until they are applied
  if jsonb_typeof(p_op->'dependsOn') = 'array' then
    for v_dep in select (jsonb_array_elements_text(p_op->'dependsOn'))::uuid loop
      if not exists (select 1 from public.sync_operations so where so.op_id = v_dep
                     and so.organization_id = v_org and so.status in ('applied','applied_with_issue','approved')) then
        return jsonb_build_object('status', 'missing_dependency', 'dependency', v_dep);
      end if;
    end loop;
  end if;

  select * into v_shop_row from public.shops where id = v_shop and organization_id = v_org;
  v_seq := app.next_seq(v_org);

  -- 5. checks that hold the operation instead of applying it
  if v_def.type is null then
    v_status := 'rejected'; v_reason := 'unknown_operation_type';
    v_message := 'This app version sent an operation the server does not know: ' || v_type;
  elsif coalesce((p_op->>'typeVersion')::int, 0) <> 1 then
    v_status := 'rejected'; v_reason := 'unsupported_type_version'; v_message := 'Unsupported operation version.';
  elsif v_dev.status = 'retired' then
    v_status := 'quarantined'; v_reason := 'device_retired';
    v_message := 'This device was retired. The operation is held for Owner review.';
  elsif not exists (select 1 from public.device_users du join public.memberships m
                      on m.organization_id = du.organization_id and m.user_id = du.user_id and m.status = 'active'
                    where du.device_id = v_dev.id and du.user_id = v_actor and du.revoked_at is null) then
    v_status := 'quarantined'; v_reason := 'actor_not_enrolled';
    v_message := 'The user who recorded this is no longer active on this device. Held for Owner review.';
  elsif v_def.perm is not null and not app.user_has_perm(v_actor, v_org, v_shop, v_def.perm) then
    v_status := 'quarantined'; v_reason := 'permission_denied';
    v_message := 'The user who recorded this no longer has permission (' || v_def.perm || '). Held for review.';
  elsif v_approver is not null and not exists (select 1 from public.device_users du
          where du.device_id = v_dev.id and du.user_id = v_approver and du.revoked_at is null) then
    v_status := 'quarantined'; v_reason := 'approver_not_enrolled';
    v_message := 'The approver is not enrolled on this device. Held for review.';
  elsif v_def.is_stock and v_shop_row.primary_device_id is distinct from v_dev.id then
    v_status := 'conflict'; v_reason := 'not_primary_device';
    v_message := 'Only the primary device may change stock in this shop. Your entry is saved.';
  end if;

  if v_status is null then
    v_ctx := jsonb_build_object('opId', v_op_id, 'type', v_type, 'orgId', v_org, 'shopId', v_shop,
      'deviceId', v_dev.id, 'seriesCode', v_dev.series_code, 'actor', v_actor, 'approver', v_approver,
      'occurredAt', p_op->>'occurredAt', 'payload', p_op->'payload', 'seq', v_seq,
      'allowShortfall', v_shop_row.allow_stock_shortfall);
    begin
      execute format('select app.%I($1)', 'op_' || replace(v_type, '.', '_')) into v_result using v_ctx;
      v_status := case when jsonb_array_length(coalesce(v_result->'issues', '[]'::jsonb)) > 0
                       then 'applied_with_issue' else 'applied' end;
    exception when sqlstate 'SS001' then
      get stacked diagnostics v_reason = message_text, v_detail = pg_exception_detail;
      v_status := split_part(v_reason, ':', 1);
      if v_status not in ('conflict','rejected') then v_status := 'rejected'; end if;
      v_reason := coalesce(nullif(split_part(v_reason, ':', 2), ''), v_reason);
      v_message := (v_detail::jsonb)->>'message';
      v_server_view := (v_detail::jsonb)->'serverView';
    end;
  end if;

  -- superseding: the replaced operation must have failed
  if v_supersedes is not null and v_status in ('applied','applied_with_issue') then
    update public.sync_operations set status = 'superseded', updated_at = now()
     where op_id = v_supersedes and organization_id = v_org and status in ('conflict','rejected');
    update public.sync_conflicts set status = 'resolved', resolution = 'superseded', resolved_by = v_actor,
           resolved_at = now(), note = 'Replaced by ' || v_op_id
     where op_id = v_supersedes and status = 'open'
     returning id into v_conflict_id;
    if v_conflict_id is not null then perform app.log_change(v_org, v_shop, 'sync_conflicts', v_conflict_id); end if;
  end if;

  if v_status in ('applied','applied_with_issue') then
    v_result := coalesce(v_result, '{}'::jsonb) || jsonb_build_object('status', v_status, 'serverSeq', v_seq);
  else
    v_result := jsonb_build_object('status', v_status, 'reason', v_reason, 'message', v_message,
                                   'serverView', v_server_view, 'serverSeq', v_seq);
  end if;

  if v_is_retry then
    update public.sync_operations set status = v_status, result = v_result, server_seq = v_seq, updated_at = now(),
      submitted_by = v_uid where op_id = v_op_id;
    update public.sync_conflicts set status = 'resolved', resolution = 'retried', resolved_by = v_actor, resolved_at = now()
     where op_id = v_op_id and status = 'open' returning id into v_conflict_id;
    if v_conflict_id is not null then perform app.log_change(v_org, v_shop, 'sync_conflicts', v_conflict_id); end if;
  else
    insert into public.sync_operations (op_id, organization_id, shop_id, device_id, device_seq, type, type_version,
      actor_user_id, approver_user_id, submitted_by, payload, payload_hash, depends_on, status, result, server_seq,
      supersedes, is_cost, occurred_at)
    values (v_op_id, v_org, v_shop, v_dev.id, (p_op->>'deviceSeq')::bigint, v_type, coalesce((p_op->>'typeVersion')::int, 1),
      v_actor, v_approver, v_uid, p_op->'payload', p_op->>'payloadHash',
      coalesce(array(select (jsonb_array_elements_text(coalesce(p_op->'dependsOn', '[]'::jsonb)))::uuid), '{}'),
      v_status, v_result, v_seq, v_supersedes, coalesce(v_def.is_cost, false), (p_op->>'occurredAt')::timestamptz);
  end if;

  if v_status in ('conflict','rejected','quarantined') then
    insert into public.sync_conflicts (organization_id, shop_id, device_id, op_id, op_type, actor_user_id, reason_code,
      message, device_view, server_view, restricted)
    values (v_org, v_shop, v_dev.id, v_op_id, v_type, v_actor, v_reason, coalesce(v_message, v_reason),
      case when coalesce(v_def.is_cost, false) then null else p_op->'payload' end, v_server_view,
      coalesce(v_def.is_cost, false))
    returning id into v_conflict_id;
    perform app.log_change(v_org, v_shop, 'sync_conflicts', v_conflict_id);
    v_result := v_result || jsonb_build_object('conflictId', v_conflict_id);
    update public.sync_operations set result = v_result where op_id = v_op_id;
  end if;

  perform app.audit(v_org, v_shop, v_actor, v_dev.id, v_op_id, 'op.' || v_status, 'operation', v_type,
                    null, case when coalesce(v_def.is_cost, false) then null else p_op->'payload' end,
                    coalesce(v_def.is_cost, false));
  return v_result;
end $$;

-- ---------------------------------------------------------------------------
-- Device authentication for pull / admin calls made by a device or enrolled user
-- ---------------------------------------------------------------------------
create function app.auth_device(p_device uuid, p_secret text) returns public.devices
language plpgsql security definer set search_path = '' as $$
declare v public.devices%rowtype;
begin
  select * into v from public.devices where id = p_device;
  if not found or v.secret_hash <> app.hash_secret(p_secret) then perform app.deny('device_auth_failed'); end if;
  if v.status = 'lost' then perform app.deny('device_revoked'); end if;
  if v.status = 'retired' then perform app.deny('device_retired'); end if;
  if auth.uid() is distinct from v.auth_user_id and not exists (
      select 1 from public.device_users du join public.memberships m
        on m.organization_id = du.organization_id and m.user_id = du.user_id and m.status = 'active'
      where du.device_id = v.id and du.user_id = auth.uid() and du.revoked_at is null) then
    perform app.deny('caller_not_enrolled');
  end if;
  return v;
end $$;

-- ---------------------------------------------------------------------------
-- sync_pull: changes after a cursor, paged by whole operations (one change number each)
-- ---------------------------------------------------------------------------
create function public.sync_pull(p_device uuid, p_secret text, p_cursor bigint, p_limit int default 200,
                                 p_meta jsonb default '{}'::jsonb, p_costs boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_dev public.devices%rowtype; v_state public.org_sync_state%rowtype;
  v_upto bigint; v_changes jsonb := '[]'::jsonb; r record; v_row jsonb; v_has_more boolean;
  v_limit int := least(greatest(coalesce(p_limit, 200), 1), 1000);
begin
  v_dev := app.auth_device(p_device, p_secret);
  if p_costs then
    if auth.uid() = v_dev.auth_user_id or not app.has_perm(v_dev.organization_id, v_dev.shop_id, 'cost.view') then
      perform app.deny('cost_view_required');
    end if;
  end if;
  select * into v_state from public.org_sync_state where organization_id = v_dev.organization_id;

  if not p_costs then
    update public.devices set last_seen_at = now(), last_cursor = p_cursor,
      app_version = coalesce(p_meta->>'appVersion', app_version),
      schema_version = coalesce((p_meta->>'schemaVersion')::int, schema_version),
      pending_count = coalesce((p_meta->>'pendingCount')::int, pending_count),
      clock_skew_ms = coalesce((extract(epoch from (now() - (p_meta->>'deviceTime')::timestamptz)) * 1000)::bigint, clock_skew_ms)
    where id = v_dev.id;
  else
    update public.devices set last_cost_cursor = p_cursor where id = v_dev.id;
  end if;

  if p_cursor > v_state.change_seq then
    -- cursor ahead of server: the server was restored to an older point
    return jsonb_build_object('epoch', v_state.epoch, 'headSeq', v_state.change_seq, 'cursorAhead', true,
                              'changes', '[]'::jsonb, 'nextCursor', p_cursor, 'hasMore', false,
                              'serverTime', now());
  end if;

  select max(s) into v_upto from (
    select distinct cl.change_seq s from public.change_log cl
    where cl.organization_id = v_dev.organization_id and cl.change_seq > p_cursor and cl.restricted = p_costs
    order by 1 limit v_limit) x;

  if v_upto is null then
    return jsonb_build_object('epoch', v_state.epoch, 'headSeq', v_state.change_seq, 'changes', '[]'::jsonb,
      'nextCursor', v_state.change_seq, 'hasMore', false, 'serverTime', now(),
      'deviceStatus', v_dev.status, 'resyncRequired', v_dev.resync_required);
  end if;

  for r in
    select distinct on (cl.entity, cl.entity_id) cl.entity, cl.entity_id, cl.action, cl.change_seq, cl.shop_id
    from public.change_log cl
    join app.pull_entities pe on pe.entity = cl.entity
    where cl.organization_id = v_dev.organization_id and cl.change_seq > p_cursor and cl.change_seq <= v_upto
      and cl.restricted = p_costs
      and (not pe.shop_scoped or cl.shop_id is null or cl.shop_id = v_dev.shop_id)
    order by cl.entity, cl.entity_id, cl.change_seq desc
  loop
    v_row := null;
    if r.action = 'upsert' then
      if r.entity = 'organizations' then
        select to_jsonb(t) into v_row from public.organizations t where t.id = r.entity_id and t.id = v_dev.organization_id;
      elsif r.entity = 'profiles' then
        select to_jsonb(t) into v_row from public.profiles t where t.id = r.entity_id and exists (
          select 1 from public.memberships m where m.user_id = t.id and m.organization_id = v_dev.organization_id);
      else
        execute format('select to_jsonb(t) from public.%I t where t.id = $1 and t.organization_id = $2', r.entity)
          into v_row using r.entity_id, v_dev.organization_id;
      end if;
      if r.entity = 'sync_conflicts' and v_row is not null and (v_row->>'device_id')::uuid <> v_dev.id then
        continue;
      end if;
    end if;
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'e', r.entity, 'id', r.entity_id, 'a', case when v_row is null then 'delete' else r.action end,
      's', r.change_seq, 'row', v_row));
  end loop;

  select exists (select 1 from public.change_log cl where cl.organization_id = v_dev.organization_id
                 and cl.change_seq > v_upto and cl.restricted = p_costs) into v_has_more;
  return jsonb_build_object('epoch', v_state.epoch, 'headSeq', v_state.change_seq, 'changes', v_changes,
    'nextCursor', case when v_has_more then v_upto else greatest(v_upto, v_state.change_seq) end,
    'hasMore', v_has_more, 'serverTime', now(),
    'deviceStatus', v_dev.status, 'resyncRequired', v_dev.resync_required);
end $$;

-- lightweight connectivity + epoch check (a real server request, not navigator.onLine)
create function public.sync_ping(p_device uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype; v_state public.org_sync_state%rowtype;
begin
  v_dev := app.auth_device(p_device, p_secret);
  select * into v_state from public.org_sync_state where organization_id = v_dev.organization_id;
  return jsonb_build_object('epoch', v_state.epoch, 'headSeq', v_state.change_seq, 'serverTime', now(),
                            'deviceStatus', v_dev.status);
end $$;

-- device status check that never fails on revocation, so a revoked device learns its state
create function public.device_status(p_device uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.devices%rowtype;
begin
  select * into v from public.devices where id = p_device;
  if not found or v.secret_hash <> app.hash_secret(p_secret) then perform app.deny('device_auth_failed'); end if;
  return jsonb_build_object('status', v.status, 'reason', v.revoke_reason);
end $$;

-- ---------------------------------------------------------------------------
-- RLS for device and sync tables. Reads for administrators; no direct writes.
-- ---------------------------------------------------------------------------
alter table public.org_sync_state enable row level security;
alter table public.devices enable row level security;
alter table public.device_users enable row level security;
alter table public.sync_operations enable row level security;
alter table public.sync_conflicts enable row level security;
alter table public.change_log enable row level security;

create policy devices_read on public.devices for select to authenticated using ((select app.is_member(organization_id)));
create policy device_users_read on public.device_users for select to authenticated using ((select app.is_member(organization_id)));
create policy sync_ops_read on public.sync_operations for select to authenticated using (
  (select app.has_perm(organization_id, shop_id, 'conflict.resolve'))
  and (not is_cost or (select app.has_perm(organization_id, shop_id, 'cost.view'))));
create policy sync_conflicts_read on public.sync_conflicts for select to authenticated using (
  (select app.is_member(organization_id))
  and (not restricted or (select app.has_perm(organization_id, shop_id, 'cost.view')))
  and ((select app.has_perm(organization_id, shop_id, 'conflict.resolve')) or actor_user_id = (select auth.uid())));
-- change_log and org_sync_state: no direct access (only through sync_pull)

grant select (id, organization_id, shop_id, name, series_code, status, last_seen_at, last_cursor, app_version,
  schema_version, pending_count, clock_skew_ms, resync_required, created_at, revoked_at, revoke_reason)
  on public.devices to authenticated;
grant select on public.device_users, public.sync_operations, public.sync_conflicts to authenticated;

insert into app.pull_entities (entity, shop_scoped, restricted) values
  ('organizations', false, false), ('shops', false, false), ('profiles', false, false),
  ('memberships', false, false), ('roles', false, false), ('role_permissions', false, false),
  ('user_roles', false, false), ('device_users', false, false), ('sync_conflicts', true, false);
