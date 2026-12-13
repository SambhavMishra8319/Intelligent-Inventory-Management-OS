-- Migration 11: two-factor sign-in (TOTP authenticator app) rules on the server (DECISIONS D37-D40).
--
-- Supabase Auth stores factors and their secrets in auth.mfa_factors, which the API never exposes, and itself
-- enforces: a verified session (aal2) to add another factor or remove a verified one; a valid code to verify.
-- This migration adds the shop's own rules:
--   1. Administrative permissions need an aal2 session when the organization requires it (as before) OR when the
--      person has a verified factor: a stolen password alone cannot use an enrolled Owner's admin rights.
--   2. Changing the organization's "mfa_required" setting needs an aal2 session.
--   3. Resetting another person's two-factor sign-in (lost phone) needs users.manage, the caller's own aal2 session,
--      a reason, and Owner rights when the person is an Owner. It is audited. The factors are then removed by the
--      server route /api/admin/mfa-reset through the Auth admin API (never from the browser).
--   4. Administrators can see who has two-factor sign-in, never any factor detail.

create function app.has_verified_factor(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified');
$$;
revoke execute on function app.has_verified_factor(uuid) from public, anon, authenticated;

create or replace function app.require_perm(p_org uuid, p_shop uuid, p_code text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then perform app.deny('not_authenticated'); end if;
  if not app.has_perm(p_org, p_shop, p_code) then perform app.deny('permission_denied: ' || p_code); end if;
  if p_code in ('users.manage','device.manage','device.primary','org.manage')
     and coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2'
     and (coalesce((select (o.settings->>'mfa_required')::boolean from public.organizations o where o.id = p_org), false)
          or app.has_verified_factor(auth.uid())) then
    perform app.deny('mfa_required');
  end if;
end $$;

create or replace function public.update_org_settings(p_org uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb;
begin
  perform app.require_perm(p_org, null, 'org.manage');
  select settings into v_before from public.organizations where id = p_org;
  if p_settings ? 'mfa_required' then
    if jsonb_typeof(p_settings->'mfa_required') <> 'boolean' then perform app.deny('invalid_setting'); end if;
    if coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2' then perform app.deny('mfa_required'); end if;
  end if;
  perform app.next_seq(p_org);
  update public.organizations set settings = settings || (p_settings - 'tax_invoice_enabled') where id = p_org;
  perform app.log_change(p_org, null, 'organizations', p_org);
  perform app.audit(p_org, null, auth.uid(), null, null, 'org.settings', 'organizations', p_org::text, v_before, p_settings);
end $$;

-- Who has two-factor sign-in (for the Users screen). No factor ids, names or secrets.
create function public.member_mfa_status(p_org uuid) returns table (user_id uuid, enrolled boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_perm(p_org, null, 'users.manage');
  return query select m.user_id, app.has_verified_factor(m.user_id)
    from public.memberships m where m.organization_id = p_org;
end $$;

-- Authorizes a reset of another member's factors; the server route removes them afterwards.
create function public.authorize_mfa_reset(p_org uuid, p_user uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid();
begin
  perform app.require_perm(p_org, null, 'users.manage');
  if coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2' then perform app.deny('mfa_required'); end if;
  if p_user = v_uid then perform app.deny('use_own_mfa_settings'); end if;
  if coalesce(trim(p_reason), '') = '' then perform app.deny('reason_required'); end if;
  if not exists (select 1 from public.memberships where organization_id = p_org and user_id = p_user) then
    perform app.deny('user_not_found');
  end if;
  if exists (select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
             where ur.organization_id = p_org and ur.user_id = p_user and r.code = 'owner')
     and not exists (select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
             where ur.organization_id = p_org and ur.user_id = v_uid and r.code = 'owner') then
    perform app.deny('only_owner_resets_owner');
  end if;
  perform app.audit(p_org, null, v_uid, null, null, 'mfa.reset', 'auth.users', p_user::text, null,
                    jsonb_build_object('reason', left(p_reason, 500)));
  return jsonb_build_object('userId', p_user, 'hadFactor', app.has_verified_factor(p_user));
end $$;

grant execute on function public.member_mfa_status(uuid), public.authorize_mfa_reset(uuid, uuid, text) to authenticated;
revoke execute on function public.member_mfa_status(uuid), public.authorize_mfa_reset(uuid, uuid, text) from anon;
