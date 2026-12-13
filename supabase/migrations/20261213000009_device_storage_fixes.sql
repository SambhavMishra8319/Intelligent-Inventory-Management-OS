-- Migration 9: fixes found while building the app screens.
-- 1. Product images queued offline are uploaded by the device's own sign-in (D16), which has no membership.
--    Active devices may read and add images under their own organization's folder. Nothing can be overwritten
--    (no update policy): every upload uses a new path.
-- 2. stock.in accepted any text as the ledger movement type ("kind"). Only stock_in and opening are allowed.

create function app.device_org() returns uuid
language sql stable security definer set search_path = '' as $$
  select organization_id from public.devices where auth_user_id = auth.uid() and status = 'active';
$$;
grant execute on function app.device_org() to authenticated;

create policy product_images_device_read on storage.objects for select to authenticated
  using (bucket_id = 'product-images' and ((storage.foldername(name))[1])::uuid = app.device_org());
create policy product_images_device_write on storage.objects for insert to authenticated
  with check (bucket_id = 'product-images' and ((storage.foldername(name))[1])::uuid = app.device_org());

create or replace function app.op_stock_in(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_doc uuid; l jsonb; v_var uuid; v_batch uuid; v_loc uuid; v_kind text := coalesce(nullif(v_p->>'kind', ''), 'stock_in');
begin
  if v_kind not in ('stock_in', 'opening') then perform app.fail('rejected:invalid_payload', 'Unknown stock-in kind'); end if;
  if jsonb_typeof(v_p->'lines') <> 'array' or jsonb_array_length(v_p->'lines') = 0 then
    perform app.fail('rejected:invalid_payload', 'No lines'); end if;
  v_doc := app.ensure_doc(p_ctx, app.req_uuid(v_p, 'documentId'), 'stock_in', v_p->>'reference', v_p->>'reason');
  for l in select jsonb_array_elements(v_p->'lines') loop
    v_var := app.req_uuid(l, 'variantId'); v_batch := app.opt_uuid(l, 'batchId'); v_loc := app.req_uuid(l, 'locationId');
    perform app.validate_variant(v_org, v_var, v_batch);
    perform app.validate_location(v_org, v_shop, v_loc);
    perform app.post_move(p_ctx, v_doc, v_kind, v_var, v_batch, app.req_qty(l, 'qty'), null, null, v_loc, app.cond(l, 'condition'));
  end loop;
  return jsonb_build_object('documentId', v_doc);
end $$;
revoke execute on function app.op_stock_in(jsonb) from public, anon, authenticated;
