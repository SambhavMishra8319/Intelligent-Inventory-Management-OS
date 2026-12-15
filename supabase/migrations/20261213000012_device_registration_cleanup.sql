-- Device registration that did not complete (D41).
-- register_device creates the device row (and makes it the shop's primary device if it is the first); the server route
-- then creates the device's sign-in identity. If that second step fails or times out, the row would stay active and,
-- for a first device, primary, although it can never sign in or sync. The server route calls this function to retire it,
-- so a retry registers a working device that becomes primary. Only a device that was never linked to an identity can be
-- retired this way; nothing is deleted and the step is audited.

create function public.abandon_device_registration(p_device uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_dev public.devices%rowtype;
begin
  select * into v_dev from public.devices where id = p_device for update;
  if not found then raise exception 'device not found'; end if;
  if v_dev.auth_user_id is not null then raise exception 'device identity already linked'; end if;
  if v_dev.status <> 'active' then return; end if;
  perform app.next_seq(v_dev.organization_id);
  update public.devices set status = 'retired', revoked_at = now(), revoke_reason = coalesce(nullif(trim(p_reason), ''), 'Registration did not complete')
   where id = p_device;
  update public.shops set primary_device_id = null, version = version + 1, updated_at = now()
   where primary_device_id = p_device;
  if found then perform app.log_change(v_dev.organization_id, v_dev.shop_id, 'shops', v_dev.shop_id); end if;
  perform app.audit(v_dev.organization_id, v_dev.shop_id, v_dev.created_by, p_device, null, 'device.register_abandoned', 'devices',
                    p_device::text, jsonb_build_object('status', v_dev.status), jsonb_build_object('status', 'retired', 'reason', p_reason));
end $$;

revoke execute on function public.abandon_device_registration(uuid, text) from public, anon, authenticated;
grant execute on function public.abandon_device_registration(uuid, text) to service_role;
