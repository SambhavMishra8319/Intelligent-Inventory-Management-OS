# Architecture (final, for review)

## 1. Shape
An offline-first PWA. One Next.js application (modular monolith) with Supabase as the authority.

```
 SHOP LAPTOP (works without internet)
 +------------------------------------------------------------+
 | Next.js PWA screens  <- live queries -  Dexie / IndexedDB  |
 |        |                                  ^                |
 |   command layer -- outbox + effects ------+                |
 |                        |                  |                |
 |                    sync engine (push, pull)                |
 | Service worker: app files only                             |
 +------------------------|-----------------------------------+
                          | HTTPS, when available
 SUPABASE  Auth | apply_operation / sync_pull | Postgres + RLS | Storage

 Future computers and phones: same app, each with its own database, identity and cursor
```

## 2. Core rules
1. The device is where work is recorded; the server is where it becomes authoritative.
2. Supabase can be called directly by any signed-in user, so **the database is the security boundary**.
3. Every tenant table has Row Level Security. Read policies compare the row's organization (and shop) with permission sets the database evaluates once per query, never a permission function per row (D54; enforced by `rls_policy_check()`).
4. All business writes, online or offline, go through `apply_operation`, which checks permission, validates, locks and writes in one transaction. Clients cannot write ledger, balance, sale, payment or audit tables.
5. Local validation is for usability. The server validates again.
6. Location (where) and stock condition (what state) are separate.
7. Downloaded cost data is encrypted; server rules alone do not protect it.
8. A completed sale is never discarded.
9. The secret key is used only server-side (user invitations, scheduled jobs).

## 3. Layers and folders
```
smart-shop-os/
  docs/
  supabase/  migrations/  seed.sql  tests/ (pgTAP)
  src/
    app/        (auth)/  (admin, online)/  (shop, offline)/  sw.ts  manifest.ts
    modules/    <module>/ { components, commands.ts, queries.ts, schema.ts, domain.ts }
    offline/    db/  outbox/  sync/  device/  export/
    components/ ui/  shared/
    lib/        supabase/  auth/  money/  csv/
  tests/  unit/  e2e/
```
- `queries.ts` reads Dexie (online-only admin screens read Supabase).
- `commands.ts` is the only way screens change data.
- `domain.ts` is pure logic shared by client and tests.
- `offline/` has no knowledge of screens.

## 4. Stack
Exact versions are in `docs/dependencies/package.json` and `package-lock.json`: releases at least 14 days old on 13 Dec 2026.

| Area | Choice |
|---|---|
| Runtime | Node 24, npm 11.21.3 |
| Framework | Next.js 16.4.6, React 19.3.1 |
| Language and lint | TypeScript 6.0.3; ESLint 10.16.0 with typescript-eslint, Next and React Hooks plugins |
| Styles | Tailwind CSS 4.3.5, shadcn 4.23.1, lucide-react |
| Data | supabase-js 2.119.2, @supabase/ssr 0.12.7 |
| Local database | Dexie 4.4.7 |
| Service worker | Serwist 9.6.0 with @serwist/turbopack (**proposed**, D15) |
| Forms | React Hook Form, Zod 4 |
| Online lists, charts | TanStack Query 5, Recharts 3 |
| Scan and QR | @zxing/browser, qrcode |
| Tests | Vitest 5, fake-indexeddb, Playwright, pgTAP |

**What was verified:** clean install from the lockfile on Node 24.24.0 with strict peer checks, a valid dependency tree, and the main command-line tools reporting their versions. **Not yet verified:** type check, lint run, production build, service worker or any runtime behaviour. Those are Phase 1a and 1b gates.

`npm audit` reports one low-severity issue in `minimatch`. Recheck at setup. npm also asks for approval of install scripts for `esbuild` and `@swc/core`; review before approving.

## 5. Offline-first data flow
```
save:  validate -> [outbox + local effects, one transaction] -> "Saved on this device"
push:  outbox in order -> apply_operation -> applied | duplicate | conflict | rejected
pull:  changes after cursor -> [rows + cursor, one transaction] -> drop confirmed effects
```
Details: OFFLINE_FIRST_DESIGN.md, SYNC_PROTOCOL.md, CONFLICT_RESOLUTION.md.

## 6. Key behaviours
- **Sale posting:** the device prices and numbers the bill. The server checks arithmetic, tax version and discount permission, locks stock, allocates cost and records it. A completed sale with stock shortfall is recorded, with the shortfall as a separate discrepancy; other stock operations that exceed stock are held.
- **Barcode input:** USB scanners type like keyboards; ZXing is for cameras (needs HTTPS or localhost). Both work offline.
- **Location QR labels:** a URL with an opaque ID, resolved from local data. Generated offline.
- **Alerts:** computed on the device for stock and expiry so they work offline.
- **Notifications (D57):** in-app only. The server derives them from the records during each device's sync (`notifications_refresh`, at most once a minute per shop), deduplicated per subject; devices pull them like any record (supplier money on the cost channel) and filter them by the signed-in person's permissions. Read/dismiss and settings go through the outbox. The scan writes only notification tables. A pg_cron job inside the database runs the same scan every 15 minutes (D59), so notifications stay current when no device syncs.
- **AI (later):** read-only typed queries run as the asking user. Writes are proposals a person approves. Online only.

## 7. Security
- Supabase Auth, invited staff only, MFA for Owner and Admin (at online sign-in).
- Registered devices with their own revocable identity; offline PIN; encrypted cost vault (OFFLINE_FIRST_DESIGN.md sections 9, 10, 14).
- Private storage buckets with organization paths and signed URLs.
- CSV export neutralizes cells starting with `= + - @`.
- `.env*` ignored by git. Separate development and production projects. Production migrations need your approval.

## 8. Backup and disaster recovery

**Recovery objectives (proposed).** RPO is how much work can be lost; RTO is how long recovery takes.

| Scenario | RPO | RTO |
|---|---|---|
| Server database, with PITR | 5 minutes (vendor worst case about 2) | 4 hours |
| Server database, daily backups only | 24 hours, reduced by device replay | 4 hours |
| Laptop lost, with export folder working | Since the last export, normally minutes | 4 hours with a spare computer |
| Laptop lost, manual export only | Up to 1 day | 4 hours |
| Supabase unavailable or account lost | 24 hours | 2 days |

These are targets, not yet demonstrated.

**Point-in-time recovery: now recommended for production** (D17). Turn it on before real sales are recorded. It needs Supabase Pro; the add-on is about $100/month for 7 days, roughly $125/month in total for one project, more with larger compute. It replaces daily backups. Device replay covers only operations made on devices that survive, not online changes or a laptop lost at the same time.

| Backup | Frequency | Retention |
|---|---|---|
| PITR (production) | Continuous | 7 days |
| Daily backups (inventory-only pilot, before PITR) | Daily | 7 days |
| Off-site logical dump, encrypted (roles, schema, data) | Daily | 30 daily, 12 monthly |
| Storage files | Daily | 30 days |
| Laptop recovery export | Automatic where allowed, else at closing time | 30 files |
| Code, migrations, lockfile | Every change | git history |

How long business and tax records must be kept is for your accountant to confirm.

**Restoration testing**
- Before go-live: full server restore into a new project, and a laptop replacement.
- Monthly: restore the latest off-site dump into a scratch database and run reconciliation.
- Quarterly: PITR or platform restore drill, timed against the RTO.
- Each drill records date, backup used, duration, row and balance checks, and users able to sign in. Policies or triggers on Supabase-managed schemas are checked separately.

**Server restore procedure**
1. Stop device access. 2. Restore. 3. Set a new server epoch. 4. Re-apply migrations if behind. 5. Restore Storage files. 6. Reconcile. 7. Allow devices to replay. 8. Review conflicts and discrepancies.

| Other disasters | Recovery |
|---|---|
| Power cut or restart | Reopen; committed saves remain |
| Browser data cleared, disk failed, laptop stolen | Revoke device; register replacement; import export; download; count recently moved items |
| Internet down for days | Keep working; export daily |
| Laptop down, shop open | Paper bill book with its own series, entered afterwards |

Sources: https://supabase.com/docs/guides/platform/backups and https://supabase.com/docs/guides/self-hosting/restore-from-platform

## 9. UI plan
**Idea:** the location code is the signature element. A compact "shelf label" chip (for example `GF · A · A1 · 02`) appears wherever a product appears and matches the printed QR labels, so screen and shop read the same.

| Token | Light | Use |
|---|---|---|
| Surface | #F6F7F9 | App background |
| Panel | #FFFFFF | Tables, forms |
| Ink | #18212F | Text |
| Primary | #1F4FA3 | Actions, selection |
| Low | #9A5B00 | Low stock, expiring |
| Critical | #B3261E | Out, expired, destructive |

Dark theme uses its own tested values, not inverted ones. Status always has text or an icon as well as color.

**Type:** IBM Plex Sans, tabular numerals in all number columns. Sizes 13 / 14 / 16 / 20 / 28. Spacing on a 4 px grid.

**Navigation:** Home, Sell, Stock, Locations, Products, Purchases, People, Money, Reports, Settings. Items hide by permission. Collapsible sidebar on desktop; on phones a bottom bar (Home, Scan, Stock, Sell, More).

```
Location explorer (desktop)
+----------------+---------------------------------+
| Shop tree      | Shop 01 > Ground > Wall A > A1  |
|  Ground floor  | [units] [value] [capacity]      |
|   Wall A       | Product    Shelf   Qty   Status |
|    Block A1  < | ...                 [Move stock]|
+----------------+---------------------------------+

POS (desktop)
+---------------------------------+----------------+
| [scan or search..............]  | Customer       |
| Item      Qty  Price  Tax Total | Subtotal / Tax   |
| ...                             | TOTAL          |
|                                 | [Cash][UPI][Card]
+---------------------------------+----------------+
```
Every screen also shows the sync indicator and pending count in the header.

Every screen defines loading, empty, error, offline and success states. The dashboard shows a card only once real data exists for it.

**Error monitoring (D61).** Uncaught browser errors are kept on each device and sent with its sync into `client_errors` (no outside service); the Owner sees them in Admin → Devices → App errors. Not covered: uptime of the hosted app and server-side logs (Supabase's own logs in the dashboard); an outside uptime check is a production decision.
