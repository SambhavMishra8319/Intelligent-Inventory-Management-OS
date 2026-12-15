-- Business dates from an operation's time use the shop's time zone (Asia/Kolkata), as the reports do (DATABASE_SCHEMA;
-- D50). Casting the device's ISO time straight to date took the UTC date, so work done between 00:00 and 05:30 in India
-- was dated the previous day: an expense reversal always, and an expense, supplier payment or tax-rate change when the
-- device sent no date. Only that expression changes in these four handlers; existing rows are not rewritten.

create function app.business_date(p_at timestamptz) returns date
language sql stable set search_path = '' as $$ select (p_at at time zone 'Asia/Kolkata')::date $$;
revoke execute on function app.business_date(timestamptz) from public, anon, authenticated;

create or replace function app.op_tax_category_upsert(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_id uuid := app.req_uuid(v_p, 'id');
        v_rate numeric; v_from date; v_rid uuid;
begin
  perform app.upsert_entity(p_ctx, 'tax_categories', array['name','hsn_code','archived_at']);
  if v_p ? 'rate' then
    v_rate := (v_p->>'rate')::numeric;
    if v_rate < 0 or v_rate > 100 or v_rate <> round(v_rate, 2) then perform app.fail('rejected:invalid_payload', 'Invalid rate'); end if;
    v_from := coalesce((v_p->>'validFrom')::date, app.business_date((p_ctx->>'occurredAt')::timestamptz));
    update public.tax_rates set valid_to = v_from - 1
     where tax_category_id = v_id and valid_to is null and valid_from < v_from;
    -- a rate not yet in force is replaced (sales keep their own snapshot of the rate charged)
    for v_rid in delete from public.tax_rates where tax_category_id = v_id and valid_from >= v_from returning id loop
      perform app.log_change(v_org, null, 'tax_rates', v_rid, 'delete');
    end loop;
    insert into public.tax_rates (organization_id, tax_category_id, rate, valid_from)
    values (v_org, v_id, v_rate, v_from) returning id into v_rid;
    for v_rid in select id from public.tax_rates where tax_category_id = v_id loop
      perform app.log_change(v_org, null, 'tax_rates', v_rid);
    end loop;
  end if;
  return '{}'::jsonb;
end $$;

create or replace function app.op_cost_supplier_payment(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id'); a jsonb; v_amount numeric; v_alloc numeric := 0;
begin
  perform app.check_ref('suppliers', v_org, app.req_uuid(v_p, 'supplierId'), 'Supplier');
  v_amount := app.req_money(v_p, 'amount', false);
  begin
    insert into public.supplier_payments (id, organization_id, shop_id, supplier_id, amount, method, reference, paid_at, op_id, created_by)
    values (v_id, v_org, v_shop, (v_p->>'supplierId')::uuid, v_amount, v_p->>'method', v_p->>'reference',
            coalesce((v_p->>'paidAt')::date, app.business_date((p_ctx->>'occurredAt')::timestamptz)), (p_ctx->>'opId')::uuid, (p_ctx->>'actor')::uuid);
  exception when check_violation then perform app.fail('rejected:invalid_payload', 'Invalid payment method');
  end;
  for a in select jsonb_array_elements(coalesce(v_p->'allocations', '[]'::jsonb)) loop
    if not exists (select 1 from public.purchase_invoices where id = app.req_uuid(a, 'invoiceId')
                   and supplier_id = (v_p->>'supplierId')::uuid) then
      perform app.fail('rejected:invalid_reference', 'Invoice of another supplier'); end if;
    v_alloc := v_alloc + app.req_money(a, 'amount', false);
    insert into public.supplier_payment_allocations (organization_id, shop_id, payment_id, invoice_id, amount)
    values (v_org, v_shop, v_id, (a->>'invoiceId')::uuid, (a->>'amount')::numeric);
  end loop;
  if v_alloc > v_amount then perform app.fail('rejected:invalid_amount', 'Allocations exceed the payment'); end if;
  perform app.log_change(v_org, v_shop, 'supplier_payments', v_id);
  return '{}'::jsonb;
end $$;

create or replace function app.op_expense_create(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_shop uuid := (p_ctx->>'shopId')::uuid;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  perform app.check_ref('expense_categories', v_org, app.req_uuid(v_p, 'categoryId'), 'Expense category');
  begin
    insert into public.expenses (id, organization_id, shop_id, category_id, amount, paid_via, expense_date, payee, note, created_by, op_id)
    values (v_id, v_org, v_shop, (v_p->>'categoryId')::uuid, app.req_money(v_p, 'amount', false), v_p->>'paidVia',
            coalesce((v_p->>'expenseDate')::date, app.business_date((p_ctx->>'occurredAt')::timestamptz)), v_p->>'payee', v_p->>'note',
            (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  exception when check_violation then perform app.fail('rejected:invalid_payload', 'Invalid payment method');
            when unique_violation then perform app.fail('conflict:duplicate', 'Expense exists');
  end;
  perform app.log_change(v_org, v_shop, 'expenses', v_id);
  return '{}'::jsonb;
end $$;

create or replace function app.op_expense_reverse(p_ctx jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_p jsonb := p_ctx->'payload'; v_org uuid := (p_ctx->>'orgId')::uuid; v_e public.expenses%rowtype;
        v_id uuid := app.req_uuid(v_p, 'id');
begin
  select * into v_e from public.expenses where id = app.req_uuid(v_p, 'reversalOf') and organization_id = v_org;
  if not found or v_e.reversal_of is not null then perform app.fail('conflict:invalid_reference', 'Expense not found'); end if;
  begin
    insert into public.expenses (id, organization_id, shop_id, category_id, amount, paid_via, expense_date, payee, note,
                                 reversal_of, created_by, op_id)
    values (v_id, v_org, v_e.shop_id, v_e.category_id, -v_e.amount, v_e.paid_via, app.business_date((p_ctx->>'occurredAt')::timestamptz), v_e.payee,
            app.req_text(v_p, 'reason', 300), v_e.id, (p_ctx->>'actor')::uuid, (p_ctx->>'opId')::uuid);
  exception when unique_violation then perform app.fail('conflict:already_reversed', 'This expense was already reversed');
  end;
  perform app.log_change(v_org, v_e.shop_id, 'expenses', v_id);
  return '{}'::jsonb;
end $$;
