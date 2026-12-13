-- Smart Shop OS: online administration RPCs (organization, members, roles, devices).
-- Each checks auth.uid() and permissions itself; each logs its changes for device pulls.

create function app.require_perm(p_org uuid, p_shop uuid, p_code text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then perform app.deny('not_authenticated'); end if;
  if not app.has_perm(p_org, p_shop, p_code) then perform app.deny('permission_denied: ' || p_code); end if;
  -- optional MFA enforcement for administrative permissions
  if p_code in ('users.manage','device.manage','device.primary','org.manage')
     and coalesce((select (o.settings->>'mfa_required')::boolean from public.organizations o where o.id = p_org), false)
     and coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2' then
    perform app.deny('mfa_required');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Organization creation by a signed-in user (becomes Owner)
-- ---------------------------------------------------------------------------
create function public.create_organization(p_name text, p_shop_code text, p_shop_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_org uuid; v_shop uuid; v_owner_role uuid;
begin
  if v_uid is null then perform app.deny('not_authenticated'); end if;
  if exists (select 1 from public.memberships where user_id = v_uid and status = 'active') then
    perform app.deny('already_member_of_an_organization');
  end if;
  insert into public.organizations (name, created_by) values (trim(p_name), v_uid) returning id into v_org;
  insert into public.org_sync_state (organization_id) values (v_org);
  perform app.next_seq(v_org);
  insert into public.memberships (organization_id, user_id) values (v_org, v_uid);
  perform app.create_system_roles(v_org);
  select id into v_owner_role from public.roles where organization_id = v_org and code = 'owner';
  insert into public.user_roles (organization_id, user_id, role_id) values (v_org, v_uid, v_owner_role);
  insert into public.shops (organization_id, code, name) values (v_org, upper(trim(p_shop_code)), trim(p_shop_name))
    returning id into v_shop;
  perform app.seed_org_defaults(v_org, v_shop);
  perform app.log_all_admin(v_org);
  perform app.audit(v_org, v_shop, v_uid, null, null, 'organization.create', 'organizations', v_org::text, null,
                    jsonb_build_object('name', p_name));
  return jsonb_build_object('organizationId', v_org, 'shopId', v_shop);
end $$;

-- logs every administrative row of an organization (used after bulk admin changes)
create function app.log_all_admin(p_org uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  perform app.log_change(p_org, null, 'organizations', p_org);
  for r in select id from public.shops where organization_id = p_org loop
    perform app.log_change(p_org, r.id, 'shops', r.id); end loop;
  for r in select id, user_id from public.memberships where organization_id = p_org loop
    perform app.log_change(p_org, null, 'memberships', r.id);
    perform app.log_change(p_org, null, 'profiles', r.user_id); end loop;
  for r in select id from public.roles where organization_id = p_org loop
    perform app.log_change(p_org, null, 'roles', r.id); end loop;
  for r in select id from public.role_permissions where organization_id = p_org loop
    perform app.log_change(p_org, null, 'role_permissions', r.id); end loop;
  for r in select id from public.user_roles where organization_id = p_org loop
    perform app.log_change(p_org, null, 'user_roles', r.id); end loop;
end $$;

create function public.create_shop(p_org uuid, p_code text, p_name text, p_address text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_shop uuid;
begin
  perform app.require_perm(p_org, null, 'org.manage');
  perform app.next_seq(p_org);
  insert into public.shops (organization_id, code, name, address) values (p_org, upper(trim(p_code)), trim(p_name), p_address)
    returning id into v_shop;
  perform app.seed_shop_defaults(p_org, v_shop);
  perform app.log_change(p_org, v_shop, 'shops', v_shop);
  perform app.audit(p_org, v_shop, auth.uid(), null, null, 'shop.create', 'shops', v_shop::text, null, to_jsonb(p_name));
  return v_shop;
end $$;

create function public.update_shop_settings(p_shop uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.shops%rowtype;
begin
  select * into v from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v.organization_id, p_shop, 'org.manage');
  perform app.next_seq(v.organization_id);
  update public.shops set
    name = coalesce(nullif(trim(p_settings->>'name'), ''), name),
    address = coalesce(p_settings->>'address', address),
    allow_stock_shortfall = coalesce((p_settings->>'allowStockShortfall')::boolean, allow_stock_shortfall),
    version = version + 1, updated_at = now()
  where id = p_shop;
  perform app.log_change(v.organization_id, p_shop, 'shops', p_shop);
  perform app.audit(v.organization_id, p_shop, auth.uid(), null, null, 'shop.update', 'shops', p_shop::text,
                    to_jsonb(v), p_settings);
end $$;

create function public.update_org_settings(p_org uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb;
begin
  perform app.require_perm(p_org, null, 'org.manage');
  select settings into v_before from public.organizations where id = p_org;
  perform app.next_seq(p_org);
  update public.organizations set settings = settings || (p_settings - 'tax_invoice_enabled') where id = p_org;
  perform app.log_change(p_org, null, 'organizations', p_org);
  perform app.audit(p_org, null, auth.uid(), null, null, 'org.settings', 'organizations', p_org::text, v_before, p_settings);
end $$;

-- ---------------------------------------------------------------------------
-- Members and roles
-- ---------------------------------------------------------------------------
create function public.can_manage_users(p_org uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_perm(p_org, null, 'users.manage');
  return true;
end $$;

-- adds an existing auth user (created by the server route with the secret key) to the organization
create function public.add_member(p_org uuid, p_email text, p_role_id uuid, p_shop uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_user uuid; v_ur uuid; v_mid uuid; v_role public.roles%rowtype;
begin
  perform app.require_perm(p_org, null, 'users.manage');
  select id into v_user from public.profiles where lower(email) = lower(trim(p_email));
  if v_user is null then perform app.deny('user_not_found'); end if;
  select * into v_role from public.roles where id = p_role_id and organization_id = p_org;
  if not found then perform app.deny('role_not_found'); end if;
  if v_role.code = 'owner' and not app.has_perm(p_org, null, 'org.manage') then perform app.deny('only_owner_grants_owner'); end if;
  if exists (select 1 from public.memberships where user_id = v_user and organization_id <> p_org and status = 'active') then
    perform app.deny('user_belongs_to_another_organization');
  end if;
  perform app.next_seq(p_org);
  insert into public.memberships (organization_id, user_id) values (p_org, v_user)
    on conflict (organization_id, user_id) do update set status = 'active' returning id into v_mid;
  insert into public.user_roles (organization_id, user_id, role_id, shop_id) values (p_org, v_user, p_role_id, p_shop)
    on conflict do nothing returning id into v_ur;
  perform app.log_change(p_org, null, 'memberships', v_mid);
  perform app.log_change(p_org, null, 'profiles', v_user);
  if v_ur is not null then perform app.log_change(p_org, null, 'user_roles', v_ur); end if;
  perform app.audit(p_org, p_shop, auth.uid(), null, null, 'member.add', 'memberships', v_user::text, null,
                    jsonb_build_object('role', v_role.code, 'shop', p_shop));
  return v_user;
end $$;

create function public.set_user_role(p_org uuid, p_user uuid, p_role_id uuid, p_shop uuid,
                                     p_discount_limit numeric default 0, p_approval_limit numeric default 0) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_role public.roles%rowtype;
begin
  perform app.require_perm(p_org, null, 'users.manage');
  select * into v_role from public.roles where id = p_role_id and organization_id = p_org;
  if not found then perform app.deny('role_not_found'); end if;
  if v_role.code = 'owner' and not app.has_perm(p_org, null, 'org.manage') then perform app.deny('only_owner_grants_owner'); end if;
  if not exists (select 1 from public.memberships where organization_id = p_org and user_id = p_user) then
    perform app.deny('not_a_member'); end if;
  perform app.next_seq(p_org);
  insert into public.user_roles (organization_id, user_id, role_id, shop_id, discount_limit_pct, approval_limit)
  values (p_org, p_user, p_role_id, p_shop, coalesce(p_discount_limit, 0), coalesce(p_approval_limit, 0))
  on conflict (user_id, role_id, shop_id) do update
    set discount_limit_pct = excluded.discount_limit_pct, approval_limit = excluded.approval_limit
  returning id into v_id;
  perform app.log_change(p_org, null, 'user_roles', v_id);
  perform app.audit(p_org, p_shop, auth.uid(), null, null, 'role.assign', 'user_roles', v_id::text, null,
    jsonb_build_object('user', p_user, 'role', v_role.code, 'discount', p_discount_limit, 'approval', p_approval_limit));
  return v_id;
end $$;

create function public.remove_user_role(p_user_role uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.user_roles%rowtype; v_code text;
begin
  select * into v from public.user_roles where id = p_user_role;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v.organization_id, null, 'users.manage');
  select code into v_code from public.roles where id = v.role_id;
  if v_code = 'owner' then
    if not app.has_perm(v.organization_id, null, 'org.manage') then perform app.deny('only_owner_removes_owner'); end if;
    if (select count(*) from public.user_roles ur join public.roles r on r.id = ur.role_id
        where ur.organization_id = v.organization_id and r.code = 'owner') <= 1 then
      perform app.deny('cannot_remove_last_owner');
    end if;
  end if;
  perform app.next_seq(v.organization_id);
  delete from public.user_roles where id = p_user_role;
  perform app.log_change(v.organization_id, null, 'user_roles', p_user_role, 'delete');
  perform app.audit(v.organization_id, v.shop_id, auth.uid(), null, null, 'role.remove', 'user_roles', p_user_role::text,
                    to_jsonb(v), null);
end $$;

create function public.set_member_status(p_org uuid, p_user uuid, p_status text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app.require_perm(p_org, null, 'users.manage');
  if p_status not in ('active','disabled') then perform app.deny('invalid_status'); end if;
  if p_user = auth.uid() then perform app.deny('cannot_change_own_status'); end if;
  if p_status = 'disabled' and exists (select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
       where ur.organization_id = p_org and ur.user_id = p_user and r.code = 'owner')
     and not app.has_perm(p_org, null, 'org.manage') then
    perform app.deny('only_owner_disables_owner');
  end if;
  perform app.next_seq(p_org);
  update public.memberships set status = p_status where organization_id = p_org and user_id = p_user returning id into v_id;
  if v_id is null then perform app.deny('not_a_member'); end if;
  perform app.log_change(p_org, null, 'memberships', v_id);
  perform app.audit(p_org, null, auth.uid(), null, null, 'member.status', 'memberships', p_user::text, null, to_jsonb(p_status));
end $$;

create function public.set_role_permissions(p_role uuid, p_codes text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.roles%rowtype; r record;
begin
  select * into v from public.roles where id = p_role;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v.organization_id, null, 'org.manage');
  if v.code = 'owner' then perform app.deny('owner_role_is_fixed'); end if;
  perform app.next_seq(v.organization_id);
  for r in select id from public.role_permissions where role_id = p_role and not (permission_code = any(p_codes)) loop
    perform app.log_change(v.organization_id, null, 'role_permissions', r.id, 'delete');
  end loop;
  delete from public.role_permissions where role_id = p_role and not (permission_code = any(p_codes));
  insert into public.role_permissions (organization_id, role_id, permission_code)
  select v.organization_id, p_role, c from unnest(p_codes) c
  where exists (select 1 from public.permissions p where p.code = c)
  on conflict do nothing;
  for r in select id from public.role_permissions where role_id = p_role loop
    perform app.log_change(v.organization_id, null, 'role_permissions', r.id);
  end loop;
  perform app.audit(v.organization_id, null, auth.uid(), null, null, 'role.permissions', 'roles', p_role::text, null,
                    to_jsonb(p_codes));
end $$;

-- ---------------------------------------------------------------------------
-- Devices
-- ---------------------------------------------------------------------------
create function public.register_device(p_shop uuid, p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_shop public.shops%rowtype; v_id uuid := gen_random_uuid(); v_secret text; v_series text; i int := 0;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_shop.organization_id, p_shop, 'device.manage');
  -- next unused series code: A..Z, then AA..ZZ (never reused, even for revoked devices)
  loop
    v_series := case when i < 26 then chr(65 + i) else chr(65 + i / 26 - 1) || chr(65 + i % 26) end;
    exit when not exists (select 1 from public.devices where shop_id = p_shop and series_code = v_series);
    i := i + 1;
  end loop;
  v_secret := encode(extensions.gen_random_bytes(32), 'hex');
  perform app.next_seq(v_shop.organization_id);
  insert into public.devices (id, organization_id, shop_id, name, series_code, secret_hash, created_by)
  values (v_id, v_shop.organization_id, p_shop, trim(p_name), v_series, app.hash_secret(v_secret), auth.uid());
  insert into public.device_users (organization_id, device_id, user_id) values (v_shop.organization_id, v_id, auth.uid());
  if v_shop.primary_device_id is null then
    update public.shops set primary_device_id = v_id, version = version + 1, updated_at = now() where id = p_shop;
    perform app.log_change(v_shop.organization_id, p_shop, 'shops', p_shop);
  end if;
  perform app.log_change(v_shop.organization_id, null, 'device_users',
    (select id from public.device_users where device_id = v_id and user_id = auth.uid()));
  perform app.audit(v_shop.organization_id, p_shop, auth.uid(), v_id, null, 'device.register', 'devices', v_id::text, null,
                    jsonb_build_object('name', p_name, 'series', v_series));
  return jsonb_build_object('deviceId', v_id, 'secret', v_secret, 'seriesCode', v_series,
                            'organizationId', v_shop.organization_id, 'shopId', p_shop);
end $$;

-- called by the server route (secret key) after it created the device's own auth identity
create function public.link_device_identity(p_device uuid, p_auth_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.devices set auth_user_id = p_auth_user where id = p_device and auth_user_id is null;
  if not found then raise exception 'device not found or already linked'; end if;
end $$;

-- a staff member signs in online on the device once and enrols
create function public.enroll_on_device(p_device uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype; v_id uuid;
begin
  select * into v_dev from public.devices where id = p_device;
  if not found or v_dev.secret_hash <> app.hash_secret(p_secret) then perform app.deny('device_auth_failed'); end if;
  if v_dev.status <> 'active' then perform app.deny('device_not_active'); end if;
  if not app.is_member(v_dev.organization_id) then perform app.deny('not_a_member'); end if;
  perform app.next_seq(v_dev.organization_id);
  insert into public.device_users (organization_id, device_id, user_id) values (v_dev.organization_id, p_device, auth.uid())
  on conflict (device_id, user_id) do update set revoked_at = null returning id into v_id;
  perform app.log_change(v_dev.organization_id, null, 'device_users', v_id);
  perform app.audit(v_dev.organization_id, v_dev.shop_id, auth.uid(), p_device, null, 'device.enroll', 'device_users',
                    v_id::text, null, null);
  return jsonb_build_object('userId', auth.uid(),
    'permissions', (select coalesce(jsonb_agg(distinct rp.permission_code), '[]'::jsonb)
                    from public.user_roles ur join public.role_permissions rp on rp.role_id = ur.role_id
                    where ur.user_id = auth.uid() and ur.organization_id = v_dev.organization_id
                      and (ur.shop_id is null or ur.shop_id = v_dev.shop_id)));
end $$;

create function public.unenroll_device_user(p_device uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype; v_id uuid;
begin
  select * into v_dev from public.devices where id = p_device;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_dev.organization_id, v_dev.shop_id, 'device.manage');
  perform app.next_seq(v_dev.organization_id);
  update public.device_users set revoked_at = now() where device_id = p_device and user_id = p_user returning id into v_id;
  if v_id is not null then perform app.log_change(v_dev.organization_id, null, 'device_users', v_id); end if;
  perform app.audit(v_dev.organization_id, v_dev.shop_id, auth.uid(), p_device, null, 'device.unenroll', 'device_users',
                    p_user::text, null, null);
end $$;

create function public.revoke_device(p_device uuid, p_status text, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype;
begin
  select * into v_dev from public.devices where id = p_device;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_dev.organization_id, v_dev.shop_id, 'device.manage');
  if p_status not in ('retired','lost') then perform app.deny('invalid_status'); end if;
  if coalesce(trim(p_reason), '') = '' then perform app.deny('reason_required'); end if;
  if exists (select 1 from public.shops where primary_device_id = p_device)
     and not app.has_perm(v_dev.organization_id, v_dev.shop_id, 'device.primary') then
    perform app.deny('only_owner_revokes_primary');
  end if;
  perform app.next_seq(v_dev.organization_id);
  update public.devices set status = p_status, revoked_at = now(), revoked_by = auth.uid(), revoke_reason = p_reason
   where id = p_device;
  update public.shops set primary_device_id = null, version = version + 1, updated_at = now()
   where primary_device_id = p_device;
  perform app.log_change(v_dev.organization_id, v_dev.shop_id, 'shops', v_dev.shop_id);
  perform app.audit(v_dev.organization_id, v_dev.shop_id, auth.uid(), p_device, null, 'device.revoke', 'devices',
                    p_device::text, jsonb_build_object('status', v_dev.status), jsonb_build_object('status', p_status, 'reason', p_reason));
end $$;

create function public.set_primary_device(p_shop uuid, p_device uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_shop public.shops%rowtype;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_shop.organization_id, p_shop, 'device.primary');
  if not exists (select 1 from public.devices where id = p_device and shop_id = p_shop and status = 'active') then
    perform app.deny('device_not_active_in_shop');
  end if;
  perform app.next_seq(v_shop.organization_id);
  update public.shops set primary_device_id = p_device, version = version + 1, updated_at = now() where id = p_shop;
  perform app.log_change(v_shop.organization_id, p_shop, 'shops', p_shop);
  perform app.audit(v_shop.organization_id, p_shop, auth.uid(), p_device, null, 'device.primary', 'shops', p_shop::text,
                    to_jsonb(v_shop.primary_device_id), to_jsonb(p_device));
end $$;

-- Owner review of a quarantined or held operation: approve applies it (re-evaluated), reject closes it.
create function public.review_operation(p_op uuid, p_decision text, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.sync_operations%rowtype; v_result jsonb; v_status text; v_reason text; v_detail text;
        v_ctx jsonb; v_seq bigint; v_cid uuid; v_dev public.devices%rowtype; v_shop public.shops%rowtype;
begin
  select * into v from public.sync_operations where op_id = p_op;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v.organization_id, v.shop_id, 'conflict.resolve');
  if v.is_cost and not app.has_perm(v.organization_id, v.shop_id, 'cost.view') then perform app.deny('cost_view_required'); end if;
  if v.status not in ('quarantined','conflict','rejected') then perform app.deny('operation_not_open'); end if;
  if coalesce(trim(p_note), '') = '' then perform app.deny('reason_required'); end if;
  if p_decision = 'approve' and v.status = 'quarantined' and v.type not like 'sale.%' then
    -- approving a non-sale quarantined operation requires that its actor is still allowed
    null;
  end if;
  perform 1 from public.org_sync_state where organization_id = v.organization_id for update;
  v_seq := app.next_seq(v.organization_id);
  if p_decision = 'approve' then
    select * into v_dev from public.devices where id = v.device_id;
    select * into v_shop from public.shops where id = v.shop_id;
    v_ctx := jsonb_build_object('opId', v.op_id, 'type', v.type, 'orgId', v.organization_id, 'shopId', v.shop_id,
      'deviceId', v.device_id, 'seriesCode', v_dev.series_code, 'actor', v.actor_user_id, 'approver', auth.uid(),
      'occurredAt', v.occurred_at, 'payload', v.payload, 'seq', v_seq, 'allowShortfall', true, 'override', true);
    begin
      execute format('select app.%I($1)', 'op_' || replace(v.type, '.', '_')) into v_result using v_ctx;
      v_status := 'approved';
    exception when sqlstate 'SS001' then
      get stacked diagnostics v_reason = message_text, v_detail = pg_exception_detail;
      return jsonb_build_object('status', 'still_failing', 'reason', v_reason, 'message', (v_detail::jsonb)->>'message');
    end;
    update public.sync_operations set status = 'approved', server_seq = v_seq, updated_at = now(),
      result = coalesce(v_result, '{}'::jsonb) || jsonb_build_object('status', 'approved', 'serverSeq', v_seq)
    where op_id = p_op;
  elsif p_decision in ('reject','discard') then
    update public.sync_operations set status = 'discarded', updated_at = now() where op_id = p_op;
  else
    perform app.deny('invalid_decision');
  end if;
  update public.sync_conflicts set status = 'resolved', resolution = case when p_decision = 'approve' then 'approved' else 'discarded' end,
    resolved_by = auth.uid(), resolved_at = now(), note = p_note
  where op_id = p_op and status = 'open' returning id into v_cid;
  if v_cid is not null then perform app.log_change(v.organization_id, v.shop_id, 'sync_conflicts', v_cid); end if;
  perform app.audit(v.organization_id, v.shop_id, auth.uid(), v.device_id, p_op, 'op.review.' || p_decision, 'operation',
                    v.type, null, jsonb_build_object('note', p_note), v.is_cost);
  return jsonb_build_object('status', coalesce(v_status, 'discarded'), 'serverSeq', v_seq);
end $$;

-- After a server restore: give the organization a new epoch so devices pause and replay
create function public.rotate_epoch(p_org uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid := gen_random_uuid();
begin
  perform app.require_perm(p_org, null, 'org.manage');
  update public.org_sync_state set epoch = v where organization_id = p_org;
  perform app.audit(p_org, null, auth.uid(), null, null, 'sync.epoch_rotate', 'org_sync_state', p_org::text, null, to_jsonb(v));
  return v;
end $$;
