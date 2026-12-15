-- D60: item history in business-event order, with before/after quantities.
--
-- Presentation only. The ledger (inventory_transactions), stock documents and balances are not touched:
-- this migration replaces one read-only report function.
--
-- Order: the time the event happened on the device (stock_documents.occurred_at, from the operation's
-- occurredAt), then the order the server applied the operations (sync_operations.server_seq, unique per
-- organization), then the ledger row id. Every key is stored once and never changes, so the order is the
-- same on every call. An operation recorded offline and synced later takes its place at the time it
-- happened, not at its sync time.
--
-- Before/after: running totals of the ledger in that order, from zero (opening stock is itself a ledger
-- row). For each row: the shop total of the product (all locations and conditions), and the source and
-- destination place (location + condition, all batches together). The last row's "after" equals today's
-- balance whatever order the operations synced in. An earlier "before" can be negative when a movement
-- was recorded late (for example a sale made offline before a delivery that was entered first): that is
-- what the records say at that time, and the report shows it rather than hiding it.

create or replace function public.report_item_history(p_shop uuid, p_variant uuid, p_limit int default 200) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app.shop_org(p_shop);
begin
  perform app.require_perm(v_org, p_shop, 'report.view');
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.entry_no desc) from (
    with led as (
      select t.id, t.txn_type, t.qty, t.from_location_id, t.from_condition, t.to_location_id, t.to_condition,
             t.batch_id, t.user_id, t.discrepancy_id, t.created_at, d.occurred_at, d.reference, d.reason, o.server_seq,
             row_number() over (order by d.occurred_at, o.server_seq nulls last, t.created_at, t.id) as entry_no
      from public.inventory_transactions t
      join public.stock_documents d on d.id = t.document_id
      left join public.sync_operations o on o.op_id = d.op_id
      where t.shop_id = p_shop and t.variant_id = p_variant and t.organization_id = v_org
    ),
    legs as (
      select entry_no, from_location_id as loc, from_condition as cond, -qty as delta from led where from_location_id is not null
      union all
      select entry_no, to_location_id, to_condition, qty from led where to_location_id is not null
    ),
    place as (
      select entry_no, loc, cond, delta,
             sum(delta) over (partition by loc, cond order by entry_no rows between unbounded preceding and current row) as after
      from (select entry_no, loc, cond, sum(delta) as delta from legs group by entry_no, loc, cond) g
    ),
    total as (
      select entry_no, delta,
             sum(delta) over (order by entry_no rows between unbounded preceding and current row) as after
      from (select entry_no,
                   (case when to_location_id is not null then qty else 0 end)
                 - (case when from_location_id is not null then qty else 0 end) as delta
            from led) g
    )
    select l.entry_no, l.occurred_at, l.created_at, l.server_seq, l.txn_type, l.qty,
           l.from_location_id, l.from_condition, l.to_location_id, l.to_condition, l.batch_id,
           l.reference, l.reason, l.user_id, p.full_name as user_name, l.discrepancy_id,
           tt.after - tt.delta as total_before, tt.after as total_after,
           pf.after - pf.delta as from_before, pf.after as from_after,
           pt.after - pt.delta as to_before, pt.after as to_after
    from led l
    join total tt on tt.entry_no = l.entry_no
    left join place pf on pf.entry_no = l.entry_no and pf.loc = l.from_location_id and pf.cond = l.from_condition
    left join place pt on pt.entry_no = l.entry_no and pt.loc = l.to_location_id and pt.cond = l.to_condition
    left join public.profiles p on p.id = l.user_id
    order by l.entry_no desc
    limit greatest(least(coalesce(p_limit, 200), 1000), 0)) x), '[]'::jsonb);
end $$;

comment on function public.report_item_history(uuid, uuid, int) is
  'D60: ledger rows of one product in one shop, newest business event first (occurred_at, server_seq, id), with running before/after quantities. Read-only.';
