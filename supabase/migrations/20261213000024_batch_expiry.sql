-- Migration 24 (D64): a new batch of a product that tracks expiry dates needs an expiry date.
-- 1. batch.create refuses a missing date (expiry_required) or an unreadable one (invalid_expiry_date). A malformed date
--    used to raise an unhandled error, which the device retried forever.
-- 2. batch.update corrects the expiry date of an existing batch, with the usual field merge (CONFLICT_RESOLUTION).
-- No table and no stored row changes: batches saved earlier without a date stay valid and usable. Products that track
-- batches but not expiry dates still accept batches without one.

-- The date in p->>k, or null when it is empty and not required. The device applies the same rule (src/modules/batches.ts).
create function app.expiry_date(p jsonb, k text, p_required boolean) returns date
language plpgsql stable set search_path = '' as $$
declare v text := nullif(trim(p->>k), ''); d date;
begin
  if v is null then
    if p_required then
      perform app.fail('rejected:expiry_required', 'This product tracks expiry dates. Enter the expiry date of the batch.'); end if;
    return null;
  end if;
  if v !~ '^\d{4}-\d{2}-\d{2}$' then perform app.fail('rejected:invalid_expiry_date', 'The expiry date is not a valid date.'); end if;
  begin
    d := v::date;
  exception when datetime_field_overflow or invalid_datetime_format then
    perform app.fail('rejected:invalid_expiry_date', 'The expiry date is not a valid date.');
  end;
  if d < date '2000-01-01' or d > date '2199-12-31' then
    perform app.fail('rejected:invalid_expiry_date', 'Check the year of the expiry date.'); end if;
  return d;
end $$;

create function app.variant_tracks_expiry(p_variant uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.track_expiry from public.product_variants v join public.products p on p.id = v.product_id
                   where v.id = p_variant), false);
$$;

-- batch.create: { id, variantId, batchNo, expiryDate, mrp }
create or replace function app.op_batch_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(v_p, 'id');
        v_var uuid := app.req_uuid(v_p, 'variantId'); v_existing uuid; v_exp date;
begin
  perform app.check_ref('product_variants', v_org, v_var, 'Variant');
  select id into v_existing from public.batches where variant_id = v_var and batch_no = trim(v_p->>'batchNo');
  if v_existing is not null and v_existing <> v_id then
    perform app.fail('conflict:duplicate_batch', 'This batch number already exists for the product.',
                     jsonb_build_object('batchId', v_existing));
  end if;
  -- a batch that is already stored (work sent again after a server restore) is left as it is
  if v_existing is null then
    v_exp := app.expiry_date(v_p, 'expiryDate', app.variant_tracks_expiry(v_var));
    insert into public.batches (id, organization_id, variant_id, batch_no, expiry_date, mrp)
    values (v_id, v_org, v_var, app.req_text(v_p, 'batchNo', 40), v_exp, (v_p->>'mrp')::numeric)
    on conflict (id) do nothing;
  end if;
  perform app.log_change(v_org, null, 'batches', v_id);
  return '{}'::jsonb;
end $$;

-- batch.update: { batchId, fields: { expiry_date }, base: { expiry_date } }
create function app.op_batch_update(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(v_p, 'batchId');
        v_cur public.batches%rowtype; v_new date;
begin
  select * into v_cur from public.batches where id = v_id and organization_id = v_org for update;
  if not found then perform app.fail('conflict:invalid_reference', 'Batch does not exist.'); end if;
  if jsonb_typeof(v_p->'fields') is distinct from 'object' or not (v_p->'fields' ? 'expiry_date') then
    perform app.fail('rejected:invalid_payload', 'fields missing'); end if;
  v_new := app.expiry_date(v_p->'fields', 'expiry_date', app.variant_tracks_expiry(v_cur.variant_id));
  if v_new is distinct from v_cur.expiry_date then
    if jsonb_typeof(v_p->'base') = 'object' and (v_p->'base' ? 'expiry_date')
       and nullif(v_p->'base'->>'expiry_date', '') is distinct from v_cur.expiry_date::text then
      perform app.fail('conflict:same_field_edited',
        'Someone else changed the expiry date after this edit was made. Your entry is saved.',
        jsonb_build_object('current', to_jsonb(v_cur), 'fields', jsonb_build_array('expiry_date')));
    end if;
    update public.batches set expiry_date = v_new where id = v_id;
  end if;
  perform app.log_change(v_org, null, 'batches', v_id);
  return '{}'::jsonb;
end $$;

insert into app.op_types (type, perm) values ('batch.update', 'catalogue.edit');

revoke execute on function app.expiry_date(jsonb, text, boolean), app.variant_tracks_expiry(uuid),
  app.op_batch_create(jsonb), app.op_batch_update(jsonb) from public, anon, authenticated;
