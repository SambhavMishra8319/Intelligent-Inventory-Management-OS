import type { SupabaseClient } from "@supabase/supabase-js";
import { COST_ENTITIES, ENTITY_STORES, SCHEMA_VERSION, getMeta, setMeta, type DeviceRecord, type OutboxRow, type ShopDB } from "./db";
import type { ApplyResult, OpEnvelope } from "./envelope";
import { recoverInterrupted, APP_VERSION } from "./commands";
import { pruneEffects } from "./projection";
import { decryptPayload, putCostRows, vaultUnlocked } from "./vault";
import { forgetSent, queuedErrors, type ClientError } from "./errors";

/** Stores whose rows the server creates with its own ids (see dropReplacedProvisionalRows). */
// shop_variant_settings: the server upserts by (shop, variant) under its own id, so the device copy is provisional too
export const SERVER_ID_STORES = ["sale_payments", "product_barcodes", "shop_variant_settings", "notification_states", "notification_settings"];

/** SYNC_PROTOCOL v1 client: push in device order, then pull by cursor; every step resumable. */

export interface PullChange { e: string; id: string; a: "upsert" | "delete"; s: number; row: Record<string, unknown> | null }
export interface PullPage {
  epoch: string; headSeq: number; changes: PullChange[]; nextCursor: number; hasMore: boolean; serverTime: string;
  cursorAhead?: boolean; deviceStatus?: string; resyncRequired?: boolean;
}

export type TransportErrorKind = "network" | "auth" | "denied" | "server";
export class TransportError extends Error {
  constructor(readonly kind: TransportErrorKind, message: string) { super(message); }
}

export interface Transport {
  apply(env: OpEnvelope, secret: string): Promise<ApplyResult>;
  pull(a: { device: string; secret: string; cursor: number; limit: number; meta: Record<string, unknown>; costs: boolean }): Promise<PullPage>;
  ping(device: string, secret: string): Promise<{ epoch: string; headSeq: number; serverTime: string; deviceStatus: string }>;
  deviceStatus(device: string, secret: string): Promise<{ status: string; reason?: string }>;
  upload?(path: string, blob: Blob, contentType: string): Promise<void>;
  reauth?(): Promise<void>;
  /** Asks the server to bring this shop's notifications up to date (D57); they then arrive with the pull. */
  refreshNotifications?(device: string, secret: string): Promise<{ scanned: boolean }>;
  /** Sends browser errors kept on this device (D61). */
  reportErrors?(device: string, secret: string, errors: ClientError[]): Promise<{ accepted: number; dropped: number }>;
}

export function classify(err: unknown): TransportError {
  if (err instanceof TransportError) return err;
  const e = err as { message?: string; code?: string; status?: number; name?: string };
  const msg = e?.message ?? String(err);
  if (e?.name === "TypeError" || /fetch failed|Failed to fetch|NetworkError|ECONNREFUSED|network|timeout|aborted/i.test(msg)) {
    return new TransportError("network", msg);
  }
  if (/JWT|jwt expired|not_authenticated|Invalid Refresh Token|401|permission denied for function/i.test(msg) || e?.status === 401 || e?.code === "PGRST301") {
    return new TransportError("auth", msg);
  }
  if (/device_revoked|device_retired|device_auth_failed|device_scope_mismatch/.test(msg)) return new TransportError("denied", msg);
  return new TransportError("server", msg);
}

export function supabaseTransport(client: SupabaseClient, reauth?: () => Promise<void>): Transport {
  const call = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    let res;
    try {
      res = await client.rpc(fn, args);
    } catch (e) { throw classify(e); }
    if (res.error) throw classify(res.error);
    return res.data as T;
  };
  return {
    apply: (env, secret) => call<ApplyResult>("apply_operation", { p_op: env, p_device_secret: secret }),
    pull: (a) => call<PullPage>("sync_pull", { p_device: a.device, p_secret: a.secret, p_cursor: a.cursor, p_limit: a.limit,
      p_meta: a.meta, p_costs: a.costs }),
    ping: (d, s) => call("sync_ping", { p_device: d, p_secret: s }),
    deviceStatus: (d, s) => call("device_status", { p_device: d, p_secret: s }),
    refreshNotifications: (d, s) => call("notifications_refresh", { p_device: d, p_secret: s }),
    reportErrors: (d, s, errors) => call("report_client_errors", { p_device: d, p_secret: s, p_errors: errors }),
    upload: async (path, blob, contentType) => {
      const { error } = await client.storage.from("product-images").upload(path, blob, { contentType, upsert: false });
      if (error) throw classify(error);
    },
    reauth,
  };
}

export interface SyncReport {
  ok: boolean;
  offline: boolean;
  pushed: number;
  failed: number;
  waiting: number;
  pulled: number;
  message?: string;
  deviceStatus?: string;
}

export const RETAIN_SYNCED_DAYS = 35;
export function backoffMs(attempts: number, rand = Math.random()) {
  const base = Math.min(2000 * 2 ** Math.max(0, attempts - 1), 300_000);
  return Math.round(base * (0.75 + rand * 0.5));
}

type Listener = (s: EngineState) => void;
export interface EngineState { running: boolean; lastReport: SyncReport | null; lastRunAt: string | null }

export class SyncEngine {
  private running = false;
  private listeners = new Set<Listener>();
  state: EngineState = { running: false, lastReport: null, lastRunAt: null };

  constructor(
    private db: ShopDB,
    private device: DeviceRecord,
    private transport: Transport,
    /** user session transport for cost operations and cost pulls; null when no cost user is signed in online */
    private costTransport: () => Transport | null = () => null,
    private opts: { pageSize?: number; now?: () => number; onEpochChange?: () => void } = {},
  ) {}

  subscribe(fn: Listener) { this.listeners.add(fn); fn(this.state); return () => { this.listeners.delete(fn); }; }
  private emit(patch: Partial<EngineState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach((l) => l(this.state)); }
  private now() { return this.opts.now ? this.opts.now() : Date.now(); }

  /** One sync cycle. Only one runs at a time across tabs (Web Locks) and within a tab. */
  async run(trigger = "manual"): Promise<SyncReport> {
    const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    if (locks) {
      const r = await locks.request("smartshop-sync", { ifAvailable: true }, async (lock) => lock ? this.runLocked(trigger) : null);
      return r ?? { ok: false, offline: false, pushed: 0, failed: 0, waiting: 0, pulled: 0, message: "Another tab is syncing" };
    }
    return this.runLocked(trigger);
  }

  private async runLocked(trigger: string): Promise<SyncReport> {
    if (this.running) return { ok: false, offline: false, pushed: 0, failed: 0, waiting: 0, pulled: 0, message: "Already syncing" };
    this.running = true;
    this.emit({ running: true });
    const report: SyncReport = { ok: false, offline: false, pushed: 0, failed: 0, waiting: 0, pulled: 0 };
    try {
      await recoverInterrupted(this.db);
      const { deviceId, secret } = this.device;
      let ping;
      try {
        ping = await this.withAuth(() => this.transport.ping(deviceId, secret));
      } catch (e) {
        const te = classify(e);
        if (te.kind === "denied") return await this.handleDenied(report);
        report.offline = te.kind === "network";
        report.message = te.kind === "network" ? "Offline: server not reachable" : te.message;
        return report;
      }
      await setMeta(this.db, "clockSkewMs", Date.parse(ping.serverTime) - this.now());
      const epoch = await getMeta<string | null>(this.db, "epoch", null);
      const cursor = await getMeta<number>(this.db, "cursor", 0);
      if ((epoch && epoch !== ping.epoch) || cursor > ping.headSeq) {
        await this.handleEpochChange(ping.epoch);
      } else if (!epoch) {
        await setMeta(this.db, "epoch", ping.epoch);
      }

      await this.push(report);
      if (report.offline) return report;
      await this.refreshNotifications(report);
      if (report.offline) return report;
      await this.pull(report);
      if (report.offline) return report;
      await this.removeRevokedPeople();
      await this.pullCosts();
      await this.uploads();
      await this.housekeeping();
      await this.reportErrors();
      report.ok = report.failed === 0;
      await setMeta(this.db, "lastSyncAt", new Date(this.now()).toISOString());
      await setMeta(this.db, "lastSyncError", null);
      return report;
    } catch (e) {
      const te = classify(e);
      report.offline = te.kind === "network";
      report.message = te.message;
      await setMeta(this.db, "lastSyncError", te.message);
      return report;
    } finally {
      await this.db.sync_log.add({ at: new Date(this.now()).toISOString(), kind: trigger, ok: report.ok,
        detail: JSON.stringify({ pushed: report.pushed, failed: report.failed, pulled: report.pulled, waiting: report.waiting,
          offline: report.offline, message: report.message }) }).catch(() => undefined);
      this.running = false;
      this.emit({ running: false, lastReport: report, lastRunAt: new Date(this.now()).toISOString() });
    }
  }

  private async withAuth<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) {
      const te = classify(e);
      if (te.kind === "auth" && this.transport.reauth) { await this.transport.reauth(); return fn(); }
      throw te;
    }
  }

  private async handleDenied(report: SyncReport): Promise<SyncReport> {
    try {
      const st = await this.transport.deviceStatus(this.device.deviceId, this.device.secret);
      await setMeta(this.db, "deviceStatus", st.status);
      report.deviceStatus = st.status;
      report.message = st.status === "active" ? "Device authentication failed" : `This device was ${st.status}.`;
    } catch (e) {
      report.message = classify(e).message;
    }
    return report;
  }

  /** Server restored (new epoch or cursor ahead): replay retained operations, then download afresh. Outbox is never cleared. */
  private async handleEpochChange(newEpoch: string) {
    const since = new Date(this.now() - RETAIN_SYNCED_DAYS * 86400_000).toISOString();
    await this.db.transaction("rw", [this.db.outbox, this.db.meta, this.db.effects, ...Object.keys(ENTITY_STORES).map((t) => this.db.table(t))], async () => {
      await this.db.outbox.where("status").equals("synced").filter((o) => o.createdAt >= since)
        .modify({ status: "pending", attempts: 0, nextAttemptAt: 0 });
      await this.db.effects.toCollection().modify({ serverSeq: null });
      for (const t of Object.keys(ENTITY_STORES)) await this.db.table(t).filter((r) => !r._op).delete();
      await this.db.meta.bulkPut([{ key: "epoch", value: newEpoch }, { key: "cursor", value: 0 }, { key: "costCursor", value: 0 },
        { key: "epochChangedAt", value: new Date(this.now()).toISOString() }]);
    });
    this.opts.onEpochChange?.();
  }

  private async push(report: SyncReport) {
    const now = this.now();
    const rows = await this.db.outbox.where("status").equals("pending").sortBy("seq");
    for (const row of rows) {
      if ((row.nextAttemptAt ?? 0) > now) { report.waiting++; continue; }
      const blocked = await this.blockedBy(row);
      if (blocked) {
        report.waiting++;
        await this.db.outbox.update(row.seq, { lastError: blocked });
        continue;
      }
      let env = row.envelope!;
      let transport = this.transport;
      if (row.cipher) {
        const ct = this.costTransport();
        if (!ct || !vaultUnlocked()) {
          report.waiting++;
          await this.db.outbox.update(row.seq, { lastError: "Waiting: a cost user must unlock the vault and sign in online" });
          continue;
        }
        env = { ...env, payload: await decryptPayload<Record<string, unknown>>(row.cipher) };
        transport = ct;
      }
      // retry flag: re-evaluate a failed operation the user chose to retry
      if (row.attempts > 0 && row.result && ["conflict", "rejected"].includes(String(row.result.status))) env = { ...env, retry: true };
      await this.db.outbox.update(row.seq, { status: "syncing" });
      let res: ApplyResult;
      try {
        res = await (transport === this.transport ? this.withAuth(() => transport.apply(env, this.device.secret))
          : transport.apply(env, this.device.secret));
      } catch (e) {
        const te = classify(e);
        const attempts = row.attempts + 1;
        await this.db.outbox.update(row.seq, { status: "pending", attempts, lastError: te.message,
          nextAttemptAt: te.kind === "network" ? 0 : now + backoffMs(attempts) });
        if (te.kind === "network") { report.offline = true; report.message = "Offline: server not reachable"; return; }
        if (te.kind === "denied") { await this.handleDenied(report); return; }
        continue;
      }
      await this.recordResult(row, res, report);
    }
  }

  private async blockedBy(row: OutboxRow): Promise<string | null> {
    for (const dep of row.dependsOn) {
      const d = await this.db.outbox.where("opId").equals(dep).first();
      if (!d) continue;
      if (d.status === "failed") return "Waiting: an operation it depends on needs attention";
      if (d.status === "pending" || d.status === "syncing") return "Waiting for an earlier operation";
    }
    return null;
  }

  async recordResult(row: OutboxRow, res: ApplyResult, report: SyncReport) {
    const failedStatuses = ["conflict", "rejected", "quarantined"];
    const effective = res.status === "duplicate" ? String(res.originalStatus ?? "applied") : res.status;
    await this.db.transaction("rw", this.db.outbox, this.db.effects, async () => {
      if (res.status === "missing_dependency") {
        await this.db.outbox.update(row.seq, { status: "pending", lastError: "Waiting for an earlier operation on the server",
          nextAttemptAt: this.now() + 5000 });
        report.waiting++;
      } else if (failedStatuses.includes(effective)) {
        await this.db.outbox.update(row.seq, { status: "failed", result: res, lastError: res.message ?? res.reason ?? effective,
          attempts: row.attempts + 1 });
        await this.db.effects.where("opId").equals(row.opId).modify({ active: 0 });
        report.failed++;
      } else {
        const serverSeq = Number(res.serverSeq ?? 0) || null;
        await this.db.outbox.update(row.seq, { status: "synced", result: res, serverSeq, lastError: null,
          syncedAt: new Date(this.now()).toISOString(), attempts: row.attempts + 1 });
        await this.db.effects.where("opId").equals(row.opId).modify({ serverSeq, active: 1 });
        report.pushed++;
      }
    });
  }

  async pull(report: SyncReport, full = false) {
    const pageSize = this.opts.pageSize ?? 500;
    let cursor = full ? 0 : await getMeta<number>(this.db, "cursor", 0);
    for (let i = 0; i < 10_000; i++) {
      const pending = await this.db.outbox.where("status").anyOf("pending", "syncing").count();
      let page: PullPage;
      try {
        page = await this.withAuth(() => this.transport.pull({ device: this.device.deviceId, secret: this.device.secret, cursor,
          limit: pageSize, costs: false, meta: { appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION, pendingCount: pending,
            deviceTime: new Date(this.now()).toISOString() } }));
      } catch (e) {
        const te = classify(e);
        if (te.kind === "network") { report.offline = true; return; }
        throw te;
      }
      if (page.cursorAhead) { await this.handleEpochChange(page.epoch); cursor = 0; continue; }
      await this.applyPage(page);
      report.pulled += page.changes.length;
      cursor = page.nextCursor;
      if (!page.hasMore) { await this.dropReplacedProvisionalRows(cursor); break; }
    }
    await pruneEffects(this.db, cursor);
  }

  /**
   * For stores where the server creates rows with its own ids (payments of a sale or a return, barcodes), the device's
   * provisional copies would stay next to the server's rows and be counted twice. Once the pull has caught up, copies made
   * by operations that are no longer pending or failed are dropped; the server's rows have replaced them.
   */
  private async dropReplacedProvisionalRows(cursor: number) {
    const open = new Set((await this.db.outbox.where("status").anyOf("pending", "syncing", "failed").toArray()).map((o) => o.opId));
    const seq = new Map((await this.db.outbox.where("status").equals("synced").toArray()).map((o) => [o.opId, o.serverSeq ?? null]));
    await this.db.transaction("rw", SERVER_ID_STORES.map((t) => this.db.table(t)), async () => {
      for (const t of SERVER_ID_STORES) {
        await this.db.table(t).filter((r) => typeof r._op === "string" && !open.has(r._op) && (seq.get(r._op) ?? 0) <= cursor).delete();
      }
    });
  }

  /**
   * Notifications are derived on the server after this device's work has arrived, then pulled like any record. A server
   * error here never fails the sync (notifications are advisory); it is logged in the Sync Centre history.
   */
  private async refreshNotifications(report: SyncReport) {
    if (!this.transport.refreshNotifications) return;
    try {
      await this.withAuth(() => this.transport.refreshNotifications!(this.device.deviceId, this.device.secret));
    } catch (e) {
      const te = classify(e);
      if (te.kind === "network") { report.offline = true; report.message = "Offline: server not reachable"; return; }
      await this.db.sync_log.add({ at: new Date(this.now()).toISOString(), kind: "notifications", ok: false, detail: te.message })
        .catch(() => undefined);
    }
  }

  /** Browser errors kept on the device go to the server last; a failure leaves them queued and never fails the sync (D61). */
  private async reportErrors() {
    if (!this.transport.reportErrors) return;
    try {
      const queued = await queuedErrors(this.db);
      if (!queued.length) return;
      await this.withAuth(() => this.transport.reportErrors!(this.device.deviceId, this.device.secret, queued));
      await forgetSent(this.db, queued);
    } catch { /* kept for the next sync */ }
  }

  /** One page and its cursor are written together, so an interrupted pull resumes from the last full page. */
  async applyPage(page: PullPage) {
    const stores = new Set(Object.keys(ENTITY_STORES));
    const tables = [...new Set(page.changes.map((c) => c.e).filter((e) => stores.has(e)))].map((t) => this.db.table(t));
    await this.db.transaction("rw", [this.db.meta, ...tables], async () => {
      for (const c of page.changes) {
        if (!stores.has(c.e)) continue;   // unknown to this app version: skipped safely
        if (c.a === "delete" || !c.row) await this.db.table(c.e).delete(c.id);
        else await this.db.table(c.e).put(c.row);
      }
      await this.db.meta.bulkPut([{ key: "cursor", value: page.nextCursor }, { key: "epoch", value: page.epoch },
        { key: "headSeq", value: page.headSeq }]);
    });
  }

  /**
   * People removed from this device, or disabled in the business, lose their PIN here once the pull has caught up, so they
   * can no longer unlock it (D66). Their unsent work stays in the outbox and is held for review by the server.
   */
  private async removeRevokedPeople() {
    const { local_users } = this.db;
    await this.db.transaction("rw", local_users, this.db.table("device_users"), this.db.table("memberships"), async () => {
      for (const u of await local_users.toArray()) {
        const enrolment = (await this.db.table("device_users").where("user_id").equals(u.userId).toArray()).find((d) => d.device_id === this.device.deviceId);
        const member = await this.db.table("memberships").where("user_id").equals(u.userId).first();
        if (enrolment?.revoked_at || (member && member.status !== "active")) await local_users.delete(u.userId);
      }
    });
  }

  private async pullCosts() {
    const ct = this.costTransport();
    if (!ct || !vaultUnlocked()) return;
    let cursor = await getMeta<number>(this.db, "costCursor", 0);
    for (let i = 0; i < 10_000; i++) {
      const page = await ct.pull({ device: this.device.deviceId, secret: this.device.secret, cursor, limit: 500, costs: true, meta: {} });
      const byEntity = new Map<string, { rows: { id: string }[]; dels: string[] }>();
      for (const c of page.changes) {
        if (!(COST_ENTITIES as readonly string[]).includes(c.e)) continue;
        const g = byEntity.get(c.e) ?? { rows: [], dels: [] };
        if (c.a === "delete" || !c.row) g.dels.push(c.id); else g.rows.push(c.row as { id: string });
        byEntity.set(c.e, g);
      }
      const recs: import("./db").VaultRecord[] = [], dels: string[] = [];
      for (const [e, g] of byEntity) { const r = await putCostRows(this.db, e, g.rows, g.dels); recs.push(...r.recs); dels.push(...r.deleteIds); }
      await this.db.transaction("rw", this.db.cost_vault, this.db.meta, async () => {
        if (recs.length) await this.db.cost_vault.bulkPut(recs);
        if (dels.length) await this.db.cost_vault.bulkDelete(dels);
        await this.db.meta.put({ key: "costCursor", value: page.nextCursor });
      });
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
  }

  private async uploads() {
    if (!this.transport.upload) return;
    const ups = await this.db.uploads.where("status").equals("pending").toArray();
    for (const u of ups) {
      try {
        await this.transport.upload(u.path, u.blob, u.contentType);
        await this.db.uploads.update(u.id, { status: "done" });
      } catch (e) {
        // a retry after a lost response: the file is already there (paths are never reused)
        if (/already exists|Duplicate/i.test(String((e as Error)?.message ?? e))) { await this.db.uploads.update(u.id, { status: "done" }); continue; }
        const te = classify(e);
        await this.db.uploads.update(u.id, { attempts: u.attempts + 1, status: u.attempts + 1 >= 10 ? "failed" : "pending" });
        if (te.kind === "network") return;
      }
    }
    // uploaded files are kept locally until confirmed; done ones can be dropped
    await this.db.uploads.where("status").equals("done").delete();
  }

  private async housekeeping() {
    const before = new Date(this.now() - RETAIN_SYNCED_DAYS * 86400_000).toISOString();
    await this.db.outbox.where("status").equals("synced").filter((o) => (o.syncedAt ?? o.createdAt) < before).delete();
    const logs = await this.db.sync_log.count();
    if (logs > 500) {
      const old = await this.db.sync_log.orderBy("id").limit(logs - 500).primaryKeys();
      await this.db.sync_log.bulkDelete(old);
    }
  }

  /** Full re-download of confirmed data; the outbox and unconfirmed effects are untouched. */
  async redownload() {
    await this.db.transaction("rw", [this.db.meta, ...Object.keys(ENTITY_STORES).map((t) => this.db.table(t))], async () => {
      for (const t of Object.keys(ENTITY_STORES)) await this.db.table(t).filter((r) => !r._op).delete();
      await this.db.meta.put({ key: "cursor", value: 0 });
    });
    return this.run("redownload");
  }
}

/** User actions from the Sync Centre */
export async function retryOperation(db: ShopDB, seq: number) {
  await db.transaction("rw", db.outbox, db.effects, async () => {
    const row = await db.outbox.get(seq);
    if (!row || row.status !== "failed") return;
    await db.outbox.update(seq, { status: "pending", nextAttemptAt: 0, lastError: null });
    await db.effects.where("opId").equals(row.opId).modify({ active: 1 });
  });
}
