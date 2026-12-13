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
| `npm run test:e2e` | Browser tests on the production build (run `npm run build` first; starts `npm start` itself if not running) |
| `npx playwright test -c playwright.update.config.ts` | App-update test: stops, rebuilds and restarts the server itself. Run alone, with port 3000 free |
| `npm run db:reset` | Recreates the local database from migrations (**deletes local data**) |
| `npm run db:stop` | Stops local Supabase |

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

For a hosted project: `npx supabase link --project-ref <ref>` then `npx supabase db push`. Never edit a migration that has been applied to a hosted project; add a new one.

## 6. Backup and restore
**Local development:** `npx supabase db dump --local -f backup.sql` (schema) and `npx supabase db dump --local --data-only -f data.sql`. Restore by `npm run db:reset` then `psql` the files into the local database (`postgresql://postgres:postgres@127.0.0.1:54322/postgres`).

**Production (required before real sales — D17, not yet provisioned, needs your approval of Q9):**
1. Supabase Pro with **Point-in-Time Recovery** enabled.
2. A daily off-site dump (`supabase db dump` via a scheduled job to storage you control), kept 30 days; test-restore one monthly.
3. **Server restore procedure:** restore the project (PITR or dump), then run `select rotate_epoch('<organization id>')` as the Owner. Every device sees the new epoch at its next sync, re-sends the operations it still holds (they are idempotent, so already-present ones are answered "duplicate") and re-downloads its data. Tested locally (unit "server restore (new epoch)", DB "rotating the epoch").
4. **Laptop lost or replaced:** on the old laptop if it still works, Sync Centre → *Recovery export* (encrypted file, keep on USB). Revoke the old device in Admin → Devices ("lost" blocks it immediately). On the new laptop run setup, register, then Admin → Import with the file and passphrase; imported entries wait in Admin → Review for approval. Tested in `tests/db/recovery.test.ts`.
5. **Rehearse** both procedures and time them before go-live.

## 7. Production deployment requirements (not done — no public deployment or paid service was used)
- Hosted Supabase project (Mumbai region), Pro plan with PITR; run all migrations; set Auth site URL and redirect URLs to the app's HTTPS origin; configure an email provider for password resets.
- App host serving the Next.js production build over **HTTPS** (service workers and camera need it), with the three environment variables; the secret key only in server-side settings.
- Node 24 for the build. Run `npm run check`, `test:db` (against a staging project) and `test:e2e` before each release.
- Content-Security-Policy is set in `next.config.ts` from `NEXT_PUBLIC_SUPABASE_URL`; check it after changing domains.
- GST: keep plain bills until the registration and invoice format are confirmed (D18).

## 8. Shop laptop (before the pilot)
Disk encryption on (BitLocker needs Windows Pro; Home has "device encryption" on some hardware), a separate password-protected Windows account, automatic time sync, UPS or healthy battery, Chrome/Edge with the app installed ("Install app"), and **no "clear browsing data on exit"**. The app warns if the browser did not grant persistent storage or the clock is wrong.
