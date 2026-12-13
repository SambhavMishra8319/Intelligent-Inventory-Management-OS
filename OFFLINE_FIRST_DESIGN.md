# Offline-First Design

## 1. Principle
The screen reads from and writes to the device. The network is used only to synchronize. There is **one write path, online or offline**: every business change becomes an operation in the local outbox.

## 2. Components
| Part | Job |
|---|---|
| App shell (service worker, Serwist) | Serves pages, scripts, fonts and icons with no network |
| Local database (Dexie) | Synced data, pending operations, their local effects |
| Command layer | Validates input and writes operation plus effects in one local transaction |
| Sync engine | Pushes operations, pulls changes, records results |
| Supabase | Authoritative data, validation, conflict detection |

The service worker caches **files only**. It never caches API responses; business data lives only in Dexie.

## 3. Data flow
```
User action
  -> command layer: Zod validation + local rules (e.g. enough local stock)
  -> ONE Dexie transaction (durability "strict"): outbox row + local effects
  -> commit succeeds -> "Saved on this device"
  -> sync engine (now or later) -> apply_operation() on server
  -> acknowledgment -> operation "synced"
  -> pull changes -> confirmed data replaces the local effect
```
If the local commit fails (disk full, storage blocked), the form stays filled and shows an error. Success is never shown before the commit.

The UI uses two different words: **Saved** (on this device) and **Synced** (on the server).

## 4. Local database
One database per organization per device: `smartshop_<orgId>`.

| Store | Contents |
|---|---|
| `products, variants, barcodes, categories, brands, units, tax*, locations, batches` | Last confirmed server rows, plus offline-created rows marked pending |
| `balances` | **Server-confirmed** quantities by location, batch and condition |
| `discrepancies` | Open sale shortfalls |
| `cost_vault` | Encrypted cost data (section 10) |
| `local_effects` | Quantity changes from operations not yet reflected in `balances` |
| `documents` | Recent sales, receipts, counts (90 days) |
| `outbox` | Operations and their status |
| `conflicts`, `sync_log` | Open conflicts and sync history |
| `uploads` | Images waiting to upload |
| `meta` | Device identity, cursor, server epoch, document counters, schema version |

`shown quantity = confirmed balance + sum of local effects`, never below zero. An item with an open shortfall shows an "unreconciled" badge and the quantity short.

An effect is removed only once the pulled cursor has passed that operation's server sequence, so nothing is counted twice or briefly lost.

## 5. What works offline
| Works offline | Needs internet |
|---|---|
| Browse and search products and locations, view stock | First sign-in and first download |
| Add and edit products, locations, suppliers, customers | Registering a device, adding a user to it |
| Stock in/out, transfer, adjust, damage, count | Users, roles, organization settings |
| Purchase orders, receiving, returns, expenses (Phase 5) | Password reset |
| Sales and returns (Phase 5) | History older than the local window, full-history reports |
| Approvals, by an approver's PIN on the same laptop | CSV import (first version) |

Offline reports and profit are **estimates** from local data and are labelled so.

## 6. Next.js constraint
Server Components and Server Actions need a server, so operational screens do not use them for data.
- Screens are client components reading Dexie (`useLiveQuery`).
- Routes are fixed and precached. Record IDs go in the query string (`/products/view?id=...`), so a product created offline opens without a server.
- Sign-in, device setup and administration remain ordinary online pages.
- The service worker is tested in production builds. Phase 1 starts with a short proof that reload and navigation work fully offline.

## 7. Durability
- Install as a PWA in Chrome or Edge and call `navigator.storage.persist()`. Show a permanent warning if it is refused.
- Persistence stops automatic eviction. It does **not** stop someone clearing site data, deleting the browser profile, or a disk failing.
- Private windows are refused.
- Only one tab syncs at a time (Web Locks).
- App updates never activate mid-task. Local schema upgrades must preserve the outbox, and the server accepts older operation versions.
- Sync runs while the app is open. Browser background sync is not relied on.

## 8. Device registration
1. Owner or Admin signs in online on the laptop and chooses organization and shop.
2. The app generates a device ID. The server registers it and returns a random device secret (stored hashed on the server).
3. The device receives a short series code (for example `A`) used in document numbers, and its **own sign-in identity** with sync permission only and no cost access.
4. It downloads an initial snapshot and records the cursor.
5. It asks for persistent storage and offers a recovery-export folder.
6. The first shop device becomes the **primary writing device**.

Each staff member signs in online once on the device and sets a PIN.

| Event | Behaviour |
|---|---|
| Another device added (later) | Own ID, secret, database, outbox, cursor, series |
| Primary changed | Online, by Owner. Sync or export the old device first |
| Device revoked | See section 14 |
| Browser data lost or machine replaced | New registration and **new series**, so numbers are never reused |

While only one device may write stock, the server enforces it: stock operations from any other device are held as conflicts.

## 9. Offline authentication
- Staff sign in online once on the device and set a PIN. Offline, the PIN unlocks the app and selects the acting user.
- **The laptop keeps only the device identity signed in.** Owner and Admin sessions are not saved on it, because anyone at the machine could reuse them to read cost data from the server. Admin pages hold that session in memory only.
- PINs are stored as slow salted hashes, with attempt delays. The app locks after inactivity.
- An expired session never deletes data. Sync resumes after sign-in.
- Offline limit (proposed): warning after 7 days without sync; after 14 days the Owner PIN is needed to continue (Q4).
- Role changes and revocations take effect only when the device next connects.
- The server checks that the acting user is enrolled and still permitted. **Which user acted, and offline PIN approvals, are reported by the device.** Someone who tampers with the laptop could forge them.

## 10. Protecting cost data
Server rules protect only the server. Anything downloaded to the laptop needs its own protection.

**What is protected:** average and last cost, supplier prices, purchase amounts, sale cost, profit, valuation, supplier invoice images.

| Rule | Detail |
|---|---|
| Separate store | Cost data exists only in `cost_vault`, never in ordinary stores, caches, logs or indexes |
| Encryption | AES-GCM with a random data key (Web Crypto). The key is wrapped for each user with `cost.view` using a key derived from a **passphrase**, not the short PIN |
| Unlock | Key held in memory only; cleared on lock, user switch or inactivity |
| Download | Cost rows come only through the unlocked user's session, with a separate cost cursor so nothing is skipped |
| Entry | Only an unlocked, permitted user can enter cost. Others record quantities; cost is added later (`cost.assign`) |
| Upload | Cost operations are stored encrypted in the outbox and sync when the vault is unlocked and online. They show as pending until then |
| Export | Cost stays encrypted inside the recovery file, with the wrapped keys |
| Forgotten passphrase | Synced cost is downloaded again; unsynced cost entries must be re-entered |
| Opt-out | Owner can set "keep cost off this laptop". Cost is then entered and viewed online on another device |

**Limits.** While the vault is unlocked, malicious software, a keylogger or a script injected into the app can read it. Selling prices, quantities, customers and sales remain **unencrypted** in IndexedDB. The pilot therefore also requires disk encryption, a password-protected account used only for the shop with screen lock, a strict Content Security Policy and no third-party scripts.

## 11. Logout
| Action | Effect |
|---|---|
| Lock / switch user | Data stays; PIN needed |
| Sign out of account | Session cleared; data and outbox stay locked |
| Remove this device | Allowed when nothing is pending. Otherwise: sync, or export **and** type a confirmation |

## 12. Sync status, visible on every screen
Indicator (Offline / Pending / Syncing / Synced / Needs attention), pending count, failed count, last successful sync, **Sync now** button. It opens a Sync Centre with operations, plain-language errors, actions, history and export. A warning appears if unsynced work is older than 24 hours.

Connectivity is judged by a real server request, not `navigator.onLine`.

## 13. Schema migrations with pending operations
1. Local schema changes are numbered Dexie versions. Released versions are never edited.
2. A migration never deletes or rewrites outbox payloads. The server translates old operation versions.
3. Before upgrading with unsynced work, the app syncs if it can, otherwise writes a recovery export.
4. The upgrade is one transaction: it completes fully or leaves the old data intact.
5. If it fails, a minimal recovery screen allows export of unsynced work without the new schema.
6. A new app version activates on restart, never during a task.
7. Server support for an operation version is removed only when no active device reports pending work of that version.
8. Rolling back the app must not require a local schema downgrade; fix forward.

## 14. Device revocation
| | Retired or replaced | Lost or stolen |
|---|---|---|
| Server | Device identity limited to uploading into quarantine | Identity disabled; all calls refused |
| Pending operations | Uploaded, held for Owner review | Not accepted. Recover from an export the Owner trusts |
| Laptop, at next contact | Locks; export still possible | Locks |

Every RPC checks device status, so an unexpired token is not enough. **An offline laptop cannot be locked or wiped remotely;** disk encryption is the protection. Revocation is audited, and the replacement gets a new identity and number series.