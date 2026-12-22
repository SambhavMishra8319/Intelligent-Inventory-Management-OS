import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ShopDB, type Row } from "@/offline/db";
import { commit, type ActorSession, type CommitInput } from "@/offline/commands";
import { batchSetExpiry, costPerProduct, expiryProblem, fefo, isExpiryDate, needsExpiry, newBatchProblems, resendBatchWithExpiry, resolveBatches, takeFrom } from "@/modules/batches";
import { SyncEngine, TransportError, type Transport } from "@/offline/sync";
import type { ApplyResult, OpEnvelope } from "@/offline/envelope";
import { saleComplete } from "@/modules/ops";
import { project } from "@/offline/projection";
import { uuidv7 } from "@/lib/ids";

const BATCHES = new Map<string, Row>([["b1", { id: "b1", batch_no: "B1", expiry_date: "2027-01-31" }], ["b2", { id: "b2", batch_no: "B2", expiry_date: "2027-06-30" }], ["b3", { id: "b3", batch_no: "B3", expiry_date: null }]]);
const line = (qty: string, batchId: string | null = null) => ({ lineId: "l" + qty, variantId: "v", batchId, locationId: "L", name: "Milk", sku: "M", hsn: null, qty, unitPrice: "30.00", listPrice: "30.00", discount: "0.00", taxRate: "0" });
const sale = (items: ReturnType<typeof line>[], cells: { batchId: string | null; qty: string }[]) =>
  saleComplete({ seriesCode: "A", actor: "u", customerId: null, priceMode: "inclusive", items, payments: [], stockAt: () => cells }).input;

describe("batches on the device (D63)", () => {
  it("first expiry first; no expiry date last", () => {
    expect(fefo([{ batchId: "b3" }, { batchId: "b2" }, { batchId: "b1" }], BATCHES).map((c) => c.batchId)).toEqual(["b1", "b2", "b3"]);
  });
  it("takes batches in order and leaves a shortfall without a batch", () => {
    expect(takeFrom([{ batchId: "b1", qty: "3" }, { batchId: "b2", qty: "7" }], "4")).toEqual([{ batchId: "b1", qty: "3.000" }, { batchId: "b2", qty: "1.000" }]);
    expect(takeFrom([{ batchId: "b1", qty: "3" }], "5")).toEqual([{ batchId: "b1", qty: "3.000" }, { batchId: null, qty: "2.000" }]);
    expect(takeFrom([{ batchId: null, qty: "3" }], "5")).toEqual([{ batchId: null, qty: "5.000" }]);
  });
  it("a sale without a chosen batch lowers the stock shown, across lines; the payload is unchanged", () => {
    const input = sale([line("2"), line("4")], [{ batchId: "b1", qty: "3" }, { batchId: "b2", qty: "7" }]);
    expect(input.effects!.map((e) => [e.batchId, e.delta])).toEqual([["b1", "-2.000"], ["b1", "-1.000"], ["b2", "-3.000"]]);
    expect((input.payload.lines as { batchId: string | null }[]).map((l) => l.batchId)).toEqual([null, null]);
    const bal = [["b1", "3"], ["b2", "7"]].map(([b, q]) => ({ id: b, location_id: "L", variant_id: "v", batch_id: b, condition: "sellable", qty: q, change_seq: 1 }));
    const cells = project(bal, input.effects!.map((e) => ({ opId: "o", key: `L|v|${e.batchId ?? ""}|sellable`, locationId: "L", variantId: "v", batchId: e.batchId ?? null, condition: "sellable", delta: e.delta, serverSeq: null, active: 1 as const })));
    expect([...cells.values()].map((c) => c.shown)).toEqual(["0.000", "4.000"]);
  });
  it("one weighted cost per product", () => {
    expect(costPerProduct([{ variantId: "v", qty: "1", cost: "10" }, { variantId: "v", qty: "3", cost: "20" }, { variantId: "w", qty: "2", cost: "5.50" }]))
      .toEqual([{ variantId: "v", unitCost: "17.5000" }, { variantId: "w", unitCost: "5.5000" }]);
    expect(costPerProduct([{ variantId: "v", qty: "3", cost: "10" }, { variantId: "v", qty: "0.5", cost: "20" }])[0].unitCost).toBe("11.4286");
  });
});

describe("typed batch numbers (D63)", () => {
  let db: ShopDB;
  afterEach(async () => { await db.delete(); });
  const setup = async () => {
    db = new ShopDB("batches_" + Math.random()); await db.open();
    await db.entity("batches").put({ id: "b1", variant_id: "v", batch_no: "B1", expiry_date: "2027-01-31" });
    const saved: CommitInput[] = [];
    return { saved, run: (w: { batchNo: string; expiry?: string; variantId?: string }[]) => resolveBatches(db, async (i) => { saved.push(i); }, w.map((x) => ({ variantId: "v", label: "Milk", expiry: "", trackExpiry: false, ...x }))) };
  };
  it("uses a known batch instead of creating it again", async () => {
    const { saved, run } = await setup();
    expect(await run([{ batchNo: " B1 " }, { batchNo: "B1", expiry: "2027-01-31" }])).toEqual(["b1", "b1"]);
    expect(saved).toHaveLength(0);
  });
  it("creates a new number once for several lines, and separately per product", async () => {
    const { saved, run } = await setup();
    const ids = await run([{ batchNo: "N1", expiry: "2027-05-01" }, { batchNo: "N1", expiry: "2027-05-01" }, { batchNo: "B1", variantId: "w" }]);
    expect(ids[0]).toBe(ids[1]); expect(ids[2]).not.toBe("b1");
    expect(saved.map((s) => s.payload.batchNo)).toEqual(["N1", "B1"]);
  });
  it("a different expiry date is refused before anything is saved", async () => {
    const { saved, run } = await setup();
    await expect(run([{ batchNo: "N1" }, { batchNo: "B1", expiry: "2028-01-01" }])).rejects.toThrow(/already recorded with expiry 2027-01-31/);
    expect(saved).toHaveLength(0);
  });
});

const S: ActorSession = { orgId: "org", shopId: "shop", deviceId: "dev", seriesCode: "A", userId: "user" };
const typed = (batchNo: string, expiry: string, trackExpiry: boolean) => ({ variantId: "v", label: "Milk", batchNo, expiry, trackExpiry });

describe("expiry dates (D64)", () => {
  it("accepts real dates only", () => {
    for (const d of ["2027-01-31", "2028-02-29", "2020-01-01"]) expect(isExpiryDate(d)).toBe(true);
    for (const d of ["", "2027-02-29", "2027-13-01", "31-01-2027", "0202-01-01", "9999-01-01", "2027-1-1"]) expect(isExpiryDate(d)).toBe(false);
  });
  it("is required only when the product tracks expiry dates", () => {
    expect(expiryProblem("", true)).toMatch(/enter the expiry date/);
    expect(expiryProblem("  ", true)).toMatch(/enter the expiry date/);
    expect(expiryProblem("", false)).toBeNull();
    expect(expiryProblem("2027-02-30", false)).toMatch(/not a valid date/);
  });
  it("names the product and batch, and lets a recorded batch without a date be used", () => {
    const known = [{ id: "old", variant_id: "v", batch_no: "OLD", expiry_date: null }];
    expect(newBatchProblems([typed("N1", "", true)], known)).toEqual(["Milk, batch N1: enter the expiry date. This product tracks expiry dates."]);
    expect(newBatchProblems([typed("OLD", "", true), typed("N1", "2027-01-31", true), typed("N1", "", true), typed("N2", "", false)], known)).toEqual([]);
    expect(newBatchProblems([typed("OLD", "2027-01-31", true)], known)[0]).toMatch(/no expiry date.*product page/);
  });
  it("changes the date of a recorded batch; cannot clear it while the product tracks expiry dates", () => {
    const b: Row = { id: "b1", variant_id: "v", batch_no: "B1", expiry_date: "2027-01-31" };
    const i = batchSetExpiry(b, "2027-02-28", true)!;
    expect(i.payload).toEqual({ batchId: "b1", fields: { expiry_date: "2027-02-28" }, base: { expiry_date: "2027-01-31" } });
    expect(i.rows![0].row.expiry_date).toBe("2027-02-28");
    expect(batchSetExpiry(b, "2027-01-31", true)).toBeNull();
    expect(() => batchSetExpiry(b, "", true)).toThrow(/B1: enter the expiry date/);
    expect(batchSetExpiry(b, "", false)!.payload.fields).toEqual({ expiry_date: null });
  });
});

/** The server's rules that matter here: dependencies must be applied, and a tracked product needs a date. */
class Server implements Transport {
  offline = false; tracked = true;
  done = new Map<string, ApplyResult>(); batches = new Map<string, unknown>(); types: string[] = [];
  private up() { if (this.offline) throw new TransportError("network", "Failed to fetch"); }
  async apply(e: OpEnvelope): Promise<ApplyResult> {
    this.up();
    const before = this.done.get(e.opId);
    if (before && !e.retry) return { ...before, status: "duplicate", originalStatus: before.status };
    if (e.dependsOn.some((d) => this.done.get(d)?.status !== "applied")) return { status: "missing_dependency" };
    const bad = e.type === "batch.create" && this.tracked && !e.payload.expiryDate;
    const r: ApplyResult = bad ? { status: "rejected", reason: "expiry_required", message: "Enter the expiry date." } : { status: "applied", serverSeq: this.done.size + 1 };
    this.done.set(e.opId, r);
    if (!bad) { this.types.push(e.type); if (e.type === "batch.create") this.batches.set(e.payload.id as string, e.payload.expiryDate); }
    return r;
  }
  async pull(a: { cursor: number }) { this.up(); return { epoch: "e", headSeq: a.cursor, changes: [], nextCursor: a.cursor, hasMore: false, serverTime: new Date().toISOString() }; }
  async ping() { this.up(); return { epoch: "e", headSeq: 0, serverTime: new Date().toISOString(), deviceStatus: "active" }; }
  async deviceStatus() { return { status: "active" }; }
}

describe("batches made offline and synced (D64)", () => {
  const B9 = uuidv7();
  let db: ShopDB, server: Server, engine: SyncEngine;
  beforeEach(async () => {
    db = new ShopDB("expiry_" + Math.random()); await db.open();
    server = new Server();
    engine = new SyncEngine(db, { key: "device", deviceId: "dev", secret: "s", email: "e", seriesCode: "A", organizationId: "org", shopId: "shop", registeredAt: "" }, server);
  });
  afterEach(async () => { await db.delete(); });
  const save = (i: CommitInput) => commit(db, S, i);
  const stockIn = (batchId: string) => save({ type: "stock.in", payload: { documentId: "d-" + batchId, lines: [{ variantId: "v", batchId, locationId: "L", qty: "4" }] },
    summary: "in", effects: [{ locationId: "L", variantId: "v", batchId, delta: "4" }] });
  const status = async (opId: string) => (await db.outbox.where("opId").equals(opId).first())!.status;
  /** as saved by an app version from before the rule */
  const blank = () => save({ type: "batch.create", payload: { id: B9, variantId: "v", batchNo: "OLD9", expiryDate: null, mrp: null }, summary: "New batch OLD9",
    rows: [{ entity: "batches", row: { id: B9, variant_id: "v", batch_no: "OLD9", expiry_date: null, mrp: null } }] });

  it("offline: a missing date is refused before anything is saved; with a date the batch and its stock sync in order", async () => {
    server.offline = true;
    await expect(resolveBatches(db, save, [typed("N1", "2027-01-31", true), typed("N2", "", true)])).rejects.toThrow("Milk, batch N2: enter the expiry date");
    expect(await db.outbox.count()).toBe(0); expect(await db.entity("batches").count()).toBe(0);
    const [id] = await resolveBatches(db, save, [typed("N1", "2027-01-31", true)]);
    const r = await stockIn(id);
    await engine.run();
    expect(await status(r.opId)).toBe("pending");
    server.offline = false;
    await engine.run();
    expect(server.types).toEqual(["batch.create", "stock.in"]);
    expect(server.batches.get(id)).toBe("2027-01-31");
  });
  it("a product that does not track expiry dates syncs a batch without one", async () => {
    server.tracked = false;
    const [id] = await resolveBatches(db, save, [typed("N1", "", false)]);
    await engine.run();
    expect(server.batches.has(id)).toBe(true);
  });
  it("a refused batch is sent again with a date, and the stock waiting for it follows", async () => {
    const c = await blank(), r = await stockIn(B9);
    const u = await save(batchSetExpiry((await db.entity("batches").get(B9))!, "2027-03-31", true)!);
    await engine.run();
    const refused = (await db.outbox.where("opId").equals(c.opId).first())!;
    expect(needsExpiry(refused)).toBe(true);
    expect(await status(r.opId)).toBe("pending");
    await expect(resendBatchWithExpiry(db, S, c.opId, "")).rejects.toThrow("Enter the expiry date.");
    const n = await resendBatchWithExpiry(db, S, c.opId, "2027-04-30");
    expect(n.envelope.supersedes).toBe(c.opId); expect(n.envelope.dependsOn).toEqual([]);
    expect([await status(c.opId), await status(u.opId)]).toEqual(["superseded", "superseded"]);
    expect((await db.entity("batches").get(B9))!.expiry_date).toBe("2027-04-30");
    await expect(resendBatchWithExpiry(db, S, c.opId, "2027-05-31")).rejects.toThrow(/already dealt with/);
    await engine.run(); await engine.run();
    expect(server.batches.get(B9)).toBe("2027-04-30");
    expect(server.types).toEqual(["batch.create", "stock.in"]);
    expect(await status(r.opId)).toBe("synced");
  });
  it("stock entries do not wait for a change of date", async () => {
    await db.entity("batches").put({ id: B9, variant_id: "v", batch_no: "B1", expiry_date: null });
    const u = await save(batchSetExpiry((await db.entity("batches").get(B9))!, "2027-03-31", true)!);
    expect((await stockIn(B9)).envelope.dependsOn).not.toContain(u.opId);
  });
});
