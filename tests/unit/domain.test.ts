import { describe, expect, it } from "vitest";
import { computeAlerts, simpleReorder, smartReorder, parseDocNo, type AlertInput } from "@/modules/domain";
import { mergePayload, saleComplete, stockTransfer, type CartItem } from "@/modules/ops";

const base = (o: Partial<AlertInput> = {}): AlertInput => ({
  variants: [{ id: "v1", label: "Soap", archived: false }], available: new Map(), settings: new Map(), batches: [],
  batchQty: new Map(), discrepancies: [], today: "2026-12-13", ...o,
});

describe("alerts (offline, Phase 4)", () => {
  it("out of stock and low stock against the minimum, with a reorder suggestion", () => {
    const s = new Map([["v1", { min_stock: "5", max_stock: "20", reorder_qty: "0" }]]);
    expect(computeAlerts(base({ settings: s, available: new Map([["v1", "0"]]) }))[0]).toMatchObject({ kind: "out_of_stock", severity: "critical", suggest: "20.000" });
    expect(computeAlerts(base({ settings: s, available: new Map([["v1", "5"]]) }))[0]).toMatchObject({ kind: "low_stock", suggest: "15.000" });
    expect(computeAlerts(base({ settings: s, available: new Map([["v1", "6"]]) }))).toEqual([]);
    expect(computeAlerts(base({ settings: s, available: new Map([["v1", "21"]]) }))[0].kind).toBe("over_max");
  });
  it("no settings means no threshold alert; archived products are ignored", () => {
    expect(computeAlerts(base({ available: new Map([["v1", "0"]]) }))).toEqual([]);
    const s = new Map([["v1", { min_stock: "5", max_stock: null, reorder_qty: "0" }]]);
    expect(computeAlerts(base({ settings: s, variants: [{ id: "v1", label: "x", archived: true }] }))).toEqual([]);
  });
  it("expiry: expired, expiring soon (critical within 7 days), ignoring batches with no stock", () => {
    const batches = [{ id: "b1", variant_id: "v1", batch_no: "B1", expiry_date: "2026-12-10" }, { id: "b2", variant_id: "v1", batch_no: "B2", expiry_date: "2026-12-18" },
      { id: "b3", variant_id: "v1", batch_no: "B3", expiry_date: "2027-01-05" }, { id: "b4", variant_id: "v1", batch_no: "B4", expiry_date: "2026-12-01" }];
    const a = computeAlerts(base({ batches, batchQty: new Map([["b1", "2"], ["b2", "1"], ["b3", "4"], ["b4", "0"]]) }));
    expect(a.map((x) => [x.kind, x.batchId, x.severity])).toEqual([["expired", "b1", "critical"], ["expiring", "b2", "critical"], ["expiring", "b3", "low"]]);
  });
  it("open discrepancies stay visible with their remaining quantity", () => {
    const a = computeAlerts(base({ discrepancies: [{ variant_id: "v1", qty_short: "3", qty_resolved: "1", detected_at: "2026-12-10T10:00:00Z" }] }));
    expect(a[0]).toMatchObject({ kind: "discrepancy", qty: "2.000", days: 3 });
  });
});

describe("reorder", () => {
  it("simple: reorder quantity, else up to maximum, else twice the minimum", () => {
    expect(simpleReorder("2", { min_stock: 5, max_stock: 20, reorder_qty: 12 })).toBe("12.000");
    expect(simpleReorder("2", { min_stock: 5, max_stock: 20, reorder_qty: 0 })).toBe("18.000");
    expect(simpleReorder("2", { min_stock: 5, max_stock: null, reorder_qty: 0 })).toBe("8.000");
  });
  it("smart (5c): velocity over days in stock, lead time and cover", () => {
    const r = smartReorder({ available: 10, pendingOnOrder: 0, minStock: 5, reorderQty: 0, leadTimeDays: 7, coverDays: 14, netSold30: 60, daysInStock30: 20, historyDays: 60 });
    expect(r).toMatchObject({ rule: "velocity", velocity: 3, reorderPoint: 21, position: 10, suggest: 53 });
  });
  it("smart: open orders count toward the position; short history falls back to the minimum rule", () => {
    expect(smartReorder({ available: 10, pendingOnOrder: 50, minStock: 5, reorderQty: 0, leadTimeDays: 7, coverDays: 14, netSold30: 60, daysInStock30: 20, historyDays: 60 }).suggest).toBe(0);
    expect(smartReorder({ available: 2, pendingOnOrder: 0, minStock: 5, reorderQty: 10, leadTimeDays: 7, coverDays: 14, netSold30: 60, daysInStock30: 20, historyDays: 5 }))
      .toMatchObject({ rule: "minimum", suggest: 10 });
    expect(smartReorder({ available: 0, pendingOnOrder: 0, minStock: 0, reorderQty: 0, leadTimeDays: 7, coverDays: 14, netSold30: -4, daysInStock30: 20, historyDays: 60 }).velocity).toBe(0);
  });
  it("document numbers parse", () => {
    expect(parseDocNo("A/26-27/000042")).toEqual({ series: "A", fy: "26-27", n: 42 });
    expect(parseDocNo("junk")).toBeNull();
  });
});

describe("command builders", () => {
  it("merge payload carries only changed fields with the values the user started from", () => {
    expect(mergePayload("x", { id: "x", name: "A", price: "1.00" }, { name: "B", price: "1.00" })).toEqual({ payload: { id: "x", fields: { name: "B" }, base: { name: "A" } }, changed: true });
    expect(mergePayload("x", { id: "x", name: "A" }, { name: "A" }).changed).toBe(false);
    expect(mergePayload("x", null, { name: "A" }).payload.base).toBeNull();
  });
  it("transfer effects move stock out of the source and into the destination", () => {
    const c = stockTransfer("u", [{ variantId: "v", locationId: "L1", toLocationId: "L2", qty: "5" }]);
    expect(c.effects!.map((e) => [e.locationId, Number(e.delta)])).toEqual(expect.arrayContaining([["L1", -5], ["L2", 5]]));
  });
  it("sale: number allocated in prepare, totals add up, rows are stable across reads", async () => {
    const items: CartItem[] = [
      { lineId: "l1", variantId: "v1", batchId: null, locationId: "L", name: "A", sku: "A", hsn: null, qty: "3", unitPrice: "33.33", listPrice: "33.33", discount: "0.99", taxRate: "18" },
      { lineId: "l2", variantId: "v2", batchId: null, locationId: "L", name: "B", sku: "B", hsn: null, qty: "0.750", unitPrice: "120.00", listPrice: "120.00", discount: "0.00", taxRate: "5" },
    ];
    const { input, documentNoRef } = saleComplete({ seriesCode: "A", actor: "u", customerId: null, priceMode: "inclusive", items, payments: [{ method: "cash", amount: "188.01" }] });
    const payload = { ...input.payload };
    await input.prepare!({ payload, nextCounter: async () => 7 });
    expect(documentNoRef.value).toMatch(/^A\/\d{2}-\d{2}\/000007$/);
    expect(payload.documentNo).toBe(documentNoRef.value);
    const t = (input.payload as { totals: Record<string, string> }).totals;
    expect(t).toEqual({ subtotal: "189.99", discountTotal: "0.99", taxableTotal: expect.any(String), taxTotal: expect.any(String), grandTotal: "189.00" });
    expect((Number(t.taxableTotal) + Number(t.taxTotal)).toFixed(2)).toBe("189.00");
    const ids1 = input.rows!.map((r) => r.row.id), ids2 = input.rows!.map((r) => r.row.id);
    expect(ids1).toEqual(ids2);
    expect(input.rows![0].row.document_no).toBe(documentNoRef.value);
    expect(input.effects).toHaveLength(2);
  });
});
