# Checklist

Ticked only when built **and** verified by a passing automated test or a check recorded here. "Built, not verified"
items are left unticked with a note. Recovery audit and current status by area: RECOVERY_REPORT.md. Latest results: "Verification (2026-12-22)". Earlier whole-suite counts are in "Verification (2026-12-15, item history, receipt, scanning, discounts, error log; migrations 22–23)" below.

## Phase 0
- [x] Workspace inspected
- [x] Initial plan drafted
- [x] Business decisions recorded
- [x] Documents revised for offline-first
- [x] Architecture review applied
- [x] Dependency set pinned; clean install checked
- [x] Open questions answered or defaults accepted — Q2–Q8, Q10–Q13 defaults accepted under the implementation authorization (DECISIONS.md); **Q9 (paid infrastructure) still needs you**
- [ ] Final architecture approved — needs you
- [x] Development environment ready (DEV_SETUP.md) — Windows 11, Docker, Supabase CLI 3.4.0 local stack. Node 22.17.1 is installed, not the pinned 24 (D9 deviation, see DECISIONS.md)

## Phase 1a: Foundation
- [x] Project initialised from the lockfile; type check, lint and production build pass
- [x] Supabase local project and migrations (27 migrations; 24–27 were added on 2026-12-22, verified from an empty database in CI, and are **not yet applied to your development database**: run `npx supabase migration up`). On the development database, 1–11 were applied by `supabase db reset` and 12–23 with `npx supabase migration up` (never reset, to keep local data). All 23 are verified from an empty database in a separate disposable local project (same schema as development; see the latest Verification section). Hosted development project: not created (no external accounts used)
- [x] Sign in, invite, password reset, MFA for Owner/Admin — sign-in, staff creation by the Owner (`/admin/users`) and password reset email are built; sign-in is tested in every browser test. Invite-by-email is replaced by the Owner creating the account (no email provider configured, D24). **MFA (D37–D40):** enrolment screen (Settings → Two-factor sign-in: QR code, setup key on request, first code verified before it turns on, backup authenticator, removal with a fresh code), code step at online sign-in and device setup, organization rule, Owner/Admin reset of a lost authenticator. Tested: `tests/db/mfa.test.ts` (6) and `tests/e2e/mfa.spec.ts` (enrol, wrong code, nothing secret in browser storage or console, rule, code at sign-in, reset). No recovery codes: not supported by Supabase Auth (D39)
- [x] Organization and shop setup (UI, tested in every browser test)
- [x] Roles, permissions, RLS with tests (tenancy suite: isolation, anonymous, direct writes refused, device identity reads nothing, cost restriction, last owner)
- [x] Audit log (append-only, every applied operation audited — DB tests)
- [x] App shell, navigation, themes, shared components (every screen rendered without runtime or console error — smoke e2e)
- [x] CI: lint, types, tests — **passes on GitHub** (2026-12-22, run [51127930849](https://github.com/SambhavMishra8319/Intelligent-Inventory-Management-OS/actions/runs/51127930849) on e953444: all three jobs) (2026-12-15, T1): `.github/workflows/ci.yml` on Node 24 — jobs `checks` (lockfile install, lint, typecheck, unit), `database` (throwaway Supabase on the runner built from every migration, migration count checked, whole database suite) and `browser` (production build, whole browser suite, app-update test, failure traces uploaded). No repository secrets; refuses any non-local database (TESTING.md "Continuous integration"). Checked locally: workflow parses (3 jobs, `database` and `browser` after `checks`); helper scripts against the local stack (23 / 23 migrations, three settings written, keys masked, refuses to run outside Actions); clean `npm ci` from the lockfile in a scratch copy (lockfile unchanged); lint, typecheck, unit 72 / 72 with `CI=true`; 22 browser tests and the update test listed with the CI options. **Not verified:** a run on GitHub (Node 24, Linux runner, Docker image pull, run time), and an independent workflow linter (actionlint was not available). Tick after the first green run on `implementation`, with its link

## Phase 1b: Offline core
- [x] Offline reload and navigation proof (production build; every route opened offline after a full browser restart, incl. query-string ids)
- [ ] PWA install and persistent storage — manifest, icons and `navigator.storage.persist()` request built; the warning banner is shown when not granted. **Install and the grant were not exercised** (Playwright cannot install a PWA); manual check on the shop laptop
- [x] Dexie schema and upgrades (MIG-1 unit test: new Dexie version keeps pending operations)
- [x] Outbox with atomic durable saves (unit: atomic, failed save stores nothing, counters in the same transaction, survives reopen)
- [x] apply_operation, sync_pull, change log, epoch (DB sync suite)
- [x] Device identity, revocation, primary device (REV-1 DB tests; admin devices screen renders). **Registration fails safely (D41):** deadlines on every server and browser wait; a registration whose identity could not be created is retired and releases the primary role; pressing Register again reconnects the same device. Tested: `tests/db/device_registration.test.ts` (3), `tests/e2e/registration.spec.ts` (stalled device sign-in → message, button usable, one device, primary, no auth-client or IndexedDB warnings). The server-side compensation path (identity creation failing inside the route) is covered at the database level only; a reply lost *after* the route finished can still leave an unused device for the Owner to retire
- [x] Cost vault mechanism (unit + browser: no plaintext cost in IndexedDB, Cache Storage, web storage or console; locked vault shows nothing)
- [x] Dexie migration recovery with pending operations (MIG-1; recovery screen and raw export)
- [x] Service worker acceptance (D15): first load online, full restart offline, every route direct, query-string reload, save and sync afterwards, update to a new build with pending work — all pass on Serwist + Turbopack
- [x] Interrupted-sync and restore-replay tests (unit: crash mid-sync, interrupted pull, new epoch; browser: lost reply after commit, browser killed mid-push)
- [x] PIN unlock, auto-lock, safe logout (PIN unit test, unlock in every browser test; 10-minute auto-lock: reopening after more than 10 minutes asks for the PIN (smoke e2e, clock moved 3 h); the idle timer inside an open page is not under test)
- [x] Sync indicator, Sync Centre, manual sync (OFF-1 steps 8–13 in the browser)
- [x] Recovery export and import (DB recovery test; browser since Phase 2 QA: export in the Sync Centre, wrong passphrase refused, import twice on a replacement laptop, review with a note, applied once — `recovery.spec.ts`)
- [x] Failure-injection tests (see TESTING.md: all rows covered except disk-quota in a real browser and wrong device clock — see notes)

## Phase 2: Structure
- [x] Location types and tree (create, edit, move, archive), offline (browser: created and used offline; DB safeguards)
- [x] Explorer, search, breadcrumbs, capacity (screens render; capacity/breadcrumb logic **not separately tested**)
- [x] Safeguards and conflict rules tested (DB: no archive with stock/children, no cycles, sibling codes, no hard delete; field merge test)

## Phase 3: Products and inventory
- [x] Categories, brands, units, tax categories and shop tax profile (product form quick-add; tax profile Owner-only on the server; parity test uses tax categories)
- [x] Products, variants, barcodes, images (offline upload queue) — D5 DB test, products created in browser tests. **Image upload queue not exercised in a browser test**
- [x] Ledger, balances, posting functions
- [x] Stock in/out, transfer, adjust, damage, return — DB, and since Phase 2 QA all through the screens offline then synced (`inventory-workflow.spec.ts`: opening stock, transfer, adjustment, sellable → damaged, write-off, sale return to stock; ledger = balances = reconciliation run = device). Damaged or expired stock is written off through its own screen (D47)
- [x] Reservations, stock count, reconciliation, history — counts, reconciliation (REC) and history built and tested. **Reservations (D33–D36):** create, change, release, cancel, expire; physical / reserved / available shown on Stock, product and reservation screens; till blocks reserved stock and fulfils the customer's reserved order; moves that would take reserved stock are refused. Tested: `tests/db/reservations.test.ts` (15: free-stock check, four concurrent reservations, reservation vs write-off race, duplicates and lost reply, update/release/cancel, expiry, sales fulfilment and flagging, permissions, primary device, RLS, append-only history, audit), `tests/unit/reservations.test.ts` (8, incl. MIG-1 upgrade to schema 2), `tests/e2e/reservations.spec.ts` (offline create, browser restart, till rules, lost reply → one reservation, fulfilment, cancel)
- [x] Stock conditions, sale discrepancy records, reconciliation (D6, D14, REC tests; D14, stock count with a difference and discrepancy resolution (found stock) also in the browser). The screens offered `quarantine`, which the server rejects; fixed to `quarantined` with DB and browser regression tests
- [x] Supplier credit for damaged customer returns is inventory-loss recovery (D51, Q15) — no automatic credit for stock carried at zero, partial confirmed credits recorded offline (encrypted, sent with the owner's session, dependent on the return), recovery apart from revenue on the credit date, supplier owed reduced, normal returns unchanged, duplicate and resend applied once, business date in India, append-only and restricted, mixed damaged stock counted once (`supplier_recovery.test.ts` 10; `supplier-recovery.spec.ts`; unit test)
- [x] Mixed damaged stock sent back to a supplier (D53, Q16) — the pool carrying value leaves inventory and counts as a loss on each supplier-return date (partial returns too), no credit assumed, confirmed partial credits are recovery on their credit dates, offline credit synced later and sent twice applied once, stock value and profit reconcile (`tests/db/supplier_recovery.test.ts`)
- [x] Damaged customer returns do not reverse cost of goods (D49, Q14: pool average, repairs at no cost) — damaged return carried at zero, cost stays a loss on the return's day and shown separately in profit, pool-average carrying cost for mixed damaged stock moving with write-offs, transfers and repairs, refund unchanged, sellable returns unchanged, history not rewritten, duplicate resend, cost table restricted, reconciliation (`damaged_return.test.ts` 14; browser offline return → write-off → reports, `write-off-returns.spec.ts`)
- [x] Dedicated write-off of damaged and expired stock (D47) — server operation, device screen, offline then synced; damaged, expired, over-quantity, sellable refused, reason required, duplicate resend, concurrent requests, approval, valuation, profit by business date, ledger = balances (`write_off.test.ts`, `write-off-returns.spec.ts`, unit test)
- [x] Encrypted cost data
- [x] Basic suppliers, CSV import (suppliers in browser flow; CSV import through the screen with validation, offline, in `tests/e2e/csv.spec.ts` since 2026-12-14)
- [x] Conflict workflows (retry, change quantities / supersede, discard, admin review — DB and browser)
- [x] OFF-1 scenario and concurrency tests (all 13 steps in a real browser; last-unit race and parallel duplicates in DB)

## Phase 4: Smart inventory
- [x] Alerts and simple reorder (unit tests; computed on the device, so offline)
- [x] Inventory reports with CSV — stock value reconciled to the ledger and a hand-worked day (`tests/db/reconciliation.test.ts`); CSV export with formula-injection guard unit-tested; **downloads exercised in the browser** (2026-12-14, `tests/e2e/csv.spec.ts`: import template, Stock, Alerts suggested orders, Sales, Reports sales by day — files read back from disk, BOM, formula cells neutralised, report export = server report) and CSV import through the screen (validation, bad row refused, offline)
- [ ] QR location labels and camera scan — **automated (2026-12-14):** the real camera path in Chromium with a fake camera playing a QR shelf label and an EAN-13 product barcode, offline: both open the right location/product; refused permission shows its message; typed / USB-scanner fallback (barcode, location code, unknown code, unknown label); the label's own address opened directly (`tests/e2e/scan.spec.ts` 1 / 1); lookup rules unit-tested (`tests/unit/scan.test.ts` 5 / 5). **Bug found and fixed:** the camera preview never received the stream (the dialog mounts its content after the scanner started; ZXing fell back to a detached element) — on a real laptop the preview stayed black and nothing scanned; regression check in the same test. **Still needs a manual check with the shop's real camera and printed labels** (focus, light, label size)

## Phase 5
- [x] 5a Purchasing (DB: order, approval limit, partial receipt, over-receipt held, invoice, payment; browser: supplier → PO → approve → receive offline, then synced)
- [x] 5b POS, sales, customers, expenses, offline numbering (DB: D14, rule breaches flagged, returns, expenses reversed; parity of tax arithmetic device ↔ server; browser: offline cash, credit and paise sales, cash refund, customer payment, expense, partial receipts — `finance-workflow.spec.ts`). **Tax invoices stay disabled (D18). Exchange is done as return + new sale. Counter trial not done**
- [x] Counter receipt for an 80 mm thermal roll (2026-12-14): shared receipt on the sale screen and the bill (marked REPRINT), lines with discount and tax when present, cash given and change; printing puts only the receipt on an 80 mm page as long as the receipt; A4 labels unaffected. `tests/e2e/receipt.spec.ts` 1 / 1. **Not verified on a real thermal printer** (choose the printer; set its paper to 80 mm roll in Windows)
- [x] Discounts and manager approval at the counter, and staff creation, through the screens (2026-12-14, `tests/e2e/staff-discount.spec.ts` 1 / 1). **Fixed with it:** the device accepted any approver who had the discount permission, even when the discount was above that approver's own limit (the server then flagged the sale); the device now applies the server's rule to the approver (the higher of seller's and approver's limit). The device also compared a truncated percentage (20.004 % passed a 20 % limit locally but was flagged on the server); it now compares exactly as the server does
- [x] 5c Smart reorder (formula unit-tested)
- [ ] PITR, off-site dumps, restore and laptop replacement rehearsals — **blocked: needs paid Supabase (Q9) and your hardware**. Local equivalents tested: epoch/restore replay, recovery export → replacement import. Encrypted backup and restore tool built (2026-12-24, D69, `scripts/backup.ts`): file format, checks and retention unit-tested; full backup → empty database → restore → compare every table → Owner sign-in passed in CI (run [51527577574](https://github.com/SambhavMishra8319/Intelligent-Inventory-Management-OS/actions/runs/51527577574) on e7f458c), on a local Supabase stack; **not yet tried with a hosted project or on the shop laptop**. Product photos added afterwards: backed up, deleted, restored and compared byte for byte in CI (run [51537808618](https://github.com/SambhavMishra8319/Intelligent-Inventory-Management-OS/actions/runs/51537808618) on fe5bbbc)
- [ ] Pilot — needs you

## Phase 6
- [x] Reports and financial dashboard — sales by day, cash flow, top products, customer and supplier dues, stock value and profit reconcile to a hand-worked day and to the underlying rows, and do not change on resends (`tests/db/reconciliation.test.ts`); the Money day summary on the device and the Reports screen agree with the server before and after sync (`finance-workflow.spec.ts`). Returns are reported on their own date and Top products is period-based (D48, `return_reporting.test.ts`, browser with a moved clock); business dates are dates in India on device and server (D50, `business_date.test.ts`). Staff activity and item history reconcile to the operation log and the ledger (`report_ledger.test.ts`)
- [x] Staff activity — report built and reconciled to the operation log (`tests/db/report_ledger.test.ts`)
- [x] Item history in business-event order with before → after quantities (D60, migration 22; 2026-12-14): ordered by when it happened on the device, then the server's application order, then the ledger row id; shop, shelf and condition before → after replayed from the ledger; read-only (ledger untouched). `tests/db/item_history.test.ts` 9 / 9 (late Review approval, equal times, hand-worked figures for every movement type, reconciliation, attribution, resend, permissions), `tests/e2e/item-history.spec.ts` 1 / 1 (offline entries synced after a second laptop's later deliveries); whole database suite afterwards 167 / 167 (21 files)
- [x] Browser error log without an outside service (D61, migration 23; 2026-12-14): errors caught on the device (also offline), sent with the sync, kept per device, error and day with a count, shown to Owner/Admin in Admin → Devices → App errors. `tests/db/client_errors.test.ts` 5 / 5, `tests/unit/client-errors.test.ts` 5 / 5, `tests/e2e/client-errors.spec.ts` 1 / 1. **Not covered:** uptime monitoring of the hosted app (production gate)
- [x] Notifications, in-app only (D57, D58; migration 20; 2026-12-14). All twelve kinds (out of stock, low stock, reorder suggestion, overdue purchase order, supplier payment due, overdue customer credit, damaged/expired/written-off stock, open discrepancy, order waiting for approval, refused operation, device not syncing, owner's daily summary) raised by the server during each device's sync, deduplicated, resolved and re-raised as new episodes; recipients by role; amounts only for financial audiences; supplier money only on the cost channel; read/unread/dismiss and per-shop settings offline through the outbox; readable offline after sync; never changes a record. Evidence: database 8/8 (`tests/db/notifications.test.ts`), unit (`tests/unit/notify.test.ts`, sync and upgrade tests in `offline.test.ts` / `reservations.test.ts`), browser 1/1 (`tests/e2e/notifications.spec.ts`), and the whole suites below. Not built: notifications outside the app (by your decision). D58 confirmed by you as proposed
- [x] Scheduled notification scan inside the database (D59, migration 21): pg_cron every 15 minutes, same scan as device sync, one lock per organization, bounded runs, run log, status and repair functions; evidence in "Verification (2026-12-14, scheduled notification scan; migration 21)"
- [x] AI query layer (design and read-only functions) — design only, see AI_QUERY_LAYER.md; no AI feature is enabled

## Verification (2026-12-22, recovery; migrations 24–27, D62–D68)
| Check | Where | Result |
|---|---|---|
| Lint, types, unit; database from empty; build, browser and app-update tests | GitHub Actions, run [51127930849](https://github.com/SambhavMishra8319/Intelligent-Inventory-Management-OS/actions/runs/51127930849) on e953444 | all three jobs passed |
| After that run (D68, long lists): unit, types, lint, build | development computer | 96 / 96; clean; clean; passes |
| D68 included: the same three jobs | GitHub Actions, run [51133417048](https://github.com/SambhavMishra8319/Intelligent-Inventory-Management-OS/actions/runs/51133417048) on eec37c4 | all three jobs passed |
| Speed with 2,000 products and 5,000 bills; 501 waiting operations | development computer | see TESTING.md, "Performance" |

## Verification (2026-12-15, item history, receipt, scanning, discounts, error log; migrations 22–23)

| Check | Result |
|---|---|
| Database, whole suite, development | runs 16 and 17: 172 / 172 in 22 files, 0 skipped |
| Database, whole suite, disposable (23 migrations; 22 and 23 applied with `migration up`) | first run: 161 passed, 11 skipped, 1 file failed: `damaged_return` setup got `AuthRetryableFetchError: fetch failed` creating a test user right after the stack started (a network error, not an assertion). Not counted. After restarting and waiting for the sign-in service: runs 7 and 8 both 172 / 172, 0 skipped |
| Schema parity, disposable vs development | identical: functions (179), columns (807), policies (72), function grants (248), table grants (1,548) |
| Browser, whole suite | 22 / 22, 0 skipped (14.4 min); update test 1 / 1 |
| Unit; typecheck; lint | 72 / 72 (7 files); pass; 0 |
| Skip markers in tests | none |
| Normal build afterwards | pass; bundle holds `http://127.0.0.1:54321`, no Wi-Fi address; `.env.local` unchanged |
| Defects found and fixed during this work | camera preview stayed black (scanner started before the dialog's video element existed); approver's own discount limit not checked on the device; discount limit compared with rounding instead of exactly |
| Still needs real hardware or people | 80 mm receipt on a real thermal printer; QR / barcode scan with a real camera; counter trial |

## Verification (2026-12-14, scheduled notification scan; migration 21)

| Check | Result |
|---|---|
| Scheduling tests | `tests/db/notification_schedule.test.ts` 9 / 9: same result as device sync, repeat-safe, throttle, concurrent scans once, repeated resolve/re-raise under concurrency, missed runs, scheduled resolution, failing business isolated and recovered, read-only, job/status/repair/permissions |
| Defect found and fixed by these tests | **Deadlock** between a device refresh (shop lock, then organization lock) and a scheduled run (other order), seen once in the whole suite (`notifications_refresh: deadlock detected`). Fixed with one lock per organization and organization-ordered runs; the concurrency test then passed 5 / 5 alone and in every later full run, and the new 4-round test passes |
| pg_cron running on its own in the development database | succeeded at 14:00 (500 scopes, 9.4 s, 0 failed) and 14:15 (500 scopes, 11.5 s, 0 failed, during the browser suite). First full pass over all 2,673 scopes (run by hand, same procedure): 154 s, 0 failed |
| Database, whole suite, development | runs 13 and 14: 158 / 158 in 20 files, 0 skipped |
| Database, whole suite, disposable (21 migrations; job installed there too) | 158 / 158; functions (178), columns (790), policies (71), grants (246) identical to development |
| Browser, whole suite | 17 / 17, 0 skipped (10.3 min); update test 1 / 1 |
| Unit; typecheck; lint | 62 / 62; pass; 0 |
| Skip markers in tests | none |
| Normal build afterwards | pass; bundle holds `http://127.0.0.1:54321`, no Wi-Fi address; `.env.local` unchanged; port 3100 free |

## Verification (2026-12-14, after notifications; migration 20)

All through Docker's forwarder (Wi-Fi address 192.168.232.28; the computer had moved networks), app built with that address for the browser runs, then rebuilt normally.

| Check | Result |
|---|---|
| Database, whole suite, development database | 149 / 149 in 19 files, 0 skipped (141 earlier + 8 notification tests) |
| Database, whole suite, disposable database (all 20 migrations; 1–19 from empty earlier, 20 applied on top) | 149 / 149, 0 skipped. Schema identical to development: functions (168), columns (781), policies (71), function grants (232), notification kinds, pull entities — equal hashes |
| Browser, whole suite | 17 / 17 in one run, 0 skipped, 9.4 min |
| App update with pending work (device database 2 → 3) | 1 / 1 |
| Unit | 62 / 62 |
| Typecheck, lint | pass, 0 problems |
| Skip markers in tests (`.skip`, `.only`, `.todo`, `fixme`, `skipIf`, `runIf`) | none |
| Normal build afterwards | pass, 111 precache entries; bundle holds `http://127.0.0.1:54321` (`.env.local`), no Wi-Fi address; `.env.local` unchanged; port 3100 free |

## Verification and stabilization (2026-12-14, after D53; migrations 18–19)
Skipped tests are counted as not verified. "Network fault" = the request was lost in the Windows → WSL2 relay (see Outstanding).

**Whole database suite, development database** (`npm run test:db` unless noted):
| Run | Route | Passed | Failed | Skipped | Cause of failures / skips |
|---|---|---|---|---|---|
| 1 | 127.0.0.1 (wslrelay), normal command | 125 | 0 | 12 | `tenancy.test.ts` setup: the sign-up request never reached the auth service (no `tenA` user created); reset after 30.1 s; all 12 tests of the file skipped — network fault |
| 2 | Docker forwarder, diagnostics on | 137 | 0 | 0 | — |
| 3 | 127.0.0.1 (wslrelay), normal command | 137 | 0 | 0 | — |
| 4 | Docker forwarder, diagnostics on | 137 | 0 | 0 | — |
| 5 (after adding `report_ledger`, 141 tests) | 127.0.0.1 (wslrelay), normal command | 137 | 1 | 3 | No assertion failure. `rls_performance.test.ts` setup: sign-in request lost, reset after 30 s — network fault, 3 tests skipped (not verified in this run). Then the computer went to sleep (Windows log: sleep 07:31:16 UTC, resume 07:43:24 UTC); the policy-check test hung across it and timed out |
| 6 (141 tests) | 127.0.0.1 (wslrelay), normal command | 141 | 0 | 0 | — (62 s) |
| `tenancy.test.ts` alone | both routes | 12 | 0 | 0 | — |
| Affected files rerun through Docker's forwarder (Wi-Fi address 10.20.106.29, your choice): `tenancy`, `mfa`, `device_registration`, `rls_performance` | Docker forwarder | 26 | 0 | 0 | — |
| 7 (141 tests) | Docker forwarder via Wi-Fi address, whole suite | 141 | 0 | 0 | — (98 s) |
| 8 | Docker forwarder via Wi-Fi address, whole suite | 141 | 0 | 0 | — (109 s) |
| 9 | Docker forwarder via Wi-Fi address, whole suite | 141 | 0 | 0 | — (109 s) |
| 10 | Docker forwarder via Wi-Fi address, whole suite | 141 | 0 | 0 | — (116 s) |

**Whole database suite, disposable clean database** (separate project `smart-shop-os-verify`, all 19 migrations applied to an empty database; your development database was not touched: 863 organizations before and after):
| Run | Passed | Failed | Skipped | Cause |
|---|---|---|---|---|
| 1 (137 tests) | 137 | 0 | 0 | — |
| 2 (137 tests, per-file detail) | 137 | 0 | 0 | — |
| 3 (141 tests) | 140 | 1 | 0 | `inventory.test.ts` "races on the last unit": request lost for 30.15 s; the clean gateway received nothing for exactly 30 s — network fault (the clean stack is also reached through wslrelay) |

**Clean build vs development database:** schema dump of `public` and `app` identical except line endings inside one function body (`report_top_products`: CRLF in the development database, from when migration 14 was applied; LF from the file today; same SQL); all 69 policies identical; all function grants identical.

| Other suites | Command | Result |
|---|---|---|
| Types, lint | `npm run typecheck`, `npm run lint` | pass; 0 errors, 0 warnings |
| Unit | `npm test` | 50 / 50; after the CSV/settings fixes 52 / 52 (typecheck and lint pass) |
| Production build | `npm run build` | pass; 109 precache entries (also built with the Wi-Fi address for the browser runs) |
| Browser, production build | `E2E_PORT=3100 npx playwright test` | 13 passed, 2 failed: `business.spec.ts` and `cost-tabs.spec.ts` failed in setup (`createOwner`) with `fetch failed` after 30 s; neither user was created (the request never reached the auth service) — network fault. Rerun of those two: 2 / 2. Counted as **not verified in the full run** |
| Browser, affected specs through Docker's forwarder (`business`, `cost-tabs`, `mfa`, `registration`) | test runner requests via the Wi-Fi address; app pages still use 127.0.0.1 from the build | 4 / 4 |
| Browser, full suite, app built with the Wi-Fi address (pages and runner through Docker's forwarder) | 15 specs before the CSV test | 15 / 15, 0 skipped. Connection samples every 5 s: test pages (`chrome-headless-shell`) and runner (`node`) connected only to 10.20.106.29:54321; the only 127.0.0.1 connections were your editor's browser |
| Browser, CSV spec (new) | `csv.spec.ts` | 1 / 1 after two fixes (it failed on the old code: "1 of 3 rows ready"; no offline alert) |
| Browser, full suite after the fixes (16 specs) | interrupted | 11 passed, 0 failed, **5 not run**: Claude Code stopped the run because the computer was critically low on memory (258 MB free of 8 GB). Not run: `smoke`, `supplier-recovery`, `write-off-returns` ×3. Their last full run (before the importer/settings fix) passed. Not counted as verified |
| Browser, the 5 interrupted tests, first rerun | build still carried the old Wi-Fi address (10.20.106.29); the computer had moved to 192.168.232.28 | 0 passed, **5 failed**: every page sign-in waited on the unreachable old address (setup stopped at "Business name"). Environment fault, not a product failure; not counted as passed |
| Browser, the 5 interrupted tests, after rebuilding with the current address | `smoke`, `supplier-recovery`, `write-off-returns` ×3 | **5 / 5**, 0 skipped. With the 11 that passed before the interruption: all 16 specs passed after the fixes (in two parts) |
| Normal build afterwards | `npm run build` with `.env.local` only (no override in the environment) | pass, 109 precache entries; the bundle holds `http://127.0.0.1:54321` (the `.env.local` value) and neither Wi-Fi address; `.env.local` unchanged |
| App update with pending work | `E2E_PORT=3100 npx playwright test -c playwright.update.config.ts` | 1 / 1 |
| Secret exposure | key value searched in `.next/static`, `.next/server/app`, `src`, `tests`, `supabase`, `public`, root files | 0 matches outside `supabase/.temp/start-secrets` (the Supabase CLI's own git-ignored runtime file; never committed) |

**Financial reconciliation, approved rules D47–D53** (all within the runs above; passing in clean runs 1–3 and development runs 2–5):
| Rule | Tests |
|---|---|
| D47 write-off of damaged/expired stock | `write_off.test.ts` (9); browser `write-off-returns.spec.ts` |
| D48 Top products by return date | `return_reporting.test.ts` (6) |
| D49 damaged customer returns carried at zero | `damaged_return.test.ts` (14); browser `write-off-returns.spec.ts` |
| D50 business dates in India | `business_date.test.ts` (3) and the date checks in D49/D51 tests |
| D51 supplier credit as inventory-loss recovery | `supplier_recovery.test.ts` (11, worked example net ₹85); browser `supplier-recovery.spec.ts` |
| D52 cost summaries carry no amounts | `tests/unit/offline.test.ts` |
| D53 mixed damaged stock: loss on the supplier-return date | `supplier_recovery.test.ts` (2 mixed-stock tests, net ₹30 and ₹25) |
| Reports reconcile to the ledger (Phase 6 exit test) | `reconciliation.test.ts` (8: sales by day, cash flow, top products, dues, stock value, profit, duplicates); new `report_ledger.test.ts` (4: item history = ledger rows and replays to balances; staff activity = operation log by India date; permissions) |

## Verification (2026-12-14, after Q16 / D53)
| Suite | Command | Result |
|---|---|---|
| Types, lint | `npm run typecheck`, `npm run lint` | pass; 0 errors, 0 warnings |
| Unit | `npm test` | 50 / 50 |
| Financial reconciliation | the six files listed below | 51 / 51 (+1 D53 mixed-stock test) |
| Database, whole suite at once | `npm run test:db` | **Not clean: 128 / 132.** `tenancy.test.ts` passed this time. In `supplier_recovery.test.ts`, one of three simultaneous resends of a credit failed with `fetch failed` after 30 s, and the three tests after it that depend on that credit failed with it. Gateway and database logs show the other two requests answered in the same second; the third never reached the API gateway (no gateway entry, no database error, lock or timeout). This points to the local Docker port relay, not the server, but it is unresolved |
| Migrations on an empty database | not run | `db:reset` is not allowed here; the 17 migrations were applied one by one to the existing local data |

## Verification (2026-12-14, business rules D47–D51; D49 after Q14, D51 after Q15)
| Suite | Command | Result |
|---|---|---|
| Types | `npm run typecheck` | pass |
| Lint | `npm run lint` | 0 errors, 0 warnings |
| Unit | `npm test` | 50 / 50 (4 files; +1 write-off, +1 business date, +1 supplier credit encrypted / D52) |
| Database, each file on its own | `npx vitest run --project db <file>` for all 16 files | 130 / 131. Every file passes except one test in `tenancy.test.ts`: reading `audit_logs` as a shop owner hits the 8 s statement timeout (Postgres 57014). The table holds about 11,000 rows from all of today's test organizations, and its policy calls `app.has_perm` for every row. This predates this work and is not changed by it (see open items) |
| Database, whole suite at once | `npm run test:db` | Not clean in the final state. Runs gave 130/131 (the `audit_logs` timeout) and 127/131, where three simultaneous resends in `supplier_recovery` got `fetch failed` (a dropped connection, no server error) and three later tests depended on that credit. An earlier `write_off` resend test failed the same way once. The local sign-in service also logged rate-limit responses (22–86 per run) during back-to-back runs, failing setup in files that pass alone |
| Financial reconciliation | `npx vitest run --project db tests/db/reconciliation.test.ts tests/db/write_off.test.ts tests/db/return_reporting.test.ts tests/db/business_date.test.ts tests/db/damaged_return.test.ts tests/db/supplier_recovery.test.ts` | 50 / 50 |
| Browser, production build | `npm run build && E2E_PORT=3100 npm run test:e2e` | 13 / 15 in the last full run; the 2 failures (`failures.spec.ts`, `mfa.spec.ts`) timed out at device registration during setup ("The operation was aborted due to timeout"), with 31 sign-in rate-limit responses logged. Rerun: 2 / 2. New: `supplier-recovery.spec.ts` 1 / 1; `write-off-returns.spec.ts` 3 / 3. The previous full run (before D51) was 14 / 14 |
| App update with pending work | `E2E_PORT=3100 npx playwright test -c playwright.update.config.ts` | 1 / 1 |
| Production build | `npm run build` | pass; 109 precache entries |
| Secret exposure | secret value searched in `.next/static`, `.next/server/app`, tracked and new files | 0 matches |
| Regression checks | new tests run against the old code | old Top products: 2 of 6 return-date tests failed; old date handling: 3 of 3 business-date tests failed; the D52 unit test fails on the old supplier-payment summary. D49 and D51 tests were written for the new rules (the old schema has no columns or tables for them) |
| Existing tests changed | `tests/db/reconciliation.test.ts`; `tests/db/tenancy.test.ts` | the exact profit shape gained `damagedReturns: 0` and `inventoryRecovery: 0` (every value unchanged); the isolation check now also covers `stock_pool_costs` and `supplier_return_credits` |

## Verification (2026-12-13, Phase 2 business-workflow QA)
| Suite | Command | Result |
|---|---|---|
| Types | `npm run typecheck` | pass |
| Lint | `npm run lint` | 0 errors, 0 warnings |
| Unit | `npm test` | 47 / 47 (4 files; +2 provisional-row tests) |
| Database (local Supabase) | `npm run test:db` | 89 / 89 (11 files; +8 `reconciliation`) |
| Browser, production build | `npm run build && E2E_PORT=3100 npm run test:e2e` | 11 / 11 (new: inventory-workflow, finance-workflow, recovery) |
| App update with pending work | `E2E_PORT=3100 npx playwright test -c playwright.update.config.ts` | 1 / 1 |
| Production build | `npm run build` | pass; 107 precache entries |
| Secret exposure | secret value searched in `.next/static`, `.next/server/app`, git-tracked files | 0 matches |
| Regression checks | each new test run against the unfixed code | sync-engine unit test, profit write-off date, double-click payment, day summary before/after sync, review approval: all failed before the fix |
| UI audit | 33 screens at 1360 px and 390 px with data: unnamed controls/buttons, missing alt, duplicate ids, phone overflow, console errors; phone screenshots reviewed | no findings |

Port 3100 was used because a `next dev` server was running on 3000.

## Screens and features still not verified in the browser
- Tested in the browser since 2026-12-22 (CI): batches and expiry (`batches.spec.ts`); supplier bills, payments, alerts and product photos (`supplier-bills.spec.ts`); reconciliation, shops, roles and device removal (`administration.spec.ts`)
- Purchase returns: only the return of damaged goods is tested in the browser (`supplier-recovery.spec.ts`); the other cases in the database
- Reservations from the reservation screens beyond the existing spec; camera scan with a physical camera and printed labels (the camera path is tested with Chromium's fake camera)
- Staff activity report: render only (item history tested in the browser since D60)
- PWA install and persistent-storage grant (not possible in Playwright)

## Outstanding bugs, gaps and production blockers
Fixed on 2026-12-22, from the browser-test failures in CI runs 49467689878 and 49565434022: screens did not open and the saved message was lost when the server could not be reached (D62; `tests/unit/navigate.test.ts`, `tests/e2e/offline-nav.spec.ts`); typing just after a new category was saved dropped the category (`tests/e2e/form-race.spec.ts`). Checked in Chromium on a production build with a seeded device; the browser suite has since passed in CI.
Also fixed on 2026-12-22: an untouched product form no longer shows "Product name is required." (`tests/e2e/supplier-bills.spec.ts`). Found by trying the unverified batch and supplier-bill screens (D63): duplicate batch numbers, batch stock not lowered by an offline sale, sellable instead of damaged quantities in the batch list, silently dropped invoice, unsynced bills missing from "Owed", last cost winning over several lines (`tests/unit/batches.test.ts`; `tests/e2e/batches.spec.ts`). Expiry dates are now required for new batches of expiry-tracked products, on the device and the server, and can be corrected on the product page (D64, migration 24; unit and database tests; browser test in CI). Apply migrations 24–27 before releasing the app.
Built on 2026-12-14 after your answer to Q14: D49 (migration 16); after your answer to Q15: D51 (migration 17). Confirmed after your answer to Q16: D53 (mixed damaged stock; no code change, new database test).
Fixed on 2026-12-14 during stabilization, found by the new CSV browser test (each with a regression test that fails on the old code):
- CSV import refused `0` in `min_stock`, `reorder_qty` and `opening_qty` ("is not a number"): it used the movement parser, which rejects zero. The database and the product form accept 0 ("none"). New `parseQtyOrZero` for these fields only (`tests/unit/lib.test.ts`, `tests/e2e/csv.spec.ts`).
- Stock settings of an imported product were not written on the device, so offline low-stock alerts and reorder suggestions ignored the imported minimum until the next sync. And the server stores settings under its own id, so the product form's device copy stayed next to the server's row after sync (two rows for one product). `productCreate` now writes the device row itself; `shop_variant_settings` is handled like barcodes and payments (`SERVER_ID_STORES`): the device copy is replaced by the server's row once synced (D56; `tests/unit/offline.test.ts`, `tests/e2e/csv.spec.ts`).
Fixed on 2026-12-14 with D51 (regression unit test): the supplier payment's amount was stored unencrypted in the outbox summary (D52). Money → Supplier bills now also subtracts supplier returns and confirmed credits from "Owed", as the server's dues report does.
Fixed on 2026-12-14 (each with a regression test): stock condition `quarantine` offered by the screens; business dates taken as UTC dates between 00:00 and 05:30 in India (Sales list default, expense reversal, undated expense / supplier payment / tax-rate start, device tax-rate date) (D50).
Fixed in Phase 2 QA (each with a regression test): double-click recorded a customer payment twice (D45); device day summary missed unsynced refunds, listed credit as money received and counted sale payments twice after sync (D44); profit put an offline write-off on the sync day (D43); review Approve enabled without the note the server requires (D46); stock-count lines of the same product in two conditions shared one accessible name.

Open (not fixed — need a decision or are new features):
- **Test-environment network fault (worked around for tests; not fixed in Windows):** about one request in a few thousand from Windows to the local Supabase on `127.0.0.1` is lost in `wslrelay` (the WSL2 localhost relay, which owns 127.0.0.1:54321 and 127.0.0.1:55421; Docker's own forwarder `com.docker.backend` listens on all other addresses). The client gets `ECONNRESET` after exactly 30 s; the gateway logs the request late or never, and the database shows no activity in between. Reproduced without the app: 300 short-lived processes × 5 requests to a gateway-only address — 1 loss through 127.0.0.1, 0 through Docker's forwarder; the gateway logged 2,999 of 3,000. Seen 8 times today, always through wslrelay; 0 in 4 runs through Docker's forwarder. It causes the setup failures and skips above. Your decision (2026-12-14): tests use Docker's forwarder through the Wi-Fi address; `.wslconfig`, WSL and Docker unchanged. Set `NEXT_PUBLIC_SUPABASE_URL=http://<Wi-Fi IPv4>:54321` in the environment of the test command only (it overrides `.env.local`; keys unchanged). The address comes from DHCP and can change. App pages built for the browser tests still call 127.0.0.1. Production uses hosted Supabase, not this relay.
- **Production gate, verification:** migrations verified from an empty database (disposable project) and identical to the development schema. Since tests send their requests through Docker's own forwarder (not the `wslrelay` path that loses about one request in a few thousand), the whole suites have passed in every run (see Verification sections). The `wslrelay` fault is a property of this Windows machine, not of the app; it is not fixed. **Not production-ready**: PITR, off-site dumps, restore and laptop-replacement rehearsals, GST confirmation and the pilot are still open.
- **Fixed 2026-12-14 (migrations 18, 19; D54):** read policies ran the permission function for every row scanned (`audit_logs` 8.5 s, `sync_operations` 5.2 s, `role_permissions` 1.7 s for one owner); they now evaluate permission sets once per query (0.1 s). Same rules: `tests/db/rls_performance.test.ts` (shop-scoped roles, disabled members, restricted rows, other organizations, 10,000-row timing, `rls_policy_check()` empty); `tenancy.test.ts` passes again. Storage image policies (`storage.objects`) still use the per-row form; few rows, not changed.
- **D51, device:** a return to the supplier shows under "supplier credit" only after it has synced (the server decides which lines were carried at zero).
- **D49 edge, documented:** new stock received directly as damaged/expired into a pool that holds zero-value returns joins at the pool's cost; when the purchase cost is entered later, that pool is not re-valued (the shop average is).
- **Lost reply after a completed registration** leaves an unused device (D41) — Owner retires it in Settings → Devices.
- **Full page loads ask for the Owner's password again** on online screens (by design, D7); in-app navigation keeps it. Mention in staff training.
- Environment: intermittent stall of local requests to Supabase seen once; Node 22 instead of the pinned 24.
- Blockers: hosted Supabase with PITR and off-site dumps (Q9, paid), restore and laptop-replacement rehearsals, TOTP in the hosted project (D37), GST/tax-invoice confirmation (D18), counter trial and pilot, final architecture approval.
