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
import { costSupplierCredit, costSupplierPayment, purchaseReturn } from "@/modules/ops";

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
  refreshNotifications?: Transport["refreshNotifications"];
  reportErrors?: Transport["reportErrors"];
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
    // the hash and salt are random text that can contain any four digits by chance, so they are checked by their form
    const { pinHash, pinSalt, ...rest } = (await db.local_users.get("u1"))!;
    expect(JSON.stringify(rest)).not.toContain("4826");
    expect(pinHash).toMatch(/^[0-9a-f]{64}$/);
    expect(atob(pinSalt)).toHaveLength(16);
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

describe("supplier credit for damaged customer returns (D51)", () => {
  it("is stored only encrypted, as a cost entity, and waits for the return to the supplier it credits", async () => {
    await createOrJoinVault(db, "owner", "correct horse battery");
    const ret = purchaseReturn({ supplierId: "sup", receiptId: null, reason: "Damaged", reference: "",
      lines: [{ variantId: "v", batchId: null, locationId: "loc", condition: "damaged", qty: "1" }] });
    const r = await commit(db, S, ret);
    const c = await commit(db, S, costSupplierCredit({ returnId: ret.payload.returnId as string, amount: "456.78", creditDate: "2026-12-14", reference: "CN-1" }));
    expect(c.envelope.dependsOn).toContain(r.opId);
    const row = await db.outbox.where("opId").equals(c.opId).first();
    expect(row!.envelope!.payload).toEqual({});
    expect(row!.cipher).toBeTruthy();
    // regression: the supplier payment's summary, stored unencrypted, carried its amount
    await commit(db, S, costSupplierPayment({ supplierId: "sup", amount: "321.09", method: "bank", reference: "", paidAt: "2026-12-14", allocations: [] }));
    const stored = JSON.stringify(await Promise.all(db.tables.map((t) => t.toArray())));
    expect(stored).not.toContain("456.78");
    expect(stored).not.toContain("321.09");
    const { recs } = await putCostRows(db, "supplier_return_credits", [{ id: "cr1", amount: "456.78" } as { id: string }]);
    await db.cost_vault.bulkPut(recs);
    expect((await readCosts<{ amount: string }>(db, "supplier_return_credits"))[0].amount).toBe("456.78");
    expect(JSON.stringify(await db.cost_vault.toArray())).not.toContain("456.78");
    await resetVault(db);
  }, 60000);
});

describe("local schema upgrade with pending operations (MIG-1)", () => {
  it("a new Dexie version keeps every pending operation", async () => {
    await stockIn("3");
    const name = db.name;
    db.close();
    class Next extends ShopDB {     // a future version on top of the current one (3)
      constructor(n: string) { super(n); this.version(4).stores({ notes: "id" }); }
    }
    const v2 = new Next(name);
    await v2.open();
    expect(v2.verno).toBe(4);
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

describe("rows the server creates with its own ids", () => {
  const sale = (method: string, amount: string) => commit(db, S, { type: "sale.complete", payload: { saleId: uuidv7() }, summary: "sale",
    rows: [{ entity: "sale_payments", row: { id: uuidv7(), sale_id: "sale1", kind: "payment", method, amount, occurred_at: "2026-12-13T10:00:00Z" } }] });

  it("a sale's provisional payment is replaced by the server's row after sync, never counted twice", async () => {
    const srv = new FakeServer();
    srv.apply = async function (env) {   // the server stores the payment under its own id and logs it for pull
      const s = ++this.seq;
      this.changes.push({ e: "sale_payments", id: "srv-" + s, a: "upsert", s,
        row: { id: "srv-" + s, sale_id: "sale1", kind: "payment", method: "cash", amount: "1300.00", occurred_at: "2026-12-13T10:00:00Z" } });
      this.applied.set(env.opId, { status: "applied", serverSeq: s });
      return { status: "applied", serverSeq: s };
    };
    await sale("cash", "1300.00");
    expect(await db.table("sale_payments").count()).toBe(1);           // shown before sync
    const r = await new SyncEngine(db, DEV, srv).run();
    expect(r.ok).toBe(true);
    const rows = await db.table("sale_payments").toArray();
    expect(rows.map((x) => [x.id, x.amount, x._op ?? null])).toEqual([["srv-1", "1300.00", null]]);
  });

  it("keeps provisional rows while their operation is pending or failed", async () => {
    const srv = new FakeServer(); srv.offline = true;
    await sale("upi", "50.00");
    await new SyncEngine(db, DEV, srv).run();
    expect(await db.table("sale_payments").count()).toBe(1);           // offline: still pending, still shown
    srv.offline = false; srv.conflictTypes.add("sale.complete");
    await new SyncEngine(db, DEV, srv).run();
    expect((await db.outbox.toArray()).map((o) => o.status)).toEqual(["failed"]);
    expect(await db.table("sale_payments").count()).toBe(1);           // failed: kept for the person to resolve
  });
});

describe("notifications in the sync cycle (D57)", () => {
  it("are refreshed after this device's work is pushed and before the pull; their rows arrive with the pull", async () => {
    const srv = new FakeServer();
    srv.refreshNotifications = async () => {
      srv.calls.push("refresh");
      const s = ++srv.seq;
      srv.changes.push({ e: "notifications", id: "n1", a: "upsert", s, row: { id: "n1", kind: "stock_low", shop_id: "shop", audience: "stock.move",
        recipient_user_id: null, severity: "warning", title: "Cup is running low", body: "3 left", link: "/products", data: {}, episode: 1,
        raised_at: "2026-12-14T06:00:00Z", resolved_at: null, updated_at: "2026-12-14T06:00:00Z" } });
      return { scanned: true };
    };
    await commit(db, S, { type: "stock.out", payload: { documentId: uuidv7(), lines: [] }, summary: "out" });
    const r = await new SyncEngine(db, DEV, srv).run();
    expect(r.ok).toBe(true);
    expect(srv.calls).toEqual(["stock.out", "refresh"]);
    expect((await db.table("notifications").toArray()).map((n) => n.title)).toEqual(["Cup is running low"]);
  });

  it("a server error in the refresh never fails the sync; it is logged; offline stops the cycle like any step", async () => {
    const srv = new FakeServer();
    srv.refreshNotifications = async () => { throw new TransportError("server", "scan failed"); };
    const r = await new SyncEngine(db, DEV, srv).run();
    expect(r.ok).toBe(true);
    expect((await db.sync_log.toArray()).some((l) => l.kind === "notifications" && !l.ok && l.detail === "scan failed")).toBe(true);
    srv.refreshNotifications = async () => { throw new TransportError("network", "Failed to fetch"); };
    const r2 = await new SyncEngine(db, DEV, srv).run();
    expect([r2.ok, r2.offline]).toEqual([false, true]);
  });

  it("marking read offline keeps one local state row; after sync the server's row replaces it", async () => {
    const { markNotification } = await import("@/modules/notify");
    const n = { id: "n1", organization_id: "org", shop_id: "shop", kind: "stock_low", subject_key: "v", audience: "stock.move", recipient_user_id: null,
      severity: "warning", title: "Low", body: "", link: "/", data: {}, episode: 2, raised_at: "", resolved_at: null, updated_at: "",
      read: false, dismissed: false, resolved: false, stateId: null } as const;
    await commit(db, S, markNotification(n, S.userId, undefined, { read: true }));
    const first = (await db.table("notification_states").toArray())[0];
    await commit(db, S, markNotification(n, S.userId, first as never, { dismissed: true }));
    const local = await db.table("notification_states").toArray();
    expect(local.map((r) => [r.read_episode, r.dismissed_episode])).toEqual([[2, 2]]);           // one row, latest state
    const srv = new FakeServer();
    const orig = srv.apply.bind(srv);
    srv.apply = async (env) => {
      const res = await orig(env);
      if (env.type === "notification.mark") srv.changes.push({ e: "notification_states", id: "srv-st", a: "upsert", s: res.serverSeq!,
        row: { id: "srv-st", notification_id: "n1", user_id: S.userId, read_episode: 2, dismissed_episode: 2 } });
      return res;
    };
    expect((await new SyncEngine(db, DEV, srv).run()).ok).toBe(true);
    expect((await db.table("notification_states").toArray()).map((r) => [r.id, r._op ?? null])).toEqual([["srv-st", null]]);
  });
});

describe("stock settings of a new product (CSV import and product form)", () => {
  it("are written on the device with the product, so offline alerts see the minimum; after sync only the server's row remains", async () => {
    const { productCreate } = await import("@/modules/ops");
    const vid = uuidv7();
    const input = productCreate(uuidv7(), { name: "Clay cup" }, [{ id: vid, is_default: true, name: null, sku: "CUP-1", selling_price: "40.00",
      mrp: null, price_includes_tax: true, attributes: {}, barcodes: [] }], { min_stock: "10.000", reorder_qty: "24.000" }, S.shopId);
    expect(input.payload).toMatchObject({ settings: { min_stock: "10.000", reorder_qty: "24.000" } });
    await commit(db, S, input);
    const local = await db.table("shop_variant_settings").toArray();
    expect(local.map((r) => [r.variant_id, r.shop_id, r.min_stock, r.reorder_qty])).toEqual([[vid, S.shopId, "10.000", "24.000"]]);   // before sync

    const srv = new FakeServer();
    srv.apply = async function (env) {   // the server upserts the settings under its own id and logs the row for pull
      const s = ++this.seq;
      this.changes.push({ e: "shop_variant_settings", id: "srv-set-" + s, a: "upsert", s,
        row: { id: "srv-set-" + s, shop_id: S.shopId, variant_id: vid, min_stock: "10.000", reorder_qty: "24.000" } });
      this.applied.set(env.opId, { status: "applied", serverSeq: s });
      return { status: "applied", serverSeq: s };
    };
    expect((await new SyncEngine(db, DEV, srv).run()).ok).toBe(true);
    const after = await db.table("shop_variant_settings").where("variant_id").equals(vid).toArray();
    expect(after.map((r) => [r.id, r.min_stock, r._op ?? null])).toEqual([["srv-set-1", "10.000", null]]);   // one row, not two
  });

  it("without settings nothing is written to the settings store", async () => {
    const { productCreate } = await import("@/modules/ops");
    await commit(db, S, productCreate(uuidv7(), { name: "Plain" }, [{ id: uuidv7(), is_default: true, name: null, sku: "P-1", selling_price: "1.00",
      mrp: null, price_includes_tax: true, attributes: {}, barcodes: [] }], undefined, S.shopId));
    expect(await db.table("shop_variant_settings").count()).toBe(0);
  });
});

describe("write-off of damaged or expired stock on the device (D47)", () => {
  it("is saved offline in the outbox, takes only the named condition, and keeps its reason", async () => {
    const { stockWriteOff } = await import("@/modules/ops");
    await commit(db, S, { type: "stock.condition", payload: {}, summary: "sort", effects: [
      { locationId: "L1", variantId: "V1", condition: "sellable", delta: "5" }, { locationId: "L1", variantId: "V1", condition: "damaged", delta: "3" }] });
    const input = stockWriteOff("U1", [{ variantId: "V1", locationId: "L1", condition: "damaged", qty: "2" }], "damaged", "  Dropped  ");
    const r = await commit(db, S, input);
    expect(input.payload).toMatchObject({ reasonCode: "damaged", note: "Dropped", lines: [{ variantId: "V1", locationId: "L1", condition: "damaged", qty: "2", batchId: null }] });
    const out = await db.outbox.where("opId").equals(r.opId).first();
    expect(out!.type).toBe("stock.write_off");
    const cells = await loadProjection(db);
    expect(cells.get(balanceKey("L1", "V1", null, "damaged"))!.shown).toBe("1.000");
    expect(cells.get(balanceKey("L1", "V1", null, "sellable"))!.shown).toBe("5.000");
    expect((await db.entity("stock_documents").toArray()).find((d) => d.type === "write_off")).toMatchObject({ reason_code: "damaged", reason: "Dropped", created_by: "U1" });
  });
});
