# Decisions

## Confirmed by you
Next.js PWA; Dexie/IndexedDB; service worker for app files; durable outbox; Supabase as authority; transactional server functions; idempotent operations; visible sync status and retry; recoverable conflicts; device registration and cursors; organization isolation; one primary writing laptop, multi-device ready; general retail, 500–2,000 products, own shop first; GST not assumed.

## Proposed (accepted when you approve)
| ID | Decision | Reason |
|---|---|---|
| D1 | Modular monolith | Little to operate |
| D2 | One configurable location tree | Fits any layout |
| D3 | Append-only ledger with cached balances | History and speed |
| D4 | All business writes through `apply_operation` | Security and one write path |
| D5 | **Revised.** Hidden default variant for every product; named variants optional. Name and price are enough to create one | One stock model without extra steps |
| D6 | **Revised.** Location (storage, receiving, transit) is separate from condition (sellable, damaged, expired, quarantined) | Damaged goods can be anywhere |
| D7 | **Revised.** Restricted on every server path; encrypted vault on the device; no Owner/Admin session kept on the laptop | Server rules cannot protect downloaded data |
| D8 | Roles scoped per shop | Fine enough control |
| D9 | **Revised.** Exact set with lockfile: Node 24, npm 11.21.3, Next 16.4.6, TypeScript 6.0.3, **ESLint 10.16.0** | ESLint 9 is no longer supported. Install verified; build not yet |
| D10 | Operations describe actions, not totals | Merges safely |
| D11 | One server call per operation | Simple partial sync |
| D12 | Per-organization change counter | Pull cannot skip changes |
| D13 | Per-device document series | Offline numbering |
| D14 | **Revised.** Every completed offline sale is preserved. Shortfall is a separate flagged discrepancy; balances stay at zero or above; only a person resolves it | Sale is a fact; the gap stays visible |
| D15 | **Revised: proposed only.** Serwist with Turbopack until a production build passes offline acceptance. Fallbacks in order: Serwist with webpack; then a documented Workbox service worker, with the change recorded here | Unproven for this app |
| D16 | **New.** The laptop signs in as a device with sync-only access | Needed for D7 |
| D17 | **New.** PITR before real sales in production; defined RPO/RTO and restore drills | Daily backups can lose a day |
| D18 | **New.** GST registration and invoice compliance are unconfirmed; tax invoices disabled until validated | No unverified legal claims |

## Changes to earlier requirements or drafts
| Was | Now | Reason |
|---|---|---|
| Phase 6 "offline-read support" | Offline-first from Phase 1b | Your decision |
| Server Components/Actions for data | Client screens on Dexie | Server code cannot run offline |
| TanStack Query for POS and lists | Online-only screens | Dexie provides live local data |
| Server-allocated gapless invoice numbers | Device series | Offline billing |
| Negative stock by configured override | Balances never negative. `allow_stock_shortfall` lets staff sell anyway; the gap is a discrepancy | D14 |
| Server-side validation on submit | Local validation, then server validation at sync | Offline |
| Assumed regular GST, then unregistered | Unconfirmed | D18 |
| Damaged location | Damaged condition | D6 |
| No PITR | PITR for production | D17 |
| ESLint 9 with eslint-config-next | ESLint 10 without it; React, import and accessibility lint plugins dropped, accessibility checked by testing | ESLint 9 end of support; those plugins do not accept 10 |
| Smart reorder in Phase 4 | Phase 5c | Missing inputs |

No module or feature from your brief has been dropped.

## Open questions
| ID | Question | Default | Needed by |
|---|---|---|---|
| Q1 | Closed: answered by D14 | | |
| Q2 | Laptop operating system and Windows edition? | Windows | Phase 1 |
| Q3 | Keep encrypted cost on the shop laptop, or keep cost off it entirely? | Keep, encrypted | Phase 1b |
| Q4 | Longest offline period before Owner PIN is required? | Warn at 7 days, PIN at 14 | Phase 1b |
| Q5 | Cost method: weighted average or FIFO? | Weighted average; confirm with accountant | Phase 3 |
| Q6 | Expiry/batch, loose goods by weight, serial numbers? | Batch, expiry, decimals yes; serials later | Phase 3 |
| Q7 | Scanner, receipt and label printer models? | USB scanner, 80 mm thermal, A4 labels | Phase 4 |
| Q8 | Shelf prices tax-inclusive? | Yes; both modes supported | Phase 3 |
| Q9 | Accept about $125/month for Supabase with PITR at go-live, plus app hosting? | Yes; daily backups until then | Before go-live |
| Q10 | Staff languages? | English first | Phase 1 |
| Q11 | Selling on credit? | Yes, per-customer limit | Phase 5b |
| Q12 | Which actions need a second person's approval? | Adjustments, damage, large discounts, returns, purchase orders | Phase 3 |
| Q13 | Is a USB drive available for automatic recovery exports? | Yes | Phase 1b |
