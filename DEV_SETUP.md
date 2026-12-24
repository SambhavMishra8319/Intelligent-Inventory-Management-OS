# Development Environment Setup (Windows)

Use a computer with 8 GB RAM at minimum, 16 GB preferred. Develop and run the shop with **separate browser profiles and separate Supabase projects**.

## 1. Install
1. **Git**: https://git-scm.com
2. **Node.js 24 LTS**: https://nodejs.org, then `npm install -g npm@11.21.3`. (This repository was developed on Node 22.17.1, which works; use 24 for production builds — D20.)
3. **WSL 2**: in an administrator PowerShell run `wsl --install`, then restart
4. **Docker Desktop** (check that your business qualifies for free use)
5. **VS Code**, and **Chrome** or **Edge**

## 2. First run
```powershell
git clone <your private repository> smart-shop-os
cd smart-shop-os
npm ci                          # uses the lockfile; do not run "npm install" unless changing dependencies
npx playwright install chromium # once, for browser tests
npm run db:start                # starts local Supabase in Docker (first run downloads several GB)
npx supabase status             # shows the local URL and keys
copy .env.example .env.local    # then fill in the values below
npm run db:reset                # applies all migrations to the local database
```

## 3. Environment variables (`.env.local`, never committed)
| Variable | Where it is used | Value (local) |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | browser and server | `http://127.0.0.1:54321` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | browser and server | "Publishable" key from `npx supabase status` |
| `SUPABASE_SECRET_KEY` | **server only** (`src/app/api/*`): device registration and revocation, staff accounts | "Secret" key from `npx supabase status` |

Never prefix the secret key with `NEXT_PUBLIC_`, paste it into chat or commit it. It is checked to be absent from the client bundle (CHECKLIST.md, Verification).

## 4. Commands
| Command | Does |
|---|---|
| `npm run dev` | Development server on http://localhost:3000 (service worker disabled in development) |
| `npm run build` then `npm start` | Production build and server — use this to test offline behaviour |
| `npm run check` | Type check, lint, unit tests |
| `npm run test:db` | Database tests against local Supabase (needs `db:start` and `.env.local`) |
| `npm run test:e2e` | Browser tests on the production build (run `npm run build` first). Starts its own `next start` on `E2E_PORT` (default 3000) and stops if the port is taken; `E2E_REUSE_SERVER=1` reuses a server you started — never point it at `npm run dev` (D42). With the dev server on 3000: `E2E_PORT=3100 npm run test:e2e` |
| `npx playwright test -c playwright.update.config.ts` | App-update test: stops, rebuilds and restarts the server itself on `E2E_PORT`. Run alone, with that port free |
| `npm run db:reset` | Recreates the local database from migrations (**deletes local data**) |
| `npm run db:stop` | Stops local Supabase |

Playwright empties `test-results/` at the start of every run. Copy a failed run's trace you want to keep to `test-reports-archive/` (ignored by git) before running again.

First use of the app: open http://localhost:3000/setup, sign in with an account (create one in Supabase Studio at http://127.0.0.1:54323 → Authentication, or via the API), create the business and shop, register this device and choose a PIN.

## 5. Migrations
`supabase/migrations/` (apply in order; `supabase db reset` does this):
1. `…01_foundation` — organizations, shops, memberships, roles, permissions, audit, RLS helpers
2. `…02_devices_sync` — devices, `apply_operation`, `sync_pull`, change log, epoch, conflicts, quarantine
3. `…03_admin` — user and role administration, MFA gate, review, primary device
4. `…04_locations_catalogue` — location tree, catalogue, tax categories and shop tax profile
5. `…05_inventory` — ledger, balances, batches, conditions, counts, discrepancies, reconciliation, cost tables
6. `…06_purchasing_sales_finance` — suppliers, POs, receipts, returns, invoices, sales, payments, customers, expenses
7. `…07_reports_security` — report RPCs, cost restriction, grants
8. `…08_recovery_import` — import of recovery files for review
9. `…09_device_storage_fixes` — device identities may upload product images in their organization's folder; stock-in kind check
10. `…10_reservations` — stock reservations and their history, `reservation.*` operations, reserved-stock guard on movements, sales fulfil reservations, permission `stock.reserve`
11. `…11_mfa` — two-factor rules: admin actions need a code from anyone enrolled, organization rule needs a verified session, `member_mfa_status`, `authorize_mfa_reset`
12. `…12_device_registration_cleanup` — `abandon_device_registration` (service role only): retires a device whose sign-in identity was never created (D41). Apply to an existing local database with `npx supabase migration up` (no reset)
13. `…13_report_profit_business_date` — profit report dates write-offs by when they happened (D43). Apply with `npx supabase migration up`
14. `…14_write_off_and_return_reporting` — `stock.write_off`, `stock_documents.reason_code`, period-based Top products (D47, D48)
15. `…15_business_date_time_zone` — business dates from an operation's time are dates in India (D50)
16. `…16_damaged_return_cost` — damaged customer returns keep their cost of goods and are carried at zero; pool-average carrying cost (`stock_pool_costs`), cost-aware `app.post_move` (D49). Apply with `npx supabase migration up`
17. `…17_supplier_return_recovery` — `cost.supplier_credit`, `supplier_return_credits`, `purchase_return_items.recovery`, recovery in profit and supplier dues (D51). Apply with `npx supabase migration up`
18. `…18_rls_permission_sets` — read policies check membership and permissions once per query (`app.member_orgs`, `app.perm_orgs`, `app.perm_orgs_all_shops`, `app.perm_shops`), not once per row (D54). Apply with `npx supabase migration up`
19. `…19_policy_check` — `rls_policy_check()` (service role only) lists any policy still using the per-row form (D54)
20. `…20_notifications` — in-app notifications (D57): `notifications`, `cost_notifications`, `notification_states`, `notification_settings`, the scan, `notifications_refresh` (device) and `notifications_scan` (service role), operations `notification.mark` and `notification.settings_set`. Apply with `npx supabase migration up`
21. `…21_notification_schedule` — scheduled notification scan (D59): installs pg_cron where the database offers it and schedules `notifications-scan` every 15 minutes; `app.notif_scan_locked`, `app.notifications_scheduled()`, run log `app.notification_scan_runs`, and (service role) `notifications_run_scheduled`, `notification_schedule_status`, `notification_schedule_enable`, `notification_schedule_disable`. Apply with `npx supabase migration up`
22. `…22_item_history_order` — item history in business-event order with before → after quantities (D60). Replaces `report_item_history` only (read-only; ledger untouched). Applied with `npx supabase migration up`.
23. `…23_client_errors` — browser error log (D61): table `client_errors`, read policy for `device.manage`, `report_client_errors(device, secret, errors)`. Applied with `npx supabase migration up`.

### Notification scheduling (D59): enable, monitor, recover

- **Enabled by migration 21.** Local Supabase and hosted Supabase both include pg_cron (free). If a database does not offer it, the migration only prints a notice and notifications are refreshed during device syncs alone.
- **Check it** (SQL editor or `docker exec supabase_db_smart-shop-os psql -U postgres`): `select jsonb_pretty(public.notification_schedule_status());` shows the job (schedule, active), pg_cron's last runs (`cronRuns`: status succeeded/failed), the scanner's own runs (`runs`: scopes due, scanned, failed, changed, first 50 errors), `unfinishedRuns` (started over an hour ago and never finished), `staleScopes` (shops or businesses not scanned for an hour) and `oldestScanAt`. Healthy: a run every 15 minutes, `failed` 0, `unfinishedRuns` 0, `staleScopes` near 0 (with more than about 2,000 scopes in one database the 500-per-run cap covers them in rotation, so some are older than an hour).
- **If it stopped** (no run for over 15 minutes, job missing or inactive): `select public.notification_schedule_enable();` re-creates the job (safe to repeat; a different cron expression may be passed). Nothing is lost while it was stopped: the next run recomputes current conditions, finds damage recorded in the last 7 days and makes missing daily summaries for up to 7 days.
- **Catch up one business now:** `select public.notifications_run_scheduled(now(), interval '0', 500, array['<organization id>']::uuid[]);`
- **A failing business** appears in `runs[].errors` with its message; it is retried on every run, and the other businesses are unaffected. Fix the cause, then catch it up as above.
- **Pause it:** `select public.notification_schedule_disable();` (device syncs still refresh notifications).
- Development note: the development database here holds about 1,350 test shops; the first full pass took 154 s, a 500-scope run about 10–13 s.

**Verifying migrations from an empty database without touching your local data:** copy `supabase/migrations`, `config.jsonc` and `seed.sql` into a scratch folder, change `project_id` (e.g. `smart-shop-os-verify`) and every port (543xx → 554xx), then `npx supabase start --workdir <scratch>`. That creates separate containers and volumes and applies every migration to an empty database. Point tests at it through environment variables (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` from `npx supabase status -o json --workdir <scratch>`; they override `.env.local`). Remove it with `npx supabase stop --no-backup --workdir <scratch>`, which deletes only that project's volumes. Never run `db reset` against the development project.

**Two-factor sign-in (local):** `supabase/config.jsonc` enables authenticator-app (TOTP) factors (`auth.mfa.totp`). After changing it, restart with `npx supabase stop` then `npx supabase start`. Tests generate codes with `tests/support/totp.ts` (no extra package).

For a hosted project: `npx supabase link --project-ref <ref>` then `npx supabase db push`. Never edit a migration that has been applied to a hosted project; add a new one.

## 6. Backup and restore
**Local development:** `npx supabase db dump --local -f backup.sql` (schema) and `npx supabase db dump --local --data-only -f data.sql`. Restore by `npm run db:reset` then `psql` the files into the local database (`postgresql://postgres:postgres@127.0.0.1:54322/postgres`).

**Production (required before real sales — D17, not yet provisioned, needs your approval of Q9):**
1. Supabase Pro with **Point-in-Time Recovery** enabled.
2. A daily off-site backup with `scripts/backup.ts` (free; needs Docker running and Node 24), test-restored monthly. In PowerShell, from the project folder:
   ```powershell
   $env:BACKUP_PASSPHRASE = "<long passphrase, also kept on paper>"
   $env:BACKUP_DB_URL = "<Supabase dashboard → Connect → Session pooler address>"
   $env:BACKUP_API_URL = "<project API address>"; $env:BACKUP_SECRET_KEY = "<project secret key>"   # for the photos
   node scripts/backup.ts create "E:\shop-backups"      # USB drive or a synced folder; add --local for the local stack
   node scripts/backup.ts verify "E:\shop-backups\<file>"
   ```
   The file is encrypted, read back before it counts, and older ones are thinned to the newest of each of the latest 30 days and 12 months. Product photos are encrypted too, saved once each in the `photos` folder beside the backups: always copy the whole folder. Keep one passphrase per folder. **Not included:** Supabase project settings, the notification schedule. No daily schedule is set up yet.
   **To restore:** create a new project, apply the same migrations (`npx supabase db push`), point `BACKUP_DB_URL` at it, run `node scripts/backup.ts restore <file>`. It refuses a database that already has shops or users, or other migrations, and loads everything or nothing. Then point `BACKUP_API_URL` and `BACKUP_SECRET_KEY` at the new project and run `node scripts/backup.ts restore-photos <file>`, do step 3, and turn the notification scan on again (section 5).
3. **Server restore procedure:** restore the project (PITR or dump), then run `select rotate_epoch('<organization id>')` as the Owner. Every device sees the new epoch at its next sync, re-sends the operations it still holds (they are idempotent, so already-present ones are answered "duplicate") and re-downloads its data. Tested locally (unit "server restore (new epoch)", DB "rotating the epoch").
4. **Laptop lost or replaced:** on the old laptop if it still works, Sync Centre → *Recovery export* (encrypted file, keep on USB). Revoke the old device in Admin → Devices ("lost" blocks it immediately). On the new laptop run setup, register, then Admin → Import with the file and passphrase; imported entries wait in Admin → Review for approval. Tested in `tests/db/recovery.test.ts`.
5. **Rehearse** both procedures and time them before go-live.

## 7. Production deployment requirements (not done — no public deployment or paid service was used)
- Hosted Supabase project (Mumbai region), Pro plan with PITR; run all migrations; enable Auth → Multi-factor → Authenticator app (TOTP) (D37); set Auth site URL and redirect URLs to the app's HTTPS origin; configure an email provider for password resets.
- App host serving the Next.js production build over **HTTPS** (service workers and camera need it), with the three environment variables; the secret key only in server-side settings.
- Node 24 for the build. Run `npm run check`, `test:db` (against a staging project) and `test:e2e` before each release.
- Content-Security-Policy is set in `next.config.ts` from `NEXT_PUBLIC_SUPABASE_URL`; check it after changing domains.
- GST: keep plain bills until the registration and invoice format are confirmed (D18).

## 8. Shop laptop (before the pilot)
Disk encryption on (BitLocker needs Windows Pro; Home has "device encryption" on some hardware), a separate password-protected Windows account, automatic time sync, UPS or healthy battery, Chrome/Edge with the app installed ("Install app"), and **no "clear browsing data on exit"**. The app warns if the browser did not grant persistent storage or the clock is wrong.
