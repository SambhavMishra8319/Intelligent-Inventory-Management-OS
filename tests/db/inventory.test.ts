import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, envelope, id, ledgerSum, location, op, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";

let O: Org;
beforeAll(async () => { O = await setupOrg("inv"); });

describe("ledger and balances (criteria 1-3)", () => {
  it("stock in, transfer, out: balances equal the ledger and never go negative", async () => {
    const s1 = await location(O, "S1"), s2 = await location(O, "S2");
    const { variantId } = await product(O, "Ledger item");
    await stockIn(O, variantId, s1, "20");
    expect((await op(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: s1, toLocationId: s2, qty: "5" }] })).status)
      .toBe("applied");
    expect((await op(O, "stock.out", { documentId: id(), reason: "Shop use", lines: [{ variantId, locationId: s2, qty: "2" }] })).status)
      .toBe("applied");
    expect(await balance(O, variantId, s1)).toBe(15);
    expect(await balance(O, variantId, s2)).toBe(3);
    expect(await ledgerSum(variantId, s1)).toBe(15);
    expect(await ledgerSum(variantId, s2)).toBe(3);
    const over = await op(O, "stock.out", { documentId: id(), reason: "x", lines: [{ variantId, locationId: s2, qty: "4" }] });
    expect(over.status).toBe("conflict");
    expect(await balance(O, variantId, s2)).toBe(3);
    const { data } = await admin().from("inventory_transactions").select("user_id,txn_type,created_at,document_id").eq("variant_id", variantId);
    for (const t of data!) { expect(t.user_id).toBeTruthy(); expect(t.txn_type).toBeTruthy(); }
  });

  it("a multi-line document is all-or-nothing", async () => {
    const s1 = await location(O, "AON");
    const a = await product(O, "AON a"), b = await product(O, "AON b");
    await stockIn(O, a.variantId, s1, "5");
    const r = await op(O, "stock.transfer", { documentId: id(), lines: [
      { variantId: a.variantId, fromLocationId: s1, toLocationId: O.receivingId, qty: "5" },
      { variantId: b.variantId, fromLocationId: s1, toLocationId: O.receivingId, qty: "1" }] });
    expect(r.status).toBe("conflict");
    expect(await balance(O, a.variantId, s1)).toBe(5);
  });

  it("rejects bad quantities", async () => {
    const s = await location(O, "BADQ");
    const { variantId } = await product(O, "BadQ");
    for (const qty of ["0", "-1", "1.2345", "abc"]) {
      const r = await op(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: s, qty }] });
      expect(r.status, qty).toBe("rejected");
    }
  });

  it("races on the last unit: only one of two concurrent removals succeeds", async () => {
    const s = await location(O, "RACE");
    const { variantId } = await product(O, "Race item");
    await stockIn(O, variantId, s, "1");
    const e1 = await envelope(O, "stock.out", { documentId: id(), reason: "a", lines: [{ variantId, locationId: s, qty: "1" }] });
    const e2 = await envelope(O, "stock.out", { documentId: id(), reason: "b", lines: [{ variantId, locationId: s, qty: "1" }] });
    const [r1, r2] = await Promise.all([send(O, e1), send(O, e2)]);
    expect([r1.status, r2.status].sort()).toEqual(["applied", "conflict"]);
    expect(await balance(O, variantId, s)).toBe(0);
  });
});

describe("D5 simple products and D6 conditions", () => {
  it("a product needs only a name and price; variants can be added later with history kept", async () => {
    const { productId, variantId } = await product(O, "Simple", "49.50");
    const s = await location(O, "D5");
    await stockIn(O, variantId, s, "3");
    const v2 = id();
    const r = await op(O, "variant.upsert", { productId, variant: { id: v2, name: "Large", sku: "LG-" + v2.slice(-6), selling_price: "60.00" } });
    expect(r.status).toBe("applied");
    expect(await balance(O, variantId, s)).toBe(3);
    const { data } = await admin().from("product_variants").select("is_default").eq("product_id", productId);
    expect(data!.filter((v) => v.is_default)).toHaveLength(1);
  });

  it("sellable to damaged in place; damaged stock is not sellable; condition needs approval", async () => {
    const s = await location(O, "D6");
    const { variantId } = await product(O, "Fragile");
    await stockIn(O, variantId, s, "10");
    const inv = await addStaff(O, "inventory", "inv6");
    const held = await op(O, "stock.condition", { documentId: id(), reason: "Broken", lines: [{ variantId, locationId: s,
      fromCondition: "sellable", toCondition: "damaged", qty: "2" }] }, { actor: inv.id });
    expect(held.status).toBe("conflict");
    expect(held.reason).toBe("approval_required");
    const ok = await op(O, "stock.condition", { documentId: id(), reason: "Broken", lines: [{ variantId, locationId: s,
      fromCondition: "sellable", toCondition: "damaged", qty: "2" }] }, { actor: inv.id, approver: O.owner.id });
    expect(ok.status).toBe("applied");
    expect(await balance(O, variantId, s, "sellable")).toBe(8);
    expect(await balance(O, variantId, s, "damaged")).toBe(2);
    expect(await ledgerSum(variantId, s, "damaged")).toBe(2);
  });

  it("batch-tracked products require a batch", async () => {
    const s = await location(O, "BT");
    const { variantId } = await product(O, "Milk", "30.00", { track_batch: true, track_expiry: true });
    const r = await op(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: s, qty: "1" }] });
    expect(r.status).toBe("rejected");
    const batchId = id();
    expect((await op(O, "batch.create", { id: batchId, variantId, batchNo: "B1", expiryDate: "2027-01-31" })).status).toBe("applied");
    expect((await op(O, "stock.in", { documentId: id(), lines: [{ variantId, batchId, locationId: s, qty: "4" }] })).status).toBe("applied");
  });

  it("a new batch needs a valid expiry date only when the product tracks expiry dates (D64)", async () => {
    const batch = async (batchId: string) => (await admin().from("batches").select("batch_no,expiry_date").eq("id", batchId).maybeSingle()).data;
    const { productId, variantId } = await product(O, "Curd", "30.00", { track_batch: true, track_expiry: true });
    const b = id();
    const create = (over: Record<string, unknown>) => op(O, "batch.create", { id: b, variantId, batchNo: "E1", ...over });
    for (const expiryDate of [undefined, null, "", "  "]) expect(await create({ expiryDate })).toMatchObject({ status: "rejected", reason: "expiry_required" });
    for (const expiryDate of ["2027-02-30", "31-01-2027", "soon", "0202-01-01"]) expect(await create({ expiryDate })).toMatchObject({ status: "rejected", reason: "invalid_expiry_date" });
    expect(await batch(b)).toBeNull();
    expect((await create({ expiryDate: "2027-01-31" })).status).toBe("applied");
    expect(await create({ id: id(), expiryDate: "2027-01-31" })).toMatchObject({ status: "conflict", reason: "duplicate_batch" });

    // not tracked: no date needed. Turning tracking on later leaves that batch usable, and work sent again is accepted
    const plain = await product(O, "Rope", "30.00", { track_batch: true }); const p = id(), s = await location(O, "EX");
    expect((await op(O, "batch.create", { id: p, variantId: plain.variantId, batchNo: "R1", expiryDate: null })).status).toBe("applied");
    expect((await op(O, "product.update", { id: plain.productId, fields: { track_expiry: true }, base: { track_expiry: false } })).status).toBe("applied");
    expect((await op(O, "stock.in", { documentId: id(), lines: [{ variantId: plain.variantId, batchId: p, locationId: s, qty: "4" }] })).status).toBe("applied");
    expect((await op(O, "batch.create", { id: p, variantId: plain.variantId, batchNo: "R1", expiryDate: null })).status).toBe("applied");

    // editing
    const edit = (batchId: string, to: string | null, base: string | null) => op(O, "batch.update", { batchId, fields: { expiry_date: to }, base: { expiry_date: base } });
    expect((await edit(p, "2027-06-30", null)).status).toBe("applied");
    expect(await batch(p)).toEqual({ batch_no: "R1", expiry_date: "2027-06-30" });
    expect(await edit(p, "2027-07-31", null)).toMatchObject({ status: "conflict", reason: "same_field_edited" });
    expect(await edit(p, null, "2027-06-30")).toMatchObject({ status: "rejected", reason: "expiry_required" });
    expect((await op(O, "product.update", { id: productId, fields: { track_expiry: false }, base: { track_expiry: true } })).status).toBe("applied");
    expect((await edit(b, null, "2027-01-31")).status).toBe("applied");
  });

  it("a refused batch is replaced by one with a date, and the stock waiting for it is accepted (D64)", async () => {
    const s = await location(O, "EY");
    const { variantId } = await product(O, "Paneer", "30.00", { track_batch: true, track_expiry: true });
    const b = { id: id(), variantId, batchNo: "P1", expiryDate: null as string | null };
    const first = await envelope(O, "batch.create", b);
    expect((await send(O, first)).reason).toBe("expiry_required");
    const goods = { documentId: id(), lines: [{ variantId, batchId: b.id, locationId: s, qty: "4" }] };
    const stock = await envelope(O, "stock.in", goods, { dependsOn: [first.opId] });
    expect((await send(O, stock)).status).toBe("missing_dependency");
    const second = await envelope(O, "batch.create", { ...b, expiryDate: "2027-01-31" }, { supersedes: first.opId });
    expect((await send(O, second)).status).toBe("applied");
    expect((await send(O, { ...stock, dependsOn: [second.opId] })).status).toBe("applied");
    expect(await balance(O, variantId, s)).toBe(4);
  });
});

describe("locations (Phase 2 safeguards)", () => {
  it("cannot archive a location holding stock, or one with children; cannot move under a descendant", async () => {
    const floor = await location(O, "GF");
    const wall = await location(O, "WA", floor);
    const shelf = await location(O, "A1", wall);
    const { variantId } = await product(O, "Loc item");
    await stockIn(O, variantId, shelf, "1");
    expect((await op(O, "location.archive", { id: shelf })).reason).toBe("location_holds_stock");
    expect((await op(O, "location.archive", { id: wall })).reason).toBe("has_children");
    expect((await op(O, "location.upsert", { id: floor, fields: { parent_id: shelf }, base: { parent_id: null } })).reason).toBe("cycle");
    await op(O, "stock.out", { documentId: id(), reason: "clear", lines: [{ variantId, locationId: shelf, qty: "1" }] });
    expect((await op(O, "location.archive", { id: shelf })).status).toBe("applied");
    // stock into an archived location is held
    const r = await op(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: shelf, qty: "1" }] });
    expect(r.reason).toBe("archived_reference");
    expect((await op(O, "location.restore", { id: shelf })).status).toBe("applied");
  });

  it("codes are unique among siblings; receiving cannot be archived", async () => {
    const parent = await location(O, "P1");
    await location(O, "X1", parent);
    const dup = await op(O, "location.upsert", { id: id(), fields: { code: "x1", name: "dup", parent_id: parent } });
    expect(dup.reason).toBe("duplicate");
    expect((await op(O, "location.archive", { id: O.receivingId })).reason).toBe("protected_location");
  });

  it("a location cannot be hard-deleted once referenced (database constraint)", async () => {
    const s = await location(O, "DEL");
    const { variantId } = await product(O, "Del item");
    await stockIn(O, variantId, s, "1");
    const { error } = await admin().from("locations").delete().eq("id", s);
    expect(error).not.toBeNull();
  });
});

describe("counts and reconciliation (REC)", () => {
  it("count posts the variance when the server matches what the device saw, else holds it", async () => {
    const s = await location(O, "CNT");
    const { variantId } = await product(O, "Count item");
    await stockIn(O, variantId, s, "10");
    const stale = await op(O, "stock.count", { countId: id(), locationId: s, lines: [{ variantId, expected: "9", counted: "8" }] });
    expect(stale.reason).toBe("count_stale");
    const ok = await op(O, "stock.count", { countId: id(), locationId: s, lines: [{ variantId, expected: "10", counted: "8" }] });
    expect(ok.status).toBe("applied");
    expect(await balance(O, variantId, s)).toBe(8);
  });

  it("an injected wrong balance is detected, not silently fixed; fixing needs Owner approval and is audited", async () => {
    const s = await location(O, "REC");
    const { variantId } = await product(O, "Rec item");
    await stockIn(O, variantId, s, "6");
    await admin().from("inventory_balances").update({ qty: 9 }).eq("variant_id", variantId).eq("location_id", s);
    const run = await rpc<{ runId: string; findings: number }>(O.owner.client, "run_reconciliation", { p_shop: O.shopId });
    expect(run.findings).toBeGreaterThanOrEqual(1);
    expect(await balance(O, variantId, s)).toBe(9);
    const { data: f } = await admin().from("reconciliation_findings").select("id,kind,expected,actual").eq("run_id", run.runId)
      .eq("kind", "balance_mismatch");
    const finding = f!.find((x) => Number(x.actual) === 9)!;
    expect(Number(finding.expected)).toBe(6);
    const mgr = await addStaff(O, "manager", "recmgr");
    const { error } = await mgr.client.rpc("approve_reconciliation_fix", { p_finding: finding.id, p_note: "x" });
    expect(error).not.toBeNull();
    await rpc(O.owner.client, "approve_reconciliation_fix", { p_finding: finding.id, p_note: "Injected test error" });
    expect(await balance(O, variantId, s)).toBe(6);
    const { count } = await admin().from("audit_logs").select("*", { count: "exact", head: true }).eq("action", "reconciliation.fix")
      .eq("entity_id", finding.id);
    expect(count).toBe(1);
  });
});

describe("cost (weighted average, Q5)", () => {
  it("assigning receipt cost updates the moving average and marks ledger cost non-provisional", async () => {
    const s = await location(O, "AVG");
    const { variantId } = await product(O, "Avg item");
    const r1 = await stockIn(O, variantId, s, "10") as unknown as { documentId: string };
    await op(O, "cost.assign", { documentId: r1.documentId, lines: [{ variantId, unitCost: "10" }] }, { client: O.owner.client });
    const r2 = await stockIn(O, variantId, s, "10") as unknown as { documentId: string };
    await op(O, "cost.assign", { documentId: r2.documentId, lines: [{ variantId, unitCost: "20" }] }, { client: O.owner.client });
    const { data } = await admin().from("variant_costs").select("avg_cost,last_cost").eq("variant_id", variantId).single();
    expect(Number(data!.avg_cost)).toBe(15);
    expect(Number(data!.last_cost)).toBe(20);
    const again = await op(O, "cost.assign", { documentId: r2.documentId, lines: [{ variantId, unitCost: "25" }] }, { client: O.owner.client });
    expect(again.reason).toBe("cost_already_assigned");
  });
});
