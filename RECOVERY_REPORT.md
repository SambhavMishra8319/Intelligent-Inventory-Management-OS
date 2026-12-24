# Recovery report (2026-12-22)

## Result
**No work was lost.** The full history, every document and all source files are in the repository. What was missing were
finished screens for functions the server already had, and several defects found while checking areas that had only been
tested in the database.

| Checked | Finding |
|---|---|
| Branches on GitHub | `main` (8c7a795, 14 planning files) and `implementation` (all code). No other branches, tags, pull requests, issues, releases or forks |
| History | `git fsck` clean; the historical commits 352bd3e, fa89c87 and cf059fb are present |
| Local leftovers | `.local-backup/` holds the original `package.json`, lockfile and `node_modules`. Kept, not committed |

## How far each claim goes
"CI" = passed on GitHub Actions against an empty database built from all migrations. "Local" = checked only on the
development computer (which has no Docker: a stand-in database, or a seeded browser on a production build).
Nothing has been verified on shop hardware or in production.

## Recovery matrix
| Area | Previously implemented | Recovered | Was missing or wrong | Status now |
|---|---|---|---|---|
| Database and migrations | 23 migrations | All | Migrations 24–27 added | 27 migrations; CI |
| Authentication | Sign-in, staff creation, password reset, MFA, device identity, PIN | All | A disabled or removed person could still unlock a device | Fixed (D66); CI |
| Authorization and RLS | Roles, permissions, tenancy tests | All | No screen for role permissions; removed roles stayed effective on a device | Built and fixed (D66); CI |
| Products and variants | Catalogue, variants, barcodes, images, batches | All | Photo not shown before sync; duplicate batch numbers; expiry not required | Fixed (D63, D64); CI |
| Shop structure | Location tree | All | No way to add a second shop; its bill numbers would have repeated the first shop's | Built and fixed (D66); CI |
| Inventory ledger | Append-only ledger, counts, reservations, discrepancies | All | Batch stock stuck without a batch; reconciliation could write an outdated quantity | Fixed (D65, D67); CI |
| Offline database | Dexie, cost vault, recovery export | All | — | CI |
| Synchronization | Outbox, push/pull, epoch, conflicts | All | — | CI; 501 waiting operations synced (Local) |
| POS and billing | Bills, discounts, payments, receipt | All | Screens did not open when the server was unreachable (D62) | CI. Plain bills only: tax invoices are off (D18) |
| Returns and refunds | Returns, exchange as return + sale (D26) | All | Returned batch goods lost their batch | Fixed (D65); CI |
| Suppliers and purchasing | Orders, receipts, bills, payments, returns | All | Orders refused batch products; unsynced bills missing from "Owed" | Fixed (D63, D65); CI |
| Expenses and finance | Expenses, day summary, profit | All | — | CI |
| Reports and analytics | Eight reports, staff activity, dashboard | All | Lists slow with thousands of rows | Faster (D68); CI. Speed measured Local |
| PWA and device support | Service worker, manifest, camera scanning | All | — | CI with a fake camera; installation and real hardware not verified |
| Notifications | In-app, scheduled scan | All | Alerts said "nothing needs attention" while loading | Fixed; CI |
| AI features | Design only | — | Not built: needs your decision on an outside service and its cost | Not started |
| Testing and CI | Unit, database, browser suites; CI workflow never run | All | CI had never run | Green, latest run 51133417048 on eec37c4 |
| Documentation | All planning and status files | All | Statuses out of date | Updated |

## Decisions that need you
1. Tax invoices: GST registration and rules, confirmed by an accountant (D18).
2. Hosted database with point-in-time recovery and off-site backups (paid, Q9).
3. AI questions: which service, its cost, and whether shop data may be sent to it.
4. Hardware checks on the shop laptop: installing the app, persistent storage, printing, scanning real labels.
5. Pilot, merging into `main`, and any deployment.
