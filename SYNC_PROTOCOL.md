# Sync Protocol (version 1)

## 1. Operation envelope
```json
{
  "opId": "UUIDv7",
  "protocol": 1,
  "type": "stock.transfer",
  "typeVersion": 1,
  "organizationId": "...", "shopId": "...",
  "deviceId": "...", "deviceSeq": 1042,
  "actorUserId": "...",
  "occurredAt": "2027-01-10T11:32:05+05:30",
  "dependsOn": ["opId of an operation that creates something this one uses"],
  "payload": { "variantId": "...", "from": "...", "to": "...", "qty": "5.000" },
  "payloadHash": "sha-256",
  "supersedes": null
}
```
- Record IDs are generated on the device (UUIDv7), so offline records can reference each other.
- Operations describe **what happened** (move 5), never a resulting total (stock is now 12).
- Quantities and money travel as decimal strings.
- An operation is never edited after saving. A correction is a new operation that `supersedes` it.

## 2. Statuses
```
pending -> syncing -> synced
                  \-> failed (rejected | conflict) -> retried / superseded / discarded
syncing -> pending  (network or server error, or app restarted)
```
A pending operation may be "waiting" on one it depends on. Nothing is ever deleted because it failed.

## 3. Push
The laptop authenticates as the device; `actorUserId` names the person. Cost operations are sent with the unlocked user's own session.

One RPC per operation: `apply_operation(envelope, device_secret)`. Each is its own database transaction, which makes partial sync safe without extra machinery.

Server steps:
1. Authenticate the session; verify device status and secret, actor enrolment and permissions.
2. Lock the organization's sync counter (all writes for one organization are serialized).
3. Look up `opId`:
   - already applied, same hash: return the stored result (**duplicate, no effect**);
   - same ID, different hash: reject and log as a security event;
   - previously conflicted: re-evaluate only on an explicit retry.
4. Validate payload and business rules.
5. Apply ledger, balances and documents; assign `serverSeq`; write change log and audit.
6. Store the result and commit.

A completed sale is never rejected for a business reason: it is applied, with any shortfall or rule breach recorded. If its device or actor cannot be trusted, it is stored in quarantine, unposted.

A business failure rolls back the effects in a subtransaction and **commits the failure record**. A technical failure commits nothing.

| Response | Client action |
|---|---|
| `applied` or `duplicate` | Mark synced, keep `serverSeq` |
| `applied_with_issue` | Mark synced, show the linked discrepancy or conflict |
| `conflict` or `rejected` | Mark failed, store reason and server state |
| `missing_dependency` | Keep pending |
| 401 | Refresh session or ask for sign-in; keep pending |
| Network, timeout, 429, 5xx | Keep pending; retry with backoff |

Backoff: 2 s doubling to 5 minutes, with random jitter. Business failures are not retried automatically.

**Order:** ascending `deviceSeq`. A failed operation holds back only those that depend on it.

**Lost acknowledgment:** the server applied it but the reply never arrived. The device sends it again and receives `duplicate`. This gives at-least-once delivery with exactly-once effect.

## 4. Pull
`sync_pull(shop_id, device_id, epoch, cursor, limit)` returns changed rows, deletions (tombstones), `nextCursor`, `hasMore`.

- The cursor is the organization's change number. The number is taken from a locked counter, so numbers become visible in order. A plain database sequence can commit out of order and make a device skip a change.
- Each page is applied together with the new cursor in one local transaction. An interrupted pull resumes safely.
- Data is filtered by the syncing user's permissions; a permission change forces a fresh download.
- A fresh download never clears the outbox.

## 5. Sync cycle
Triggers: app start, connectivity restored, after a local save (short delay), every 5 minutes, **Sync now**.

`acquire lock -> check server -> push -> pull -> upload files -> write sync history`

## 6. Server epoch (after a server restore)
The server holds an `epoch` ID. A restored database contains the **old** value, so the restore procedure must set a new one **before devices reconnect**. As a second check, a device pauses if the server's change number is lower than its cursor.

Devices keep applied operations for **35 days**. On a new epoch a device pauses, re-sends retained operations in order (duplicates are harmless), runs reconciliation, then downloads afresh. A restore to a point older than 35 days cannot be fully replayed. Online-only administrative changes are not replayed.

## 7. Time
`occurredAt` is the business time from the device; `recordedAt` and `serverSeq` come from the server and set processing order. Each sync measures clock difference; over 5 minutes raises a warning.

## 8. Document numbers
Assigned on the device inside the local save: `A/26-27/000123` (series / financial year / number, at most 16 characters). The server enforces uniqueness. CGST Rule 46(b) permits multiple series, each unique in the financial year; an accountant should confirm the format before GST invoices are issued.

## 9. Recovery export
- File: all unsynced operations and images, with device ID and checksum, encrypted with a passphrase.
- Manual from the Sync Centre; automatic to a chosen folder or USB drive where the browser allows file access.
- Import: online, by Owner or Admin, on the same or a replacement device. Original `opId`s are kept, so importing twice has no extra effect.

## 10. Interrupted sync recovery
| Interruption | Required behaviour |
|---|---|
| Closed or crashed while `syncing` | On start, those return to `pending` and are re-sent with the same `opId` |
| Reply lost after commit | `duplicate` returns the stored result |
| Stopped mid-push | Acknowledged ones stay synced; the rest continue in order |
| Stopped mid-pull | Page and cursor are saved together, so it resumes from the last full page |
| File upload stopped | Restarted; the record keeps the local file until the upload is confirmed |
| Abandoned sync lock | The browser releases it when the tab closes |

After any recovery, shown quantities must still equal confirmed balances plus unconfirmed effects.