import { beforeEach, describe, expect, it } from "vitest";
import Dexie from "dexie";
import { ShopDB, balanceKey, getMeta, type DeviceRecord } from "@/offline/db";
import { commit, recoverInterrupted, SaveError, type ActorSession } from "@/offline/commands";
import { project, loadProjection } from "@/offline/projection";
import { SyncEngine, TransportError, backoffMs, retryOperation, type PullPage, type Transport } from "@/offline/sync";
import { checkPin, setPin, lockoutMs } from "@/offline/pin";
import { createOrJoinVault, lockVault, unlockVault, readCosts, putCostRows, vaultUnlocked, resetVault } from "@/offline/vault";
import type { ApplyResult, OpEnvelope } from "@/offline/envelope";
import { uuidv7 } from "@/lib/ids";

let db: ShopDB;
const S: ActorSession = { orgId: "org", shopId: "shop", deviceId: "dev", seriesCode: "A", userId: "user" };
const DEV: DeviceRecord = { key: "device", deviceId: "dev", secret: "s", email: "e", seriesCode: "A", organizationId: "org",
  shopId: "shop", registeredAt: "" };

beforeEach(async () => {
  lockVault();
  db = new ShopDB("test_" + uuidv7());
  await db.open();
});

/** In-memory fake server implementing the protocol's observable behaviour. */
class FakeServer implements Transport {
  applied = new Map<string, ApplyResult>();
  seq = 0;
  epoch = "e1";
  offline = false;
  failNextAfterCommit = 0;      // simulate lost acknowledgment
  conflictTypes = new Set<string>();
  changes: PullPage["changes"] = [];
  calls: string[] = [];
  async apply(env: OpEnvelope): Promise<ApplyResult> {
    if (this.offline) throw new TransportError("network", "Failed to fetch");
    this.calls.push(env.type);
    const prev = this.applied.get(env.opId);
    if (prev && !(env.retry && prev.status === "conflict")) return { ...prev, status: "duplicate", originalStatus: prev.status };
    const s = ++this.seq;
    const res: ApplyResult = this.conflictTypes.has(env.type)
      ? { status: "conflict", reason: "insufficient_stock", message: "The server has 3 there.", serverSeq: s }
      : { status: "applied", serverSeq: s };
    this.applied.set(env.opId, res);
    if (res.status === "applied") for (const l of (env.payload.lines as { variantId: string; locationId: string; qty: string }[] | undefined) ?? []) {
      this.changes.push({ e: "inventory_balances", id: l.locationId + l.variantId, a: "upsert", s,
        row: { id: l.locationId + l.variantId, location_id: l.locationId, variant_id: l.variantId, batch_id: null,
          condition: "sellable", qty: l.qty, change_seq: s } });
    }
    if (this.failNextAfterCommit > 0) { this.failNextAfterCommit--; throw new TransportError("network", "timeout"); }
    return res;
  }
  async pull(a: { cursor: number; limit: number }): Promise<PullPage> {
    if (this.offline) throw new TransportError("network", "Failed to fetch");
    const ch = this.changes.filter((c) => c.s > a.cursor).slice(0, a.limit);
    const next = ch.length ? ch[ch.length - 1].s : Math.max(a.cursor, this.seq);
    return { epoch: this.epoch, headSeq: this.seq, changes: ch, nextCursor: next,
      hasMore: this.changes.some((c) => c.s > next), serverTime: new Date().toISOString() };
  }
  async ping() {
    if (this.offline) throw new TransportError("network", "Failed to fetch");
    return { epoch: this.epoch, headSeq: this.seq, serverTime: new Date().toISOString(), deviceStatus: "active" };
  }
  async deviceStatus() { return { status: "active" }; }
}

const stockIn = (qty: string, loc = "L1", variant = "V1") => commit(db, S, {
  type: "stock.in", payload: { documentId: uuidv7(), lines: [{ variantId: variant, locationId: loc, qty }] }, summary: "in",
  effects: [{ locationId: loc, variantId: variant, delta: qty }] });

describe("durable outbox (criteria 9, 11)", () => {
  it("stores operation and effects atomically with increasing device sequence", async () => {
    const a = await stockIn("5");
    const b = await stockIn("2");
    const rows = await db.outbox.toArray();
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
    expect(rows[0].opId).toBe(a.opId);
    expect(rows[1].envelope!.deviceSeq).toBe(2);
    expect(await db.effects.where("opId").equals(b.opId).count()).toBe(1);
    expect(rows[0].envelope!.payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a failed save stores nothing and reports an error (no false success)", async () => {
    await expect(commit(db, S, { type: "x", payload: {}, summary: "", rows: [{ entity: "no_such_store", row: { id: "1" } }] }))
      .rejects.toBeInstanceOf(Error);
    await expect(commit(db, S, { type: "stock.in", payload: {}, summary: "", effects: [{ locationId: "L", variantId: "V", delta: "1" }],
      prepare: async () => { throw new Error("disk full"); } })).rejects.toBeInstanceOf(SaveError);
    expect(await db.outbox.count()).toBe(0);
    expect(await db.effects.count()).toBe(0);
    expect(await getMeta(db, "deviceSeq", 0)).toBe(0);
  });

  it("document counters are allocated inside the same transaction", async () => {
    for (let i = 0; i < 3; i++) await commit(db, S, { type: "sale.complete", payload: {}, summary: "sale",
      prepare: async (tx) => { tx.payload.documentNo = `A/26-27/${await tx.nextCounter("doc:sale:26-27")}`; } });
    const nos = (await db.outbox.toArray()).map((r) => r.envelope!.payload.documentNo);
    expect(nos).toEqual(["A/26-27/1", "A/26-27/2", "A/26-27/3"]);
  });

  it("data survives closing and reopening the database (browser restart)", async () => {
    await stockIn("4");
    const name = db.name;
    db.close();
    const again = new ShopDB(name);
    expect(await again.outbox.count()).toBe(1);
    expect((await loadProjection(again)).get(balanceKey("L1", "V1", null, "sellable"))!.shown).toBe("4.000");
    again.close();
  });
});

describe("projection", () => {
  it("shown = confirmed + unconfirmed effects, never below zero; no double count once the balance includes it", () => {
    const bal = [{ id: "b", location_id: "L", variant_id: "V", batch_id: null, condition: "sellable", qty: "10", change_seq: 7 }];
    const k = balanceKey("L", "V", null, "sellable");
    const eff = (delta: string, serverSeq: number | null, active: 0 | 1 = 1) =>
      ({ opId: uuidv7(), key: k, locationId: "L", variantId: "V", batchId: null, condition: "sellable", delta, serverSeq, active });
    expect(project(bal, [eff("-3", null)]).get(k)!.shown).toBe("7.000");
    expect(project(bal, [eff("-3", 7)]).get(k)!.shown).toBe("10.000");     // already in balance (seq <= change_seq)
    expect(project(bal, [eff("-3", 8)]).get(k)!.shown).toBe("7.000");      // acknowledged, not yet pulled
    expect(project(bal, [eff("-30", null)]).get(k)!.shown).toBe("0.000");  // clamp
    expect(project(bal, [eff("-3", null, 0)]).get(k)!.shown).toBe("10.000"); // failed op inactive
  });
});

describe("sync engine (SYNC_PROTOCOL)", () => {
  it("pushes in order, pulls, and converges with nothing counted twice", async () => {
    const srv = new FakeServer();
    await stockIn("5"); await stockIn("3");
    const eng = new SyncEngine(db, DEV, srv);
    const r = await eng.run();
    expect(r.ok).toBe(true);
    expect(r.pushed).toBe(2);
    expect((await db.outbox.toArray()).every((o) => o.status === "synced")).toBe(true);
    expect(await db.effects.count()).toBe(0);  // pruned once pulled
    // fake balance row is the latest line's qty (fake server overwrites): projection follows the server
    expect((await loadProjection(db)).get(balanceKey("L1", "V1", null, "sellable"))!.shown).toBe("3.000");
    expect(await getMeta(db, "lastSyncAt", null)).not.toBeNull();
  });

  it("offline: keeps everything pending; reconnect sends it", async () => {
    const srv = new FakeServer(); srv.offline = true;
    await stockIn("1");
    const eng = new SyncEngine(db, DEV, srv);
    const r = await eng.run();
    expect(r.offline).toBe(true);
    expect((await db.outbox.toArray())[0].status).toBe("pending");
    srv.offline = false;
    expect((await eng.run()).pushed).toBe(1);
  });

  it("lost acknowledgment: resend returns duplicate, applied once", async () => {
    const srv = new FakeServer(); srv.failNextAfterCommit = 1;
    await stockIn("2");
    const eng = new SyncEngine(db, DEV, srv);
    await eng.run();
    expect((await db.outbox.toArray())[0].status).toBe("pending");
    await eng.run();
    expect((await db.outbox.toArray())[0].status).toBe("synced");
    expect(srv.seq).toBe(1);
  });

  it("crash while syncing: rows left 'syncing' return to pending with the same opId", async () => {
    const { opId } = await stockIn("2");
    await db.outbox.where("opId").equals(opId).modify({ status: "syncing" });
    expect(await recoverInterrupted(db)).toBe(1);
    const srv = new FakeServer();
    await new SyncEngine(db, DEV, srv).run();
    expect(srv.applied.has(opId)).toBe(true);
  });

  it("conflicts become failed (kept, effects inactive); retry re-evaluates; dependants wait", async () => {
    const srv = new FakeServer(); srv.conflictTypes.add("stock.transfer");
    const t = await commit(db, S, { type: "stock.transfer", payload: { documentId: "d1", lines: [] }, summary: "transfer",
      effects: [{ locationId: "L1", variantId: "V1", delta: "-5" }] });
    await commit(db, S, { type: "stock.out", payload: { lines: [] }, summary: "dependent", dependsOn: [t.opId] });
    const eng = new SyncEngine(db, DEV, srv);
    const r = await eng.run();
    expect(r.failed).toBe(1);
    const rows = await db.outbox.orderBy("seq").toArray();
    expect(rows[0].status).toBe("failed");
    expect(rows[0].lastError).toMatch(/server has 3/);
    expect(rows[1].status).toBe("pending");
    expect(rows[1].lastError).toMatch(/depends on/);
    expect((await db.effects.where("opId").equals(t.opId).first())!.active).toBe(0);
    srv.conflictTypes.clear();
    await retryOperation(db, rows[0].seq);
    await eng.run();
    expect((await db.outbox.orderBy("seq").toArray()).map((o) => o.status)).toEqual(["synced", "synced"]);
  });

  it("an interrupted pull resumes from the last complete page", async () => {
    const srv = new FakeServer();
    for (let i = 0; i < 5; i++) await stockIn("1", "L" + i);
    const eng = new SyncEngine(db, DEV, srv, () => null, { pageSize: 2 });
    await eng.run();
    expect(await getMeta(db, "cursor", 0)).toBe(5);
    let calls = 0;
    const flaky: Transport = { ...srv, apply: srv.apply.bind(srv), ping: srv.ping.bind(srv), deviceStatus: srv.deviceStatus.bind(srv),
      pull: async (a) => { if (++calls === 2) throw new TransportError("network", "Failed to fetch"); return srv.pull(a); } };
    for (let i = 0; i < 4; i++) await stockIn("1", "M" + i);
    const eng2 = new SyncEngine(db, DEV, flaky, () => null, { pageSize: 2 });
    const r = await eng2.run();
    expect(r.offline).toBe(true);
    expect(await getMeta(db, "cursor", 0)).toBe(7);   // first page of 2 committed with its cursor
    await new SyncEngine(db, DEV, srv, () => null, { pageSize: 2 }).run();
    expect(await getMeta(db, "cursor", 0)).toBe(9);
    expect(await db.entity("inventory_balances").count()).toBe(9);
  });

  it("server restore (new epoch): retained operations are re-sent and data re-downloaded; outbox kept", async () => {
    const srv = new FakeServer();
    await stockIn("2");
    const eng = new SyncEngine(db, DEV, srv);
    await eng.run();
    srv.epoch = "e2"; srv.applied.clear(); srv.changes = []; srv.seq = 0;  // restored to before the op
    await eng.run();
    expect(srv.applied.size).toBe(1);
    expect(await getMeta(db, "epoch", "")).toBe("e2");
    expect((await db.outbox.toArray())[0].status).toBe("synced");
  });

  it("backoff doubles from 2 s to 5 minutes with jitter", () => {
    expect(backoffMs(1, 0.5)).toBe(2000);
    expect(backoffMs(2, 0.5)).toBe(4000);
    expect(backoffMs(20, 0.5)).toBe(300000);
    expect(backoffMs(1, 0)).toBe(1500);
  });
});

describe("PIN unlock", () => {
  it("accepts the right PIN, delays after repeated failures", async () => {
    await setPin(db, { userId: "u1", name: "Asha", email: "a@x", permissions: [], enrolledAt: "" }, "4826");
    expect((await checkPin(db, "u1", "4826")).ok).toBe(true);
    let r;
    for (let i = 0; i < 5; i++) r = await checkPin(db, "u1", "0000", 1000);
    expect(r).toMatchObject({ ok: false, reason: "locked" });
    expect((await checkPin(db, "u1", "4826", 2000)).ok).toBe(false);          // still locked
    expect((await checkPin(db, "u1", "4826", 1000 + lockoutMs(5) + 1)).ok).toBe(true);
    await expect(setPin(db, { userId: "u2", name: "", email: "", permissions: [], enrolledAt: "" }, "1111")).rejects.toThrow();
    const stored = await db.local_users.get("u1");
    expect(JSON.stringify(stored)).not.toContain("4826");
  }, 30000);
});

describe("cost vault (D7)", () => {
  it("stores no plaintext cost; locked vault reveals nothing; second user joins only when unlocked", async () => {
    await createOrJoinVault(db, "owner", "correct horse battery");
    const { recs } = await putCostRows(db, "variant_costs", [{ id: "c1", avg_cost: 123.4567 } as { id: string }]);
    await db.cost_vault.bulkPut(recs);
    const raw = JSON.stringify(await db.cost_vault.toArray());
    expect(raw).not.toContain("123.4567");
    // cost operations are stored encrypted in the outbox
    await commit(db, S, { type: "cost.assign", payload: { documentId: "d", lines: [{ variantId: "v", unitCost: "987.65" }] }, summary: "cost" });
    const all = JSON.stringify(await Promise.all(db.tables.map((t) => t.toArray())));
    expect(all).not.toContain("987.65");
    expect(all).not.toContain("123.4567");
    lockVault();
    expect(await readCosts(db, "variant_costs")).toEqual([]);
    await expect(createOrJoinVault(db, "manager", "another passphrase")).rejects.toThrow(/Unlock/);
    expect(await unlockVault(db, "owner", "wrong passphrase!!")).toBe(false);
    expect(await unlockVault(db, "owner", "correct horse battery")).toBe(true);
    expect((await readCosts<{ avg_cost: number }>(db, "variant_costs"))[0].avg_cost).toBe(123.4567);
    await createOrJoinVault(db, "manager", "another passphrase");
    lockVault();
    expect(await unlockVault(db, "manager", "another passphrase")).toBe(true);
    await expect(commit(db, S, { type: "cost.assign", payload: {}, summary: "" })).resolves.toBeTruthy();
    lockVault();
    await expect(commit(db, S, { type: "cost.assign", payload: {}, summary: "" })).rejects.toThrow(/Unlock/);
    await resetVault(db);
    expect(vaultUnlocked()).toBe(false);
    expect(await db.cost_vault.count()).toBe(0);
  }, 60000);
});

describe("local schema upgrade with pending operations (MIG-1)", () => {
  it("a new Dexie version keeps every pending operation", async () => {
    await stockIn("3");
    const name = db.name;
    db.close();
    class V2 extends ShopDB {
      constructor(n: string) { super(n); this.version(2).stores({ notes: "id" }); }
    }
    const v2 = new V2(name);
    await v2.open();
    expect(v2.verno).toBe(2);
    expect(await v2.outbox.count()).toBe(1);
    expect((await v2.outbox.toArray())[0].envelope!.payload).toBeTruthy();
    v2.close();
    await Dexie.delete(name);
  });
});

describe("resubmission", () => {
  it("a superseding operation does not depend on the operation it replaces", async () => {
    const { shopDb } = await import("@/offline/db");
    const { commit } = await import("@/offline/commands");
    const db = shopDb("00000000-0000-7000-8000-0000000000aa");
    const s = { orgId: "o", shopId: "s", deviceId: "d", seriesCode: "A", userId: "u" };
    const documentId = "01890000-0000-7000-8000-000000000001";
    const first = await commit(db, s, { type: "stock.out", payload: { documentId, reason: "x", lines: [] }, summary: "first" });
    await db.outbox.where("opId").equals(first.opId).modify({ status: "failed" });
    const second = await commit(db, s, { type: "stock.out", payload: { documentId, reason: "x", lines: [] }, summary: "second", supersedes: first.opId });
    expect(second.envelope.dependsOn).not.toContain(first.opId);
    expect(second.envelope.supersedes).toBe(first.opId);
    db.close();
  });
});
