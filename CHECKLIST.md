# Checklist

Ticked only when built **and** verified by a passing automated test or a check recorded here. "Built, not verified"
items are left unticked with a note. Test counts are from the run on 2026-12-13 (see "Verification" at the end).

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
- [x] Supabase local project and migrations (9 migrations, `supabase db reset` clean). Hosted development project: not created (no external accounts used)
- [ ] Sign in, invite, password reset, MFA for Owner/Admin — sign-in, staff creation by the Owner (`/admin/users`) and password reset email are built; sign-in is tested in every browser test. **MFA:** the server enforces `aal2` when the organization sets `mfa_required`, but there is **no enrolment screen** yet. Invite-by-email is replaced by the Owner creating the account (no email provider configured)
- [x] Organization and shop setup (UI, tested in every browser test)
- [x] Roles, permissions, RLS with tests (tenancy suite: isolation, anonymous, direct writes refused, device identity reads nothing, cost restriction, last owner)
- [x] Audit log (append-only, every applied operation audited — DB tests)
- [x] App shell, navigation, themes, shared components (every screen rendered without runtime or console error — smoke e2e)
- [ ] CI: lint, types, tests — `npm run check`, `test:db`, `test:e2e` exist and pass locally; **no hosted CI pipeline** (no GitHub remote/Actions configured)

## Phase 1b: Offline core
- [x] Offline reload and navigation proof (production build; every route opened offline after a full browser restart, incl. query-string ids)
- [ ] PWA install and persistent storage — manifest, icons and `navigator.storage.persist()` request built; the warning banner is shown when not granted. **Install and the grant were not exercised** (Playwright cannot install a PWA); manual check on the shop laptop
- [x] Dexie schema and upgrades (MIG-1 unit test: new Dexie version keeps pending operations)
- [x] Outbox with atomic durable saves (unit: atomic, failed save stores nothing, counters in the same transaction, survives reopen)
- [x] apply_operation, sync_pull, change log, epoch (DB sync suite)
- [x] Device identity, revocation, primary device (REV-1 DB tests; admin devices screen renders)
- [x] Cost vault mechanism (unit + browser: no plaintext cost in IndexedDB, Cache Storage, web storage or console; locked vault shows nothing)
- [x] Dexie migration recovery with pending operations (MIG-1; recovery screen and raw export)
- [x] Service worker acceptance (D15): first load online, full restart offline, every route direct, query-string reload, save and sync afterwards, update to a new build with pending work — all pass on Serwist + Turbopack
- [x] Interrupted-sync and restore-replay tests (unit: crash mid-sync, interrupted pull, new epoch; browser: lost reply after commit, browser killed mid-push)
- [x] PIN unlock, auto-lock, safe logout (PIN unit test, unlock in every browser test; 10-minute auto-lock: reopening after more than 10 minutes asks for the PIN (smoke e2e, clock moved 3 h); the idle timer inside an open page is not under test)
- [x] Sync indicator, Sync Centre, manual sync (OFF-1 steps 8–13 in the browser)
- [x] Recovery export and import (DB recovery test: export, import once, Owner approval applies it; import screen renders)
- [x] Failure-injection tests (see TESTING.md: all rows covered except disk-quota in a real browser and wrong device clock — see notes)

## Phase 2: Structure
- [x] Location types and tree (create, edit, move, archive), offline (browser: created and used offline; DB safeguards)
- [x] Explorer, search, breadcrumbs, capacity (screens render; capacity/breadcrumb logic **not separately tested**)
- [x] Safeguards and conflict rules tested (DB: no archive with stock/children, no cycles, sibling codes, no hard delete; field merge test)

## Phase 3: Products and inventory
- [x] Categories, brands, units, tax categories and shop tax profile (product form quick-add; tax profile Owner-only on the server; parity test uses tax categories)
- [x] Products, variants, barcodes, images (offline upload queue) — D5 DB test, products created in browser tests. **Image upload queue not exercised in a browser test**
- [x] Ledger, balances, posting functions
- [x] Stock in/out, transfer, adjust, damage, return (DB + browser for in/out/transfer)
- [ ] Reservations, stock count, reconciliation, history — counts, reconciliation (REC) and history are built and tested; **reservations are not implemented**
- [x] Stock conditions, sale discrepancy records, reconciliation (D6, D14, REC tests; D14 also in the browser)
- [x] Encrypted cost data
- [x] Basic suppliers, CSV import (suppliers in browser flow; CSV import screen renders, **import itself not exercised in a test**)
- [x] Conflict workflows (retry, change quantities / supersede, discard, admin review — DB and browser)
- [x] OFF-1 scenario and concurrency tests (all 13 steps in a real browser; last-unit race and parallel duplicates in DB)

## Phase 4: Smart inventory
- [x] Alerts and simple reorder (unit tests; computed on the device, so offline)
- [ ] Inventory reports with CSV — built (online reports, CSV export with formula-injection guard tested); **report numbers not reconciled to the ledger by a test**
- [ ] QR location labels and camera scan — labels page and `/scan` resolver built and render; **camera scanning needs a manual check with a real camera**

## Phase 5
- [x] 5a Purchasing (DB: order, approval limit, partial receipt, over-receipt held, invoice, payment; browser: supplier → PO → approve → receive offline, then synced)
- [x] 5b POS, sales, customers, expenses, offline numbering (DB: D14, rule breaches flagged, returns, expenses reversed; parity of tax arithmetic device ↔ server; browser: offline cash and credit sales, customer payment). **Tax invoices stay disabled (D18). Exchange is done as return + new sale. Counter trial not done**
- [x] 5c Smart reorder (formula unit-tested)
- [ ] PITR, off-site dumps, restore and laptop replacement rehearsals — **blocked: needs paid Supabase (Q9) and your hardware**. Local equivalents tested: epoch/restore replay, recovery export → replacement import
- [ ] Pilot — needs you

## Phase 6
- [ ] Reports and financial dashboard — sales, top products, item history, profit (cost + finance permission), cash flow, dues, stock value and dashboard built; **not reconciled to the ledger by a test**
- [ ] Staff activity, notifications — staff activity report built; **notifications not implemented** (alerts are in-app only)
- [x] AI query layer (design and read-only functions) — design only, see AI_QUERY_LAYER.md; no AI feature is enabled

## Verification (2026-12-13)
| Suite | Command | Result |
|---|---|---|
| Types | `npm run typecheck` | pass |
| Lint | `npm run lint` | 0 errors, 0 warnings |
| Unit | `npm test` | 37 / 37 |
| Database (local Supabase) | `npm run test:db` | 57 / 57 |
| Browser, production build | `npm run build && npm run test:e2e` | 5 / 5 (OFF-1, failure injection, cost + two tabs, business flows, smoke + clock/auto-lock) |
| App update with pending work | `npx playwright test -c playwright.update.config.ts` | 1 / 1 |
| Production build | `npm run build` | pass; 44 routes static; 99 precache entries |
| Secret exposure | secret value searched in `.next/static`, prerendered pages, git | 0 matches |
