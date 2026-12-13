# Conflict Resolution

## 1. Rules
1. No last-write-wins for stock or money.
2. Nothing is silently dropped or altered.
3. The server decides using its current data at processing time.
4. Operations are all-or-nothing: one bad line holds the whole transfer or receipt.
5. **Completed sales are facts and are always preserved.** If server stock is insufficient, the sale is recorded in full, the shortfall is recorded separately and flagged, and nothing resolves it automatically.
6. Every resolution records who, when and why.

## 2. Cases
| Case | Server does | Resolution offered |
|---|---|---|
| Stock-in | Applies (adds are always compatible) | none |
| Stock-out, damage, transfer, supplier return exceeds stock | Holds | Count, correct quantity, add missing stock-in then retry, discard |
| Sale exceeds server stock | Records the full sale; takes available stock; records the shortfall | Section 5 |
| Sale breaks another rule (price, permission, archived product, expired batch) | Records it; flags | Manager review |
| Count, but server stock differs from what the device saw | Holds | Recount (recommended), or approve the difference explicitly |
| Two receipts exceed a purchase order | Holds the later one | Accept as over-delivery, or correct |
| Return exceeds quantity sold | Records nothing; flags | Manager review (a refund may already be paid) |
| Duplicate SKU or barcode | Holds | Change code, or link to the existing product |
| Same record edited, different fields | Merges | none |
| Same field edited | Holds | Keep server, or apply mine |
| Location archived or product deleted elsewhere | Holds | Choose another, or restore |
| Permission revoked, or retired device | Quarantines; sales are preserved | Owner approves or rejects, with reason |
| Lost or stolen device | Refuses | Owner re-enters from trusted records |
| Stock write from non-primary device | Holds | Owner approves, or changes primary |
| Expired or unknown batch | Holds | Choose the correct batch |
| Credit limit exceeded by an offline sale | Records sale; flags | Manager follow-up |

A price changed on the server never alters a completed sale: the price charged is stored with it.

"Stock differs" can happen with one device too, for example after an earlier operation failed, or after an online correction.

## 3. Conflict record
Operation, type, reason code, plain-language message, device's view, server's view at the time, status (open / resolved), resolution, resolver, note.

Example message: *"Transfer of 5 Steel Bottle 1L from A1-02 was not applied. The server has 3 there. Your entry is saved."*

## 4. Actions
| Action | Effect | Permission |
|---|---|---|
| Retry | Same operation, re-evaluated | Actor |
| Edit and resubmit | New operation that supersedes | Actor, subject to normal limits |
| Approve difference / override | Applies with reason | Manager or above |
| Discard | Never applied; record and payload kept | Manager or above, reason required |

A resolution is itself an operation, so it can be queued offline; the server checks that the conflict is still open.

Resolving never edits ledger history. Wrong postings are reversed by new entries.

## 5. Sale stock discrepancies
Example: the server has 3, an offline sale is for 5. The sale shows 5 (revenue and receipt unchanged). The ledger removes 3. A discrepancy of 2 opens. The balance is 0, not -2.

Cost for the missing 2 is marked **provisional** until resolved.

| A person confirms | Entries posted, linked to the discrepancy |
|---|---|
| A delivery was never entered | Receipt, then outflow of the 2 sold |
| Stock existed but was not recorded | "Found stock" adjustment, then outflow of 2 |
| Wrong product was billed | Exchange or return correcting the sale |
| Cause unknown | Stays open, or a Manager closes it as unexplained with a reason; the quantity gap remains on record and in reports |

No stock-in, count or sync closes a discrepancy by itself. While one is open, later receipts may overstate stock, so the item stays badged and appears on the dashboard. A sale is never discarded. Cancelling a wrong sale is a separate, audited void or return.

`allow_stock_shortfall` controls whether counter staff may **start** a sale when the laptop shows too little stock. It does not affect the preservation of completed sales.

## 6. Inventory reconciliation
| Check | When | On mismatch |
|---|---|---|
| Ledger sum vs cached balances (server) | Nightly, after restore, on demand | Report; rebuild only on Owner approval, audited |
| Device confirmed stock vs server | After a full sync | Re-download confirmed data; outbox untouched |
| Sale lines vs outflow plus discrepancies | Nightly | Report |
| Physical count vs system | Scheduled by you | Count conflict or approved adjustment |

Every run and finding is stored. No check changes stock silently.