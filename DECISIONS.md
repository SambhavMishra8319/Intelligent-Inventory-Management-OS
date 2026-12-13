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
| D9 | **Revised.** Exact set with lockfile: Node 24, npm 11.21.3, Next 16.4.6, TypeScript 6.0.3, **ESLint 10.16.0** | ESLint 9 is no longer supported. Install and production build verified. Development so far ran on **Node 22.17.1** (installed on this machine); everything passed on it, but production and CI must use Node 24 as pinned (see D20) |
| D10 | Operations describe actions, not totals | Merges safely |
| D11 | One server call per operation | Simple partial sync |
| D12 | Per-organization change counter | Pull cannot skip changes |
| D13 | Per-device document series | Offline numbering |
| D14 | **Revised.** Every completed offline sale is preserved. Shortfall is a separate flagged discrepancy; balances stay at zero or above; only a person resolves it | Sale is a fact; the gap stays visible |
| D15 | **Accepted 2026-12-13.** Serwist with Turbopack passed the full offline acceptance on a production build (TESTING.md, D15 section). Fallbacks no longer needed | Proven by browser tests |
| D16 | **New.** The laptop signs in as a device with sync-only access | Needed for D7 |
| D17 | **New.** PITR before real sales in production; defined RPO/RTO and restore drills | Daily backups can lose a day |
| D18 | **New.** GST registration and invoice compliance are unconfirmed; tax invoices disabled until validated | No unverified legal claims |

## Implementation decisions (2026-12-13)
Made under your implementation authorization: the simplest safe option, recorded here. None changes data integrity, security, legal or cost commitments; those are listed under "Needs you" below.

| ID | Decision | Reason |
|---|---|---|
| D19 | Defaults Q2–Q8 and Q10–Q13 adopted as written in "Open questions" | Authorization: accept the documented defaults |
| D20 | Development machine runs Node 22.17.1; `engines` stays at 24. Install Node 24 before production builds | Avoid reinstalling toolchains mid-work; no feature used needs 24 |
| D21 | The cost-vault data key lives only in page memory. Any full page load locks it; cost screens offer an inline passphrase unlock | Keeping the key in sessionStorage/IndexedDB would put a usable key on disk (D7) |
| D22 | Offline, in-app navigation falls back to a full page load served from the precache (Next.js cannot fetch route payloads offline). Pages carry no data, so this is correct, only slower | Caching route payloads adds risk for little gain at one-shop scale |
| D23 | A new app version installs in the background and waits; the user applies it from the "Update now" banner or by restarting the browser | Never swap code in the middle of a sale |
| D24 | Staff accounts are created by the Owner/Admin (`/admin/users`, server route with the secret key) instead of email invitations | No email provider is configured; avoids a paid service |
| D25 | Discarding an entry in the Sync Centre is a local decision (kept as "discarded", never sent). A conflict the server already recorded is closed by a manager in Admin → Review (approve, reject or discard, with a note) | Server records stay append-only and attributable |
| D26 | Exchange = a return plus a new sale | Same ledger, no new operation type |
| D27 | POS takes stock from the product's default location, then the storage location with most stock, then any other in-shop location with stock (e.g. Receiving), never Transit | Goods still in Receiving are physically sellable |
| D28 | Smart reorder approximations: days in stock = 30 when stock is available now, otherwise the number of days with sales; lead time = average of active suppliers (7 if none). Cover is 14 days | No daily stock snapshots exist yet; refine when per-product supplier links are added |
| D29 | Recovery import records operations for review and applies them only on Owner approval. Encrypted cost entries in a recovery file are skipped by the import screen and must be re-entered (or synced from the original device's vault) | The importing device may not hold that vault's key |
| D30 | Clock warning when the device clock differs from the server by more than 10 minutes. Ordering never depends on device time | TESTING.md failure case "wrong device clock" |
| D31 | Bills read "This is a bill, not a tax invoice." while registration is unconfirmed; tax is charged only when the Owner sets registration to "regular" | D18 |
| D32 | AI query layer: design only (AI_QUERY_LAYER.md), no model calls, nothing enabled | Roadmap scope; no external cost |

## Needs you
| Item | Why it needs you |
|---|---|
| Q9: paid Supabase with PITR, hosting, off-site backups | External cost (production gate D17) |
| GST registration status and tax invoice format | Legal (D18); tax invoices stay disabled |
| Weighted average vs FIFO with your accountant (Q5) | Financial correctness; weighted average is built |
| Pilot, counter trial, printer/scanner models (Q7) | Your shop and hardware |
| Final architecture approval | Phase 0 sign-off |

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
