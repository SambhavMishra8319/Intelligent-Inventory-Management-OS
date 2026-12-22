import { beforeAll, describe, expect, it } from "vitest";
import { admin, id, location, op, product, setupOrg, stockIn, type Org } from "./helpers";

/** D65: stock of batch-tracked products never gets stuck without a batch. */
let O: Org, L: string, n = 0;
beforeAll(async () => { O = await setupOrg("batchret"); L = await location(O, "B1"); });

const ok = async (r: ReturnType<typeof op>) => { const x = await r; expect(x, JSON.stringify(x)).toMatchObject({ status: "applied" }); return x; };
const cells = async (v: string) => Object.fromEntries((await admin().from("inventory_balances").select("batch_id,condition,qty").eq("variant_id", v)).data!
  .filter((r) => Number(r.qty) !== 0).map((r) => [`${r.batch_id ?? "none"}|${r.condition}`, Number(r.qty)]));
const batch = async (variantId: string, no: string, expiry: string, qty: string) => {
  const b = id();
  await ok(op(O, "batch.create", { id: b, variantId, batchNo: no, expiryDate: expiry }));
  await ok(op(O, "stock.in", { documentId: id(), lines: [{ variantId, batchId: b, locationId: L, qty }] }));
  return b;
};
/** a sale at the till: no batch is named, the server takes the first to expire */
const sell = async (variantId: string, qty: number) => {
  const saleId = id(), lineId = id(), total = (qty * 30).toFixed(2);
  const r = await op(O, "sale.complete", { saleId, documentNo: `${O.device.series}/26-27/B${String(++n).padStart(5, "0")}`, priceMode: "inclusive",
    lines: [{ id: lineId, variantId, locationId: L, name: "Milk", qty: String(qty), unitPrice: "30.00", discount: "0.00", taxRate: "0", taxableValue: total, taxAmount: "0.00", lineTotal: total }],
    payments: [{ method: "cash", amount: total }], totals: { grandTotal: total } });
  expect(["applied", "applied_with_issue"]).toContain(r.status);
  return { saleId, lineId };
};
const giveBack = (s: { saleId: string; lineId: string }, qty: number, restock = "sellable", batchId?: string) => op(O, "sale.return", { saleId: s.saleId, returnId: id(), documentId: id(),
  documentNo: `${O.device.series}R/26-27/B${String(++n).padStart(5, "0")}`, reason: "Unopened", refundMethod: "cash", refundTotal: (qty * 30).toFixed(2),
  lines: [{ saleItemId: s.lineId, qty: String(qty), restock, locationId: L, ...(batchId ? { batchId } : {}) }] });
const milk = () => product(O, "Milk " + ++n, "30.00", { track_batch: true, track_expiry: true });

describe("customer returns of batch-tracked goods", () => {
  it("go back into the batches the sale took, last taken first, across several returns", async () => {
    const { variantId: v } = await milk();
    const b1 = await batch(v, "B1", "2027-01-31", "3"), b2 = await batch(v, "B2", "2027-06-30", "7");
    const s = await sell(v, 5);                                             // 3 of B1, 2 of B2
    expect(await cells(v)).toEqual({ [`${b2}|sellable`]: 5 });
    await ok(giveBack(s, 1));
    expect(await cells(v)).toEqual({ [`${b2}|sellable`]: 6 });
    await ok(giveBack(s, 3));                                               // 1 more of B2, then 2 of B1
    expect(await cells(v)).toEqual({ [`${b1}|sellable`]: 2, [`${b2}|sellable`]: 7 });
  });
  it("go into the batch read from the pack when it is given; a batch of another product is refused", async () => {
    const { variantId: v } = await milk(); const other = await milk();
    const b1 = await batch(v, "B1", "2027-01-31", "3"), b2 = await batch(v, "B2", "2027-06-30", "3");
    const wrong = await batch(other.variantId, "X", "2027-06-30", "1");
    const s = await sell(v, 2);
    expect((await giveBack(s, 1, "sellable", wrong)).reason).toBe("unknown_batch");
    await ok(giveBack(s, 1, "sellable", b2));
    expect(await cells(v)).toEqual({ [`${b1}|sellable`]: 1, [`${b2}|sellable`]: 4 });
  });
  it("damaged ones can be written off afterwards", async () => {
    const { variantId: v } = await milk();
    const b1 = await batch(v, "B1", "2027-01-31", "3");
    await ok(giveBack(await sell(v, 1), 1, "damaged"));
    expect(await cells(v)).toEqual({ [`${b1}|sellable`]: 2, [`${b1}|damaged`]: 1 });
    await ok(op(O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null, lines: [{ variantId: v, batchId: b1, locationId: L, condition: "damaged", qty: "1" }] }));
  });
  it("units sold beyond the recorded stock come back into the batch last sold", async () => {
    const { variantId: v } = await milk();
    const b1 = await batch(v, "B1", "2027-01-31", "1");
    await ok(giveBack(await sell(v, 3), 3));
    expect(await cells(v)).toEqual({ [`${b1}|sellable`]: 3 });
  });
});

describe("stock recorded before batches were tracked", () => {
  it("can be moved, counted, written off and sold; new stock still needs a batch", async () => {
    const L2 = await location(O, "B2");
    const { productId, variantId: v } = await product(O, "Curd", "30.00");
    await stockIn(O, v, L, "10");
    await ok(op(O, "product.update", { id: productId, fields: { track_batch: true, track_expiry: true }, base: { track_batch: false, track_expiry: false } }));
    await ok(op(O, "stock.transfer", { documentId: id(), lines: [{ variantId: v, fromLocationId: L, toLocationId: L2, qty: "2" }] }));
    await ok(op(O, "stock.condition", { documentId: id(), reason: "Leaking", lines: [{ variantId: v, locationId: L2, fromCondition: "sellable", toCondition: "damaged", qty: "2" }] }));
    await ok(op(O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null, lines: [{ variantId: v, locationId: L2, condition: "damaged", qty: "2" }] }));
    await ok(op(O, "stock.count", { countId: id(), locationId: L, reason: "Count", lines: [{ variantId: v, condition: "sellable", expected: "8", counted: "7" }] }));
    expect((await op(O, "stock.in", { documentId: id(), lines: [{ variantId: v, locationId: L, qty: "1" }] })).reason).toBe("batch_required");
    await sell(v, 7);
    expect(await cells(v)).toEqual({});
    // nothing without a batch is left: a batch is needed again
    expect((await op(O, "stock.adjust", { documentId: id(), reason: "Found", lines: [{ variantId: v, locationId: L, delta: "1" }] })).reason).toBe("batch_required");
  });
});

describe("purchase orders", () => {
  it("accept batch-tracked products: the batch is known only when the goods arrive", async () => {
    const { variantId: v } = await milk(); const supplierId = id(), poId = id();
    await ok(op(O, "supplier.upsert", { id: supplierId, fields: { name: "Dairy " + n } }));
    await ok(op(O, "po.create", { id: poId, supplierId, poNo: `PO-B${++n}`, items: [{ id: id(), variantId: v, qty: "5" }] }));
  });
});
