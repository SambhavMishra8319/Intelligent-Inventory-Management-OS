-- Migration 19: a check that read policies use the once-per-query permission sets (migration 18).
-- Lists every policy in public that still calls app.is_member / app.has_perm / app.user_has_perm per row.
-- Service role only (tests and operations checks); no data is returned, only table and policy names.
create function public.rls_policy_check() returns table (table_name text, policy_name text)
language sql stable security definer set search_path = '' as $$
  select p.tablename::text, p.policyname::text from pg_catalog.pg_policies p
  where p.schemaname = 'public'
    and (coalesce(p.qual, '') ~ 'app\.(is_member|has_perm|user_has_perm)\('
         or coalesce(p.with_check, '') ~ 'app\.(is_member|has_perm|user_has_perm)\(')
  order by 1, 2;
$$;
revoke all on function public.rls_policy_check() from public, anon, authenticated;
grant execute on function public.rls_policy_check() to service_role;
