import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, envelope, id, location, op, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { lineAmounts, cartTotals } from "@/lib/tax";

let O: Org;
let seq = 0;
beforeAll(async () => { O = await setupOrg("sales"); });

const docNo = () => `${O.device.series}/26-27/${String(++seq).padStart(6, "0")}`;

function salePayload(lines: { variantId: string; locationId: string; qty: string; price: string; discount?: string; rate?: string }[],
                     payments?: { method: string; amount: string }[], extra: Record<string, unknown> = {}) {
  const mode = "inclusive" as const;
  const t = cartTotals(lines.map((l) => ({ qty: l.qty, unitPrice: l.price, discount: l.discount ?? "0.00", taxRate: l.rate ?? "0" })), mode);
  return {
    saleId: id(), documentNo: docNo(), priceMode: mode,
    lines: lines.map((l, i) => ({ id: id(), variantId: l.variantId, locationId: l.locationId, name: "Item", qty: l.qty,
      unitPrice: l.price, discount: l.discount ?? "0.00", taxRate: l.rate ?? "0", taxableValue: t.amounts[i].taxable,
      taxAmount: t.amounts[i].tax, lineTotal: t.amounts[i].total })),
    payments: payments ?? [{ method: "cash", amount: t.grandTotal }],
    totals: { grandTotal: t.grandTotal }, ...extra,
  };
}

describe("tax arithmetic matches the server exactly", () => {
  it("client lineAmounts() and SQL app.line_amounts() agree (inclusive and exclusive)", async () => {
    const cases = [["3", "99.99", "5.00", "18"], ["1.5", "40.00", "0", "5"], ["7", "12.35", "1.11", "12"], ["2", "0.01", "0", "28"],
      ["0.333", "999.99", "0.01", "3"], ["12", "7.49", "3.33", "0.25"]];
    for (const [q, p, d, r] of cases) for (const mode of ["inclusive", "exclusive"] as const) {
      const { data, error } = await admin().rpc("calc_line_amounts", { p_qty: q, p_price: p, p_discount: d, p_rate: r, p_mode: mode });
      expect(error).toBeNull();
      const row = (data as { gross: number; taxable: number; tax: number; total: number }[])[0];
      const f = (n: number) => Number(n).toFixed(2);
      expect(lineAmounts(q, p, d, r, mode), `${q}x${p}-${d}@${r} ${mode}`)
        .toEqual({ gross: f(row.gross), taxable: f(row.taxable), tax: f(row.tax), total: f(row.total) });
    }
  });
});

describe("D14: completed offline sales are always preserved", () => {
  it("a sale over server stock is recorded in full; balance stays 0; discrepancy opens; resend adds nothing", async () => {
    const s = await location(O, "D14");
    const { variantId } = await product(O, "Short item", "10.00");
    await stockIn(O, variantId, s, "3");
    const env = await envelope(O, "sale.complete", salePayload([{ variantId, locationId: s, qty: "5", price: "10.00" }]));
    const r = await send(O, env);
    expect(r.status).toBe("applied_with_issue");
    expect(r.issues!.map((i) => i.code)).toContain("stock_shortfall");
    expect(await balance(O, variantId, s)).toBe(0);
    const { data: sale } = await admin().from("sales").select("grand_total").eq("id", env.payload.saleId as string).single();
    expect(Number(sale!.grand_total)).toBe(50);
    const { data: disc } = await admin().from("stock_discrepancies").select("id,qty_short,status").eq("variant_id", variantId);
    expect(disc).toHaveLength(1);
    expect(Number(disc![0].qty_short)).toBe(2);
    expect((await send(O, env)).status).toBe("duplicate");
    const { count } = await admin().from("sales").select("*", { count: "exact", head: true }).eq("op_id", env.opId);
    expect(count).toBe(1);

    // no stock-in or count closes it by itself
    await stockIn(O, variantId, s, "4");
    await op(O, "stock.count", { countId: id(), locationId: s, lines: [{ variantId, expected: "4", counted: "4" }] });
    const { data: still } = await admin().from("stock_discrepancies").select("status").eq("id", disc![0].id).single();
    expect(still!.status).toBe("open");

    // a person resolves it: found stock posts linked in and out entries
    const res = await op(O, "discrepancy.resolve", { discrepancyId: disc![0].id, documentId: id(), method: "found_stock",
      qty: "2", locationId: s, note: "Found behind counter" });
    expect(res.status).toBe("applied");
    const { data: done } = await admin().from("stock_discrepancies").select("status,qty_resolved").eq("id", disc![0].id).single();
    expect(done).toEqual({ status: "resolved", qty_resolved: 2 });
    const { data: linked } = await admin().from("inventory_transactions").select("txn_type").eq("discrepancy_id", disc![0].id);
    expect(linked!.map((t) => t.txn_type).sort()).toEqual(["found_stock", "sale_shortfall"]);
    expect(await balance(O, variantId, s)).toBe(4);

    // sale lines reconcile to outflow + discrepancy
    const run = await rpc<{ runId: string }>(O.owner.client, "run_reconciliation", { p_shop: O.shopId });
    const { data: mism } = await admin().from("reconciliation_findings").select("kind").eq("run_id", run.runId).eq("kind", "sale_line_mismatch");
    expect(mism).toHaveLength(0);
  });

  it("rule breaches are flagged, not rejected: discount over limit, credit limit, archived product", async () => {
    const s = await location(O, "RULE");
    const { productId, variantId } = await product(O, "Rule item", "100.00");
    await stockIn(O, variantId, s, "10");
    const sales = await addStaff(O, "sales", "cashier");
    const custId = id();
    await op(O, "customer.upsert", { id: custId, fields: { name: "Ravi", phone: "9876543210", credit_limit: "50.00" } });
    await op(O, "product.update", { id: productId, fields: { archived_at: new Date().toISOString() }, base: { archived_at: null } });
    const payload = salePayload([{ variantId, locationId: s, qty: "1", price: "100.00", discount: "30.00" }],
      [{ method: "credit", amount: "70.00" }], { customerId: custId });
    const r = await op(O, "sale.complete", payload, { actor: sales.id });
    expect(r.status).toBe("applied_with_issue");
    const codes = r.issues!.map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(["discount_over_limit", "credit_limit_exceeded", "archived_product"]));
  });

  it("returns cannot exceed what was sold, restock correctly, and need approval for sales staff", async () => {
    const s = await location(O, "RET");
    const { variantId } = await product(O, "Return item", "25.00");
    await stockIn(O, variantId, s, "5");
    const payload = salePayload([{ variantId, locationId: s, qty: "2", price: "25.00" }]);
    expect((await op(O, "sale.complete", payload)).status).toBe("applied");
    const saleItemId = (payload.lines[0] as { id: string }).id;
    const sales = await addStaff(O, "sales", "retstaff");
    const base = { saleId: payload.saleId, reason: "Unwanted", refundMethod: "cash" };
    const held = await op(O, "sale.return", { ...base, returnId: id(), documentId: id(), documentNo: "R" + docNo(), refundTotal: "25.00",
      lines: [{ saleItemId, qty: "1", restock: "sellable", locationId: s }] }, { actor: sales.id });
    expect(held.reason).toBe("approval_required");
    const ok = await op(O, "sale.return", { ...base, returnId: id(), documentId: id(), documentNo: "R" + docNo(), refundTotal: "25.00",
      lines: [{ saleItemId, qty: "1", restock: "sellable", locationId: s }] }, { actor: sales.id, approver: O.owner.id });
    expect(ok.status).toBe("applied");
    expect(await balance(O, variantId, s)).toBe(4);
    const tooMany = await op(O, "sale.return", { ...base, returnId: id(), documentId: id(), documentNo: "R" + docNo(), refundTotal: "50.00",
      lines: [{ saleItemId, qty: "2", restock: "sellable", locationId: s }] });
    expect(tooMany.reason).toBe("return_exceeds_sold");
    expect(await balance(O, variantId, s)).toBe(4);
  });
});

describe("purchasing (5a)", () => {
  it("order, approve within limit, partial receipt, over-receipt held, invoice and payment", async () => {
    const supplierId = id();
    expect((await op(O, "supplier.upsert", { id: supplierId, fields: { name: "Acme " + id().slice(-5), lead_time_days: 5 } })).status).toBe("applied");
    const { variantId } = await product(O, "PO item");
    const poId = id(), itemId = id();
    expect((await op(O, "po.create", { id: poId, poNo: "PO-" + id().slice(-6), supplierId, items: [{ id: itemId, variantId, qty: "10" }] })).status)
      .toBe("applied");
    const inv = await addStaff(O, "inventory", "poinv");
    expect((await op(O, "po.approve", { id: poId }, { actor: inv.id })).reason).toBe("approval_required");
    await op(O, "cost.po_prices", { poId, items: [{ poItemId: itemId, unitCost: "12.50" }] }, { client: O.owner.client });
    expect((await op(O, "po.approve", { id: poId })).status).toBe("applied");
    const rec = (qty: string, accept = false) => op(O, "purchase.receive", { receiptId: id(), documentId: id(), poId, supplierId,
      locationId: O.receivingId, reference: "INV-1", acceptOverDelivery: accept, lines: [{ poItemId: itemId, variantId, qty }] });
    expect((await rec("6")).status).toBe("applied");
    let { data: po } = await admin().from("purchase_orders").select("status").eq("id", poId).single();
    expect(po!.status).toBe("partially_received");
    const over = await rec("6");
    expect(over.reason).toBe("over_receipt");
    expect((await rec("4")).status).toBe("applied");
    ({ data: po } = await admin().from("purchase_orders").select("status").eq("id", poId).single());
    expect(po!.status).toBe("received");
    expect(await balance(O, variantId, O.receivingId)).toBe(10);

    const invoiceId = id();
    expect((await op(O, "cost.purchase_invoice", { id: invoiceId, supplierId, invoiceNo: "INV-" + id().slice(-5),
      invoiceDate: "2026-12-01", amount: "125.00", taxAmount: "0" }, { client: O.owner.client })).status).toBe("applied");
    expect((await op(O, "cost.supplier_payment", { id: id(), supplierId, amount: "100.00", method: "upi", paidAt: "2026-12-02",
      allocations: [{ invoiceId, amount: "100.00" }] }, { client: O.owner.client })).status).toBe("applied");
    const dues = await rpc<{ suppliers: { id: string; due: number }[] }>(O.owner.client, "report_dues", { p_org: O.orgId });
    expect(Number(dues.suppliers.find((s) => s.id === supplierId)!.due)).toBe(25);

    const ret = await op(O, "purchase.return", { returnId: id(), documentId: id(), supplierId, reason: "Defective",
      lines: [{ variantId, locationId: O.receivingId, qty: "1" }] });
    expect(ret.status).toBe("applied");
    expect(await balance(O, variantId, O.receivingId)).toBe(9);
  });
});

describe("expenses and reports", () => {
  it("expenses are reversed, never edited; profit needs cost and finance permissions", async () => {
    const { data: cats } = await O.owner.client.from("expense_categories").select("id").limit(1);
    const expId = id();
    expect((await op(O, "expense.create", { id: expId, categoryId: cats![0].id, amount: "500.00", paidVia: "cash",
      expenseDate: "2026-12-10", note: "Rent part" })).status).toBe("applied");
    expect((await op(O, "expense.reverse", { id: id(), reversalOf: expId, reason: "Entered twice" })).status).toBe("applied");
    expect((await op(O, "expense.reverse", { id: id(), reversalOf: expId, reason: "again" })).reason).toBe("already_reversed");
    const profit = await rpc<Record<string, number>>(O.owner.client, "report_profit", { p_shop: O.shopId, p_from: "2026-01-01", p_to: "2027-12-31" });
    expect(profit).toHaveProperty("grossProfit");
    expect(profit).toHaveProperty("estimatedNetProfit");
    const mgr = await addStaff(O, "manager", "repmgr");
    const pm = await rpc<Record<string, number | null>>(mgr.client, "report_profit", { p_shop: O.shopId, p_from: "2026-01-01", p_to: "2027-12-31" });
    expect(pm.estimatedNetProfit).toBeNull();     // manager: no net profit (PRD L)
    const sales = await addStaff(O, "sales", "repsales");
    const { error } = await sales.client.rpc("report_cash_flow", { p_shop: O.shopId, p_from: "2026-01-01", p_to: "2027-12-31" });
    expect(error).not.toBeNull();
  });
});
