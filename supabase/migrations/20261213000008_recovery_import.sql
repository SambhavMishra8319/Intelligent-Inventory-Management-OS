-- Smart Shop OS: importing operations from a recovery export (SYNC_PROTOCOL section 9, BKP-2).
-- Online, by Owner/Admin. Original op ids are kept, so importing twice has no extra effect.
-- Imported operations are held (quarantined) for review; approving runs the normal handler.

create function public.import_recovered_operation(p_op jsonb, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_shop uuid; v_dev public.devices%rowtype; v_existing public.sync_operations%rowtype;
        v_def app.op_types%rowtype; v_op uuid; v_seq bigint; v_cid uuid;
begin
  begin
    v_op := (p_op->>'opId')::uuid; v_org := (p_op->>'organizationId')::uuid; v_shop := (p_op->>'shopId')::uuid;
  exception when invalid_text_representation then perform app.deny('malformed_envelope');
  end;
  if v_op is null or v_org is null or jsonb_typeof(p_op->'payload') is distinct from 'object' then perform app.deny('malformed_envelope'); end if;
  perform app.require_perm(v_org, v_shop, 'device.manage');
  select * into v_dev from public.devices where id = (p_op->>'deviceId')::uuid and organization_id = v_org and shop_id = v_shop;
  if not found then perform app.deny('device_not_in_organization'); end if;
  select * into v_def from app.op_types where type = p_op->>'type';
  if v_def.is_cost and not app.has_perm(v_org, v_shop, 'cost.view') then perform app.deny('cost_view_required'); end if;
  perform 1 from public.org_sync_state where organization_id = v_org for update;
  select * into v_existing from public.sync_operations where op_id = v_op;
  if found then
    if v_existing.organization_id <> v_org or v_existing.payload <> (p_op->'payload') then
      return jsonb_build_object('status', 'rejected', 'reason', 'op_id_reused');
    end if;
    return jsonb_build_object('status', 'duplicate', 'originalStatus', v_existing.status);
  end if;
  v_seq := app.next_seq(v_org);
  insert into public.sync_operations (op_id, organization_id, shop_id, device_id, device_seq, type, type_version, actor_user_id,
    approver_user_id, submitted_by, payload, payload_hash, status, result, server_seq, is_cost, occurred_at)
  values (v_op, v_org, v_shop, v_dev.id, coalesce((p_op->>'deviceSeq')::bigint, 0), p_op->>'type', coalesce((p_op->>'typeVersion')::int, 1),
    (p_op->>'actorUserId')::uuid, nullif(p_op->>'approverUserId', '')::uuid, auth.uid(), p_op->'payload', p_op->>'payloadHash',
    'quarantined', jsonb_build_object('status', 'quarantined', 'reason', 'recovered_import'), v_seq,
    coalesce(v_def.is_cost, false), coalesce((p_op->>'occurredAt')::timestamptz, now()));
  insert into public.sync_conflicts (organization_id, shop_id, device_id, op_id, op_type, actor_user_id, reason_code, message,
    device_view, restricted)
  values (v_org, v_shop, v_dev.id, v_op, p_op->>'type', (p_op->>'actorUserId')::uuid, 'recovered_import',
    'Imported from a recovery export: ' || coalesce(p_note, '') || '. Review and approve to apply.',
    case when coalesce(v_def.is_cost, false) then null else p_op->'payload' end, coalesce(v_def.is_cost, false))
  returning id into v_cid;
  perform app.log_change(v_org, v_shop, 'sync_conflicts', v_cid);
  perform app.audit(v_org, v_shop, auth.uid(), v_dev.id, v_op, 'op.recovered_import', 'operation', p_op->>'type', null,
                    jsonb_build_object('note', p_note), coalesce(v_def.is_cost, false));
  return jsonb_build_object('status', 'quarantined', 'conflictId', v_cid);
end $$;

revoke execute on function public.import_recovered_operation(jsonb, text) from public, anon;
grant execute on function public.import_recovered_operation(jsonb, text) to authenticated;
