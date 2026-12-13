# Checklist

Ticked only when built **and** verified.

## Phase 0
- [x] Workspace inspected
- [x] Initial plan drafted
- [x] Business decisions recorded
- [x] Documents revised for offline-first
- [x] Architecture review applied
- [x] Dependency set pinned; clean install checked
- [ ] Open questions answered or defaults accepted
- [ ] Final architecture approved
- [ ] Development environment ready (DEV_SETUP.md)

## Phase 1a: Foundation
- [ ] Project initialised from the lockfile; type check, lint and production build pass
- [ ] Supabase local and development project, migrations, seed
- [ ] Sign in, invite, password reset, MFA for Owner/Admin
- [ ] Organization and shop setup
- [ ] Roles, permissions, RLS with tests
- [ ] Audit log
- [ ] App shell, navigation, themes, shared components
- [ ] CI: lint, types, tests

## Phase 1b: Offline core
- [ ] Offline reload and navigation proof
- [ ] PWA install and persistent storage
- [ ] Dexie schema and upgrades
- [ ] Outbox with atomic durable saves
- [ ] apply_operation, sync_pull, change log, epoch
- [ ] Device identity, revocation, primary device
- [ ] Cost vault mechanism
- [ ] Dexie migration recovery with pending operations
- [ ] Service worker acceptance (D15)
- [ ] Interrupted-sync and restore-replay tests
- [ ] PIN unlock, auto-lock, safe logout
- [ ] Sync indicator, Sync Centre, manual sync
- [ ] Recovery export and import
- [ ] Failure-injection tests

## Phase 2: Structure
- [ ] Location types and tree (create, edit, move, archive), offline
- [ ] Explorer, search, breadcrumbs, capacity
- [ ] Safeguards and conflict rules tested

## Phase 3: Products and inventory
- [ ] Categories, brands, units, tax categories and shop tax profile
- [ ] Products, variants, barcodes, images (offline upload queue)
- [ ] Ledger, balances, posting functions
- [ ] Stock in/out, transfer, adjust, damage, return
- [ ] Reservations, stock count, reconciliation, history
- [ ] Stock conditions, sale discrepancy records, reconciliation
- [ ] Encrypted cost data
- [ ] Basic suppliers, CSV import
- [ ] Conflict workflows
- [ ] OFF-1 scenario and concurrency tests

## Phase 4: Smart inventory
- [ ] Alerts and simple reorder
- [ ] Inventory reports with CSV
- [ ] QR location labels and camera scan

## Phase 5
- [ ] 5a Purchasing
- [ ] 5b POS, sales, customers, expenses, offline numbering
- [ ] 5c Smart reorder
- [ ] PITR, off-site dumps, restore and laptop replacement rehearsals
- [ ] Pilot

## Phase 6
- [ ] Reports and financial dashboard
- [ ] Staff activity, notifications
- [ ] AI query layer (design and read-only functions)
