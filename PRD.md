# Smart Shop OS: Product Requirements

Status: **revised for final review** (Phase 0). References such as (Q2) point to open questions in DECISIONS.md.

## 1. Purpose
A daily operating system for a retail shop. The owner can always answer: what do we have, where is it, what is running out, what to buy and from whom, what sells, what we earn, and who changed what.

## 2. Confirmed decisions
- General retail; 500–2,000 products at start; your own shop first, multi-tenant SaaS later.
- **Offline-first is mandatory.** One primary laptop writes inventory at launch; more computers and phones later.
- **GST registration and invoice compliance are unconfirmed.** Tax is configurable. No legal compliance is claimed until an accountant validates it. Until then the app prints a plain bill, not a "tax invoice".
- Named variants are optional. A simple product needs only a name and selling price; SKU, unit and default variant are filled in.
- Assumed: India, INR, April–March year, Asia/Kolkata, English first with text in message files.

## 3. Users
| Role | Main job | Device |
|---|---|---|
| Owner | Oversight, money, staff | Phone and desktop |
| Admin | Configuration, users | Desktop |
| Manager | Purchasing, approvals, audits | Desktop and phone |
| Inventory staff | Receive, shelve, move, count | Phone |
| Sales staff | Bill customers, find products | Counter PC and phone |

## 4. Default permissions (editable per organization)
Y = allowed, L = limited, - = denied. Roles are assigned per shop.

| Capability | Owner | Admin | Manager | Inventory | Sales |
|---|---|---|---|---|---|
| Manage organization, billing | Y | - | - | - | - |
| Users and roles | Y | Y | - | - | - |
| Shop structure | Y | Y | Y | - | - |
| Product catalogue | Y | Y | Y | L (no prices) | - |
| See cost price and profit | Y | Y | Y | - | - |
| Stock in, transfer, count | Y | Y | Y | Y | - |
| Approve adjustment / damage | Y | Y | Y | - | - |
| Create purchase order | Y | Y | Y | L (draft) | - |
| Approve purchase order | Y | Y | L (up to limit) | - | - |
| Sell | Y | Y | Y | - | Y |
| Discount or price override | Y | Y | L (up to limit) | - | L (small limit) |
| Sales return / exchange | Y | Y | Y | - | L (needs approval) |
| Expenses, financial reports | Y | Y | L (no net profit) | - | - |
| Audit log | Y | Y | - | - | - |
| Register or revoke devices, change primary | Y | Y (not primary) | - | - | - |
| Resolve conflicts | Y | Y | Y | L (retry, edit own) | L (retry, edit own) |

## 5. Scope by module
"MVP" means Phases 1–5. Modules A–J work offline as listed in OFFLINE_FIRST_DESIGN.md section 5.

| Module | MVP | Later |
|---|---|---|
| A Dashboard | Stock cards (P3), alerts (P4), sales and profit (P5) | Custom widgets |
| B Shop structure | Configurable hierarchy, explorer, move stock, occupied-location guard | Drawn floor plan |
| C Products | Variants, barcodes, images, batch and expiry | Serial numbers (P5 or later, Q6) |
| Offline and sync | Local database, outbox, conflicts, device registration, export (P1) | Multiple writing devices |
| D Inventory | Ledger, transfers, adjustments, damage, returns, audit, reservations | Cycle-count scheduling |
| E Alerts | Threshold and expiry (P4), velocity-based reorder (P5) | Email / WhatsApp delivery |
| F, G Suppliers, purchasing | Profiles, orders, partial receipt, invoices, returns, payments | Supplier portal |
| H POS | Search, scan, cart, discount, configurable tax, split payment, invoice, return, exchange | Offline billing, payment gateway |
| I Customers | Profile, history, credit balance | Loyalty points |
| J Finance | Revenue, COGS, gross profit, expenses, cash flow, dues | Full accounting (not planned) |
| L Reports | All listed reports with date filter and CSV | Scheduled reports |
| M AI assistant | Read-only query layer designed only | Implementation |

## 6. Definitions (used everywhere)
| Term | Meaning |
|---|---|
| Revenue | Completed sales, excluding tax, minus returns |
| COGS | Cost of the units sold, captured at the moment of sale |
| Gross profit | Revenue minus COGS |
| Estimated net profit | Gross profit minus recorded operating expenses and stock write-offs. Excludes income tax and depreciation |
| Cash flow | Money actually received minus money actually paid, in the period |
| Purchase expenditure | Value of goods purchased. Not an expense until sold |
| On hand | Physical units in the shop |
| Available | On hand in sellable locations, minus reservations |

## 7. Key acceptance criteria
1. Every change in quantity has a ledger record with user, time, type and reason.
2. Balances always equal the sum of the ledger.
3. Balances are never negative. Every completed offline sale is preserved; any shortfall is a separate, flagged discrepancy that only a person can resolve.
4. Sending any operation twice has one effect.
5. A user of one organization can never read or write another's data through the server.
6. A user without cost permission cannot obtain cost from the server, or read it from the laptop's stored data.
7. A location holding stock or with history cannot be hard-deleted.
8. Posted documents are never edited; corrections are reversals.
9. Nothing is reported as saved before it is durably stored on the device.
10. Supported operations work with no network, including after a browser restart.
11. Failed operations stay visible and recoverable.
12. Sync status, pending count and last sync time are visible on every screen.

## 8. Non-functional targets (proposed)
- Product search or scan under 300 ms and local save under 500 ms, with 2,000 products.
- Sync 500 pending operations without user attention.
- Design ceiling: 50,000 variants and 1,000,000 ledger rows per organization on the server.
- Usable at 360 px width; keyboard-only billing on desktop; WCAG 2.1 AA contrast.

## 9. Out of scope
Payroll, full double-entry accounting, e-commerce storefront, GST return filing, AI API calls, device-to-device sync over the local network.

## 10. Effect of offline on other devices
Until a second device syncs, it cannot see the laptop's work, and the reverse. Stock figures on any device are as of its last sync.

## 11. Reliability and recovery requirements
| ID | Requirement | Verified by |
|---|---|---|
| REC-1 | Ledger, balances, sale lines and discrepancies can be reconciled on demand and nightly | REC tests |
| REC-2 | No reconciliation changes stock without a named, audited approval | REC tests |
| SYR-1 | Sync interrupted at any step resumes with no lost or doubled operation | INT tests |
| MIG-1 | A local database upgrade preserves every pending operation, or leaves the old data intact | MIG tests |
| MIG-2 | Operations created by an earlier app version still sync | MIG tests |
| REV-1 | A revoked device cannot post operations; retired and lost devices are handled differently | REV tests |
| BKP-1 | A server restore is rehearsed, meets the recovery objectives and replays device operations | BKP drill |
| BKP-2 | A replacement laptop can import a recovery export without duplicates | BKP drill |
