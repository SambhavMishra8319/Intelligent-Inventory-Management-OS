-- Migration 26 (D66): a device's bill series is unique in the business, not only in its shop.
-- Bill and return numbers are unique per business, so the first device of a second shop, also given series A, would have
-- repeated the first shop's numbers: its bills were renumbered and its returns refused. Existing devices keep their series.

create or replace function public.register_device(p_shop uuid, p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_shop public.shops%rowtype; v_id uuid := gen_random_uuid(); v_secret text; v_series text; i int := 0;
begin
  select * into v_shop from public.shops where id = p_shop;
  if not found then perform app.deny('not_found'); end if;
  perform app.require_perm(v_shop.organization_id, p_shop, 'device.manage');
  -- next series code unused in the whole business: A..Z, then AA..ZZ (never reused, even for revoked devices).
  -- next_seq locks the business, so two registrations at once cannot take the same one.
  perform app.next_seq(v_shop.organization_id);
  loop
    v_series := case when i < 26 then chr(65 + i) else chr(65 + i / 26 - 1) || chr(65 + i % 26) end;
    exit when not exists (select 1 from public.devices where organization_id = v_shop.organization_id and series_code = v_series);
    i := i + 1;
  end loop;
  v_secret := encode(extensions.gen_random_bytes(32), 'hex');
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
