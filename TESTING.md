# Testing Strategy

| Layer | Tool | Covers |
|---|---|---|
| Domain logic | Vitest | Tax, money, quantity, projection, reorder |
| Local store and sync engine | Vitest, fake-indexeddb | Atomic saves, statuses, retry, ordering |
| Database | pgTAP on local Supabase | Posting functions, constraints, RLS, idempotency |
| Concurrency | Parallel integration tests | Races on the last unit, duplicate sends |
| End to end | Playwright (Chromium), production build, persistent profile | Offline use, restart, sync |
| Manual on the shop laptop | Checklist | Power cut, real outage, scanner, printer |

## Acceptance scenario OFF-1 (your 13 steps; exit test of Phase 3)
| # | Step | Expected |
|---|---|---|
| 1 | Open online and sync | Data downloaded, status Synced |
| 2 | Disconnect | Status Offline |
| 3 | Add a product | Saved, pending 1 |
| 4 | Stock-in 20 at Shelf 1 | Shows 20, pending 2 |
| 5 | Transfer 5 to Shelf 2 | 15 and 5, pending 3 |
| 6 | Close the browser fully, reopen offline | App loads, asks for PIN |
| 7 | Check records | Product, quantities, 3 pending all present |
| 8 | Restore internet | Sync starts by itself |
| 9 | Wait | All synced, last-sync time updates |
| 10 | Query server | 15 and 5; ledger sums to balances |
| 11 | Re-send all three | `duplicate`; no new ledger rows |
| 12 | A second test device removes 12 from Shelf 1, then the first sends a queued removal of 10 | Second removal held as conflict; 3 remain |
| 13 | Open Sync Centre | Failure explained; correct, retry and discard all work |

Step 12 needs a test-only second device with write access.

## Review requirement tests
| Group | Cases | Phase |
|---|---|---|
| D5 simple product | Create with name and price only; add variants later, history kept | 3 |
| D6 conditions | Sellable to damaged in place; damaged not sellable; transit between shops | 3 |
| D7 cost | No plaintext cost in IndexedDB, Cache Storage or logs after sync; locked vault reveals none; device identity and unprivileged users get none from tables, RPCs, pulls, audit or exports; cost entry offline then sync | 1b, 3, 5 |
| D14 sales | Sale over server stock is preserved, balance 0, discrepancy opened; resend adds nothing; no stock-in or count closes it; each resolution posts linked entries | 5b |
| REC | Inject a wrong balance and a device mismatch; both detected, neither silently fixed | 3 |
| INT | Kill at each step of push, pull and upload | 1b |
| MIG | Upgrade each released schema with pending operations; fail an upgrade midway; old operations still sync; recovery screen exports | 1b, then every release |
| REV | Retired, lost, offline-then-reconnect, unexpired token | 1b |
| BKP | Server restore with epoch change and replay; laptop replacement; off-site dump restore (`tests/unit/backup.test.ts`; rehearsed in CI by `.github/scripts/restore-rehearsal.sh`) | 1b (local), before go-live (real) |

Ledger-level D14 logic is built and tested with stock operations in Phase 3, then end to end with billing in 5b.

## Service worker acceptance (D15)
On a **production build**: first load online; full browser restart offline; open every operational route directly; reload with query-string IDs; save and sync afterwards; update to a new build with pending work. All must pass for Serwist/Turbopack to be accepted.

## Failure injection
| Case | Expected |
|---|---|
| Reply lost after server commit | Resend returns duplicate |
| Browser killed during push or pull | Resumes, nothing lost or doubled |
| Disk quota error on save | No success message; input kept |
| Two tabs open | One sync runner |
| App update with pending operations | All survive and sync |
| Session expired while offline | Data kept; sign in, then sync |
| Device revoked with pending work | Retired: quarantined. Lost: refused |
| Server restored to an older backup | Epoch or cursor check pauses, then replay |
| Recovery export imported twice | Applied once |
| Wrong device clock | Warning; processing order unaffected |
| Another organization's IDs in a payload or pull | Refused |

## Gates
Every phase: lint, types, unit, database and offline tests pass. A property test checks that random operation sequences give local projected stock equal to server stock after sync (**not written yet**; convergence is covered by the fixed-sequence engine and OFF-1 tests).

## Where each requirement is tested (2026-12-13)
| Requirement | Test |
|---|---|
| OFF-1, all 13 steps, real browser | `tests/e2e/off1.spec.ts` (also the data path in `tests/db/engine.test.ts`) |
| D15 service worker acceptance | `off1.spec.ts` (restart offline, every route, query-string ids, sync after) and `tests/e2e-update/update.spec.ts` (new build with pending work) |
| Lost reply, browser killed mid-push, D14 oversold sale | `tests/e2e/failures.spec.ts`; DB: `sales_purchasing.test.ts`, `sync.test.ts` |
| Two tabs, one runner; D7 no plaintext cost in browser storage | `tests/e2e/cost-tabs.spec.ts`; unit "cost vault (D7)"; DB "roles and cost restriction" |
| Wrong device clock | `tests/e2e/smoke.spec.ts` (warning shown, sync still works) |
| Every screen renders | `tests/e2e/smoke.spec.ts` |
| Purchasing and credit sales through the UI, offline | `tests/e2e/business.spec.ts` |
| Inventory day through the screens, offline then synced: variants, opening stock, transfer, adjust, damage, write-off, count, sale, return, oversold sale and discrepancy resolution; ledger = balances = reconciliation = device | `tests/e2e/inventory-workflow.spec.ts` |
| Trading day through the screens: partial receipts, cash / credit / paise sales, refund, customer payment and expense (double-clicked), Money day summary before and after sync, server reports and Reports screen | `tests/e2e/finance-workflow.spec.ts` |
| Reports reconcile to a hand-worked day (sales, cash flow, top products, dues, stock value, profit incl. write-off date) and do not change on resends | `tests/db/reconciliation.test.ts` |
| Recovery export in the Sync Centre, import twice and approval on a replacement laptop | `tests/e2e/recovery.spec.ts` |
| Provisional rows with server-assigned ids are replaced after sync, kept while pending or failed | `tests/unit/offline.test.ts` ("rows the server creates with its own ids") |
| Supplier credit for damaged customer returns (D51): worked example over five days, no automatic credit, normal return unchanged, credit refused for a normal return, partial credits on their dates, concurrent resend and same id under a new operation, profit and supplier dues, cash flow unchanged, stock value, reconciliation, offline credit across the India midnight, invalid amounts, restricted and append-only, mixed damaged stock counted once | `tests/db/supplier_recovery.test.ts` |
| Mixed damaged stock sent back to a supplier (D53): two partial returns from a pool of a zero-value customer return and a shop-damaged unit, stock value after each, loss on each return date, no credit assumed, offline credit synced later and sent twice at once, same credit under a second operation, partial credits on their dates, profit over five days, supplier dues, cash flow unchanged, reconciliation | `tests/db/supplier_recovery.test.ts` |
| Read policies keep the same rules after the once-per-query rewrite (migration 18, D54): shop-scoped role vs organization-wide role, visible rows equal the rule applied to all rows (sync records, audit incl. cost-restricted, products), disabled member sees nothing, other organization isolated; `rls_policy_check()` empty and service-role only; owner's unfiltered read with ≥ 10,000 other-organization audit rows under 2 s | `tests/db/rls_performance.test.ts` |
| Reports reconcile to the ledger (Phase 6 exit test): item history = the item's ledger rows, newest first, limit respected, replay = balances in every location and condition; staff activity = operation log per person, type and outcome by India business date; both refused without permission | `tests/db/report_ledger.test.ts` (with `reconciliation.test.ts` for the other six reports) |
| Item history order and before/after (D60): an offline sale held and approved in Review after later entries sits at its own time; equal times follow the server's application order, rows of one operation the ledger row id, identical on every call; hand-worked before/after for stock in, sale, move, adjustment, condition change, damaged customer return, write-off and a two-line delivery; each row before + movement = after, last after = balances and shop on-hand; manager attributed on the correction; resend adds nothing; limit keeps the newest rows; ledger, documents and balances unchanged by the report; manager allowed, sales staff, a disabled manager and another organization refused; a late-recorded sale shows a negative "before" and the right final balance | `tests/db/item_history.test.ts` (9), `tests/db/report_ledger.test.ts` (order assertion now D60) |
| Item history in the browser (D60): shop laptop moves and sells offline; a second laptop's two deliveries at the same moment reach the server first (held, approved in Review); after sync Reports → Item history lists everything by when it happened, before → after for the shop and both racks, server order confirmed, ledger = balances, last after = balance | `tests/e2e/item-history.spec.ts` |
| Counter receipt, 80 mm thermal (Q7): offline sale, receipt 72 mm wide with lines, total, payment, cash given and change, plain-bill text; Print prints only the receipt (app shell hidden) on one page 80 mm wide and as long as the receipt (PDF of the print layout); page restored after printing; reprint from the bill marked REPRINT, one 80 mm page; A4 label printing unaffected. Not covered: a real thermal printer (manual check) | `tests/e2e/receipt.spec.ts` |
| Scan lookup rules: label URL from any address → location, label of an unknown location reported, exact barcode / SKU (case, spaces), no partial match, typed location code paths, product wins over a same-text location code, blanks and unknown text | `tests/unit/scan.test.ts` |
| Camera scanning in the browser, offline: Chromium fake camera (generated Y4M pictures) with a QR shelf label → the location, an EAN-13 barcode → the product, a blank picture → the preview shows the camera (regression: it stayed black), refused permission → message; typed / USB-scanner fallback; `/scan?l=` opened directly. Not covered: a physical camera | `tests/e2e/scan.spec.ts`, `tests/e2e/fake-camera.ts` |
| Staff and discounts in the browser (Q12): Owner creates a sales person and a manager in Admin → Users (server default limits 5 % and 20 %); both added to the laptop from the lock screen; sales person refused Admin → Users; offline sales at 3 % (no approval, receipt shows the discount), 15 % (manager approves; wrong PIN refused first), 30 % (manager refused: above their limit too; Owner approves); after sync three sales by the sales person, approvers recorded (none / manager / Owner), no discount breach flagged | `tests/e2e/staff-discount.spec.ts` |
| Browser error log (D61), database: stored with the device's organization, shop and person; repeats add to the count and keep the earliest/latest times; a new India day is a new row; texts cut, future times clamped, a non-member person ignored, malformed entries dropped; 50 per call and 200 per device per day; wrong secret, revoked device, non-array payload and anonymous caller refused; read by Owner and Admin of the shop only (manager, sales staff, another organization none); no direct writes; policy check empty | `tests/db/client_errors.test.ts` (5) |
| Browser error log, device: URL redaction, stable fingerprints, merge and count, 50 kept newest first, sent last in the sync and forgotten once accepted (later repeats kept), a failed or offline send keeps them and the sync still succeeds, page errors and rejections captured with person and screen | `tests/unit/client-errors.test.ts` (5) |
| Browser error log in the browser: errors thrown offline reach the database after sync (count 3 for a repeat, path without query string, the unlocked person) and show in Admin → Devices → App errors | `tests/e2e/client-errors.spec.ts` |
| Notifications (D57): each kind raised once with its audience, severity and link; a second scan changes nothing; the scan leaves every business table unchanged; role visibility (owner, inventory, sales, manager, other organization, disabled member); no amounts outside financial audiences (database check); supplier money only in `cost_notifications` and the cost pull; read/unread/dismiss per person and episode, resend applied once, permission refused; resolve and re-raise as a new unread episode; events never resolved; settings per shop and for the whole business, thresholds validated, Shop management required; device pull by shop; refresh needs the device and is throttled; stale device; daily summary = that day's sales | `tests/db/notifications.test.ts` |
| Scheduled notification scan (D59): same notifications as a device-sync scan, cost channel and isolation kept; repeat runs change nothing, recently scanned shops skipped; five concurrent scans (scheduled runs, service scans, device refresh) create and log each notification once; four rounds of resolve/re-raise under six concurrent scans each = one episode per return, one change-log entry per change, no deadlock; missed runs: daily summaries for each missed day (7-day catch-up), damage events found, state kinds recomputed; scheduled resolve, re-raise and switched-off kind; a failing business recorded and skipped while another in the same run is scanned, then recovered; no business record changed; job every 15 minutes, status, disable/enable repair with history kept, users refused | `tests/db/notification_schedule.test.ts` |
| Notifications on the device: visibility by permission and shop, per-episode state, local state wins until synced, filters, unread count, next state = server rule, settings; sync calls refresh after push and before pull, a server error does not fail the sync, offline stops it; one local state row, replaced by the server's after sync; local database 2 → 3 keeps pending work and restarts both pulls | `tests/unit/notify.test.ts`; `tests/unit/offline.test.ts`; `tests/unit/reservations.test.ts` |
| Notifications in the browser: product imported offline with minimum above stock → after the device's own sync a low-stock notification and a reorder suggestion, badge count, Open goes to the product and marks it read, readable offline after reload, dismissed offline, settings changed offline; online: state and settings saved once each on the server, the next refresh resolves the switched-off kind, local provisional rows replaced, stock unchanged | `tests/e2e/notifications.spec.ts` |
| CSV in the browser: import with validation offline (bad row refused, zero minimum accepted), imported minimum raises an offline low-stock alert, downloads from import template, Stock, Alerts, Sales and Reports read back from disk (BOM, formula cells neutralised, report export = server report) | `tests/e2e/csv.spec.ts`; `tests/unit/lib.test.ts`; `tests/unit/offline.test.ts` |
| Supplier credit offline through the screens: damaged customer return, return to supplier, two partial credits (double-click), nothing readable on the device, cost sync, profit, dues, Reports → Profit; cost summaries carry no amounts (D52) | `tests/e2e/supplier-recovery.spec.ts`; `tests/unit/offline.test.ts` |
| Damaged customer return (D49): to damaged stock at zero cost, sale → return line → ledger → audit link, refund unchanged, cost of goods not reversed and shown separately, sale's day unchanged, duplicate resend, sellable and not-restocked returns unchanged, mixed pool average and write-offs count each loss once, repair at zero cost, transfer carries pool cost, receipt costing excludes pooled stock, legacy lines keep old treatment, cost table restricted, reconciliation | `tests/db/damaged_return.test.ts` |
| Write-off of damaged / expired stock: damaged, expired, over-quantity, sellable refused, reason required, duplicate resend, concurrent requests, approval, valuation, profit by business date, reconciliation (D47) | `tests/db/write_off.test.ts` |
| Every stock condition the screens offer is accepted by the server (regression: `quarantine`) | `tests/db/write_off.test.ts` |
| Returns reported on their own date across the India midnight; sale's day unchanged; sellable return reverses cost on its day; period-based top products; offline time kept (D48) | `tests/db/return_reporting.test.ts` |
| Business dates from an operation's time in India: expense reversal, undated expense, supplier payment, tax-rate start (D50) | `tests/db/business_date.test.ts`; `tests/unit/lib.test.ts` |
| Write-off offline through the screen (quantities apart, limit, double-click, history, ledger = balances); offline sale before and return after midnight with a moved clock, Sales list default date, Reports → Top products; offline damaged return then write-off: zero ledger costs, profit, stock value, Reports → Profit (D49) | `tests/e2e/write-off-returns.spec.ts` |
| Write-off on the device: outbox, local quantities by condition, reason kept | `tests/unit/offline.test.ts` |
| Device registration with a stalled request: message, button usable, retry reconnects the same device (D41) | `tests/e2e/registration.spec.ts`; DB: `tests/db/device_registration.test.ts` |
| Device ↔ server tax arithmetic | `tests/db/parity.test.ts`, `sales_purchasing.test.ts` |
| D5, D6, REC, ledger, races | `tests/db/inventory.test.ts` |
| Idempotency, pull, epoch, REV, conflicts, merge | `tests/db/sync.test.ts` |
| Isolation, RLS, roles, append-only, audit | `tests/db/tenancy.test.ts` |
| BKP-2 recovery export/import | `tests/db/recovery.test.ts` |
| Outbox, projection, engine, PIN, vault, MIG-1 | `tests/unit/offline.test.ts` |
| Alerts, reorder, builders | `tests/unit/domain.test.ts` |

Not automated: disk-quota error in a real browser (unit test covers the failed-save path), PWA install and persistent-storage grant, camera scanning, printing, idle auto-lock inside an open page, real power cut, image upload queue, CSV import, report-to-ledger reconciliation, property test.

## Clean-build verification (D55)
Every migration is applied to an empty database in a separate, disposable Supabase project, never by resetting the development database. Procedure in DEV_SETUP.md section 5. Checks: all migrations apply without error; `pg_dump --schema-only` of `public` and `app` matches the development database; `pg_policies` and function grants match; the whole database suite runs against it (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` set in the environment override `.env.local`).

## Continuous integration (GitHub Actions, T1)
Workflow `.github/workflows/ci.yml`, Node 24, on pushes to `main` and `implementation`, on pull requests and by hand. It deploys nothing and needs **no repository secrets**.

| Job | Runs after | Steps |
|---|---|---|
| `checks` — Lint, types, unit tests | — | `npm ci` (lockfile enforced; npm cache by `actions/setup-node`), `npm run lint`, `npm run typecheck`, `npm test` |
| `database` — Database tests | `checks` | `npm ci`; `npx supabase start` on the runner (every migration applied to an empty database); `.github/scripts/check-migrations.sh` (applied count and latest version equal the files in `supabase/migrations`); `.github/scripts/supabase-env.mjs`; `npm run test:db`; database container log on failure |
| `browser` — Production build and browser tests | `checks` | `npm ci`; `npx playwright install --with-deps chromium`; same throwaway stack and checks; `npm run build`; `npx playwright test --forbid-only`; the app-update test (`-c playwright.update.config.ts`); traces of failed tests uploaded as the `playwright-results` artifact (7 days) |

Isolation: each job's database is a throwaway local Supabase stack inside that job. `supabase-env.mjs` reads its URL and keys from `supabase status`, masks the keys in the log, passes them to later steps through `$GITHUB_ENV`, and stops the job if the address is not `127.0.0.1`/`localhost`, so CI cannot reach the development, staging or production project. Services the app does not use are not started (`studio`, `postgres-meta`, `vector`, `logflare`, `imgproxy`, `edge-runtime`, `realtime`). A `.only` fails the run (Vitest forbids it when `CI` is set; Playwright by `--forbid-only`). Nothing is skipped or retried (`retries: 0`). Superseded runs on the same branch are cancelled.

## Performance (PRD section 8), measured 2026-12-22
Production build in Chromium on the development computer, 2,000 products and 5,000 bills on the device. One run each; "slowed" is
Chromium's 4× processor slowdown, as an estimate of a weak laptop. Measured by hand, not part of the suites.

| Measure | Target | Normal | Slowed 4× |
|---|---|---|---|
| Product search, typing to result | 300 ms | 3–5 ms | 8–50 ms |
| Barcode scan to line on the bill (10 scans, timed inside the page) | 300 ms | 23–37 ms | 195–247 ms |
| Saving a product on the device | 500 ms | 62 ms | 187 ms |
| Completing a sale, click to bill shown (includes opening the bill) | — | 456 ms | 2,626 ms |
| Opening Products / Stock / Sales / Alerts | — | 421 / 441 / 503 / 567 ms | 2,213 / 713 / 3,568 / 1,616 ms |

Before D68 the normal times for opening Products, Stock, Sales and Alerts were 1,639 / 2,625 / 4,183 / 2,803 ms.
The targets are met here; still to be measured on the shop laptop.

Sync: 501 waiting operations were sent in 8.2 s, none failed or left over, and the stock on the server was exact. This used the sync
engine in Node with a stand-in database on the same computer, so a real network will be slower. One save with 500 waiting took 214 ms there.

## Reading a failed run
Count skipped tests as not verified. Before calling a failure infrastructure, show it: on this Windows machine a request to `127.0.0.1` is occasionally lost in `wslrelay` (client `ECONNRESET` / `fetch failed` after exactly 30 s; no gateway log entry, or one only at the moment of the reset; no database activity in between). A long hang can also be the computer sleeping: check the Windows System log (Kernel-Power 42/107). Report such runs with their counts; do not rerun until green and report only the green run.

**Avoiding the relay (your decision, 2026-12-14):** run tests with `NEXT_PUBLIC_SUPABASE_URL=http://<Wi-Fi IPv4>:54321` in the command's environment, e.g. in Git Bash `NEXT_PUBLIC_SUPABASE_URL=http://$(powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'Wi-Fi').IPAddress"):54321 npm run test:db`. That reaches the same development stack through Docker's forwarder (`com.docker.backend`). Check `curl http://<ip>:54321/auth/v1/health` returns 200 first; the address changes with the network. Never point it at the disposable project (port 55421) by mistake, nor at a hosted project. For browser tests the app must also be built with the same address (`NEXT_PUBLIC_SUPABASE_URL` is fixed at build time): build with the override, run, then rebuild normally (`npm run build`) so `.next` holds the `.env.local` address again. **If the Wi-Fi address changes (another network), rebuild before running:** on 2026-12-14 the address moved from 10.20.106.29 to 192.168.232.28 and all 5 browser tests failed at sign-in until the rebuild.
