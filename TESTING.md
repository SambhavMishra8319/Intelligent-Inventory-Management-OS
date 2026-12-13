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
| BKP | Server restore with epoch change and replay; laptop replacement; off-site dump restore | 1b (local), before go-live (real) |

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
| Device ↔ server tax arithmetic | `tests/db/parity.test.ts`, `sales_purchasing.test.ts` |
| D5, D6, REC, ledger, races | `tests/db/inventory.test.ts` |
| Idempotency, pull, epoch, REV, conflicts, merge | `tests/db/sync.test.ts` |
| Isolation, RLS, roles, append-only, audit | `tests/db/tenancy.test.ts` |
| BKP-2 recovery export/import | `tests/db/recovery.test.ts` |
| Outbox, projection, engine, PIN, vault, MIG-1 | `tests/unit/offline.test.ts` |
| Alerts, reorder, builders | `tests/unit/domain.test.ts` |

Not automated: disk-quota error in a real browser (unit test covers the failed-save path), PWA install and persistent-storage grant, camera scanning, printing, idle auto-lock inside an open page, real power cut, image upload queue, CSV import, report-to-ledger reconciliation, property test.
