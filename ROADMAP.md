# Roadmap

Each phase ends with: lint, type check, tests, updated checklist, a report, and your approval.

| Phase | Delivers | Exit test | Size |
|---|---|---|---|
| 0 Planning | These documents | You approve | S |
| 1a Foundation | Project from the pinned lockfile, Supabase, auth, organization and shop, roles, RLS, audit log, app shell, CI | Cross-organization tests pass | M |
| 1b Offline core | Service worker, Dexie, outbox, push/pull, device identity and revocation, PIN unlock, cost vault mechanism, Sync Centre, export, migration and restore handling; proven with categories | Service worker acceptance on a production build; INT, MIG, REV, local restore, duplicate and second-organization tests | L |
| 2 Shop structure | Location tree, explorer, breadcrumbs, safeguards, **offline** | Tree and merge rules tested | S–M |
| 3 Products and inventory | Catalogue, variants, barcodes, images, ledger, stock operations, stock conditions, discrepancies, reconciliation, counts, reservations, basic suppliers, CSV import, stock conflicts, encrypted cost, **offline** | **OFF-1 passes**, plus D6, D7 and REC tests | L |
| 4 Smart inventory | Alerts, simple reorder, inventory reports, QR labels | Alert rules tested offline | M |
| 5a Purchasing | Suppliers, orders, approval, partial receipt, invoices, returns, payments | Receiving and conflict tests | L |
| 5b Selling | POS, configurable tax, invoices, payments, customers, returns, exchange, expenses | Offline billing, tax and D14 tests; counter trial | L |
| 5c Smart reorder | Velocity, lead time and pending-order recommendations | Formula tested | S |
| 6 Analytics and advanced | Reports, financial dashboard, staff activity, notifications, AI query layer | Reports reconcile to ledger | L |
| Later | Multiple writing devices, employee phones, SaaS onboarding and billing | Multi-device conflict suite | L |

## Status (2026-12-22)
| Phase | Status | Exit test |
|---|---|---|
| 0 | Done except your final approval | — |
| 1a | Built and verified, including MFA enrolment, several shops, role editing (D66) and hosted CI | Cross-organization tests pass (tenancy suite) |
| 1b | Built and verified | Service worker acceptance, INT, MIG, REV, local restore, duplicate and second-organization tests pass |
| 2 | Built and verified | Tree safeguards and merge rules pass |
| 3 | Built and verified, including reservations | **OFF-1 passes in a real browser**; D6, D7, REC pass |
| 4 | Built and verified; camera scanning tested with Chromium's fake camera (QR label and EAN-13), a check with the shop's real camera remains; reports reconcile to the ledger; CSV import/export exercised in the browser | Alert rules unit-tested (computed on the device); offline alert from imported minimum tested in the browser |
| 5a | Built and verified | Receiving and conflict tests pass |
| 5b | Built and verified; 80 mm receipt and discount approval tested in the browser (a real thermal printer not yet tried); tax invoices disabled (D18); counter trial pending | Offline billing, tax parity and D14 tests pass; counter trial needs you |
| 5c | Built and verified | Formula tested |
| 6 | Reports, dashboard, staff activity, item history in business-event order with before → after (D60), in-app notifications (D57–D59, with a scheduled scan inside the database) and a browser error log (D61) built and tested; AI layer designed only | "Reports reconcile to ledger": all eight report functions tested against the ledger and the operation log (`reconciliation.test.ts`, `report_ledger.test.ts`, 2026-12-14) |
| Production gate | **Not met**: needs PITR, off-site dumps, restore and laptop-replacement rehearsals, GST confirmation (needs you) and the pilot. The test suites now pass repeatably (requests through Docker's forwarder; see CHECKLIST) | — |

Details per item: CHECKLIST.md. Decisions taken during implementation: DECISIONS.md D19–D68 (D47–D49, D51 and D53 are business rules you approved on 2026-12-14; D49 built after your answer to Q14, D51 after Q15, D53 confirmed after Q16).

## Changes from your original brief
1. **Smart reorder moved to 5c:** it needs sales, lead times and pending purchases.
2. **Phase 5 split into three** for review and testing.
3. **Audit log moved to Phase 1a.**
4. **Opening-stock import added.**
5. **"Offline-read support" removed from Phase 6:** replaced by full offline-first from Phase 1b. It cannot be retrofitted.
6. **Phase 1 split into 1a and 1b,** and every later phase now includes offline behaviour and tests, which adds substantial work.

## Reorder formula (5c)
`reorder point = max(minimum stock, daily velocity × lead time days)`
`position = available + pending on open orders`
If `position <= reorder point`: suggest `max(reorder quantity, reorder point + velocity × cover days − position)`.
Velocity is units sold net of returns over 30 days, counting only days in stock. With under 14 days of history, use the minimum-stock rule alone.

## Production gate (before real sales are recorded)
PITR on; off-site dumps running; server restore and laptop replacement rehearsed and timed; disk encryption confirmed; tax status confirmed by an accountant, or plain bills only.

## Pilot
First an inventory-only trial after Phase 3, then billing after 5b. Run two weeks alongside your current method, with a full count before and after.

## Risks
| Risk | Impact | Response |
|---|---|---|
| Unsynced data lost with the laptop or browser profile | Permanent loss of records | Sync often, automatic export to USB, warnings |
| Someone clears browser data | Same | Dedicated account, staff instruction, persistent storage |
| Sync or conflict bugs | Wrong stock | Failure-injection tests, reconciliation |
| Offline scope slows delivery | Late first use | Prove 1b first; pilot after Phase 3 |
| Next.js offline navigation is fragile | Screens fail offline | Early proof in 1b; fixed precached routes |
| Unencrypted sales and customer data on the laptop | Exposure if laptop accessed | Cost encrypted; disk encryption, locked account |
| App update breaks pending work | Stuck operations | Versioned operations, upgrade tests |
| Shared laptop, many users | Weak attribution | Personal PINs, auto-lock |
| GST status unconfirmed | Invalid or missing invoices | Plain bills until validated |
| Open stock discrepancies pile up | Unreliable stock | Dashboard count and age; regular counts |
| Forgotten vault passphrase | Unsynced cost lost | Sync promptly; re-create vault |
| Turbopack service worker fails acceptance | Delay | Fallbacks in D15 |
| Server write serialization | Limits large tenants | Fine for one shop; revisit before SaaS |
| RLS mistake | Data leak | Deny by default, tests per table |
| Poor opening data | Wrong alerts and profit | Import validation, opening count |
| Hardware varies | Printing problems | Confirm models |

## Before Phase 1
Complete DEV_SETUP.md and approve the plan.
