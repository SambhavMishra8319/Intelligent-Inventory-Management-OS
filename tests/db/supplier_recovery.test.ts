import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, envelope, id, location, op, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * D51 (your answer to Q15): a supplier credit for damaged customer returns carried at zero is inventory-loss recovery,
 * at the confirmed amount, on its credit date, apart from revenue. Normal supplier returns keep their treatment.
 *
 * Worked example (average cost 40, price 100, no tax):
 *   D1  sell 6                                   revenue 600, cost of goods 240; supplier invoice 400
 *   D2  customer returns 3 damaged               revenue −300, cost of goods unchanged (loss 120 kept, D49)
 *   D2  write off 1 of them                      write-off 0 (carried at zero)
 *   D3  return 2 sellable to the supplier        credited at average cost 80 automatically; no profit effect
 *   D3  return 1 damaged return to the supplier  carried at 0: no loss, no automatic credit
 *   D3  repair the last damaged return           joins sellable stock at zero cost
 *   D4  supplier confirms credit 15 (partial)    recovery 15
 *   D5  supplier confirms credit 10              recovery 10
 *   D1–D5: revenue 300, cost of goods 240, gross 60, write-offs 0, recovery 25, net 85; supplier owed 400 − 80 − 25 = 295
 */
const D = ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"] as const;
const at = (d: string) => `${d}T06:00:00Z`;
const num = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? null : Number(v)]));

interface Ctx { O: Org; v: string; L: string; supplier: string; saleId: string; lineId: string; n: number }

async function setup(label: string, qty: string, sold: string): Promise<Ctx> {
  const O = await setupOrg(label);
  const L = await location(O, "R1");
  const v = (await product(O, "Clay lamp", "100.00")).variantId;
  await stockIn(O, v, L, qty);
  expect((await op(O, "cost.set_average", { variantId: v, avgCost: "40.00", reason: "Opening" }, { client: O.owner.client })).status).toBe("applied");
  const supplier = id();
  expect((await op(O, "supplier.upsert", { id: supplier, fields: { name: "Potter " + supplier.slice(-5) } })).status).toBe("applied");
  const t = cartTotals([{ qty: sold, unitPrice: "100.00", discount: "0.00", taxRate: "0" }], "inclusive");
  const saleId = id(), lineId = id();
  expect((await op(O, "sale.complete", { saleId, documentNo: `${O.device.series}/26-27/S00001`, priceMode: "inclusive",
    lines: [{ id: lineId, variantId: v, locationId: L, name: "Clay lamp", qty: sold, unitPrice: "100.00", discount: "0.00", taxRate: "0",
      taxableValue: t.amounts[0].taxable, taxAmount: t.amounts[0].tax, lineTotal: t.amounts[0].total }],
    payments: [{ method: "cash", amount: t.grandTotal }], totals: { grandTotal: t.grandTotal } }, { occurredAt: at(D[0]) })).status).toBe("applied");
  return { O, v, L, supplier, saleId, lineId, n: 0 };
}

const customerReturn = (c: Ctx, qty: string, day: string) => op(c.O, "sale.return", { saleId: c.saleId, returnId: id(), documentId: id(),
  documentNo: `${c.O.device.series}R/26-27/S${String(++c.n).padStart(5, "0")}`, reason: "Cracked", refundMethod: "cash",
  refundTotal: (Number(qty) * 100).toFixed(2), lines: [{ saleItemId: c.lineId, qty, restock: "damaged", locationId: c.L }] }, { occurredAt: at(day) });
const supplierReturn = async (c: Ctx, condition: string, qty: string, day: string) => {
  const returnId = id();
  const r = await op(c.O, "purchase.return", { returnId, documentId: id(), supplierId: c.supplier, reason: "Back to supplier",
    lines: [{ variantId: c.v, locationId: c.L, condition, qty }] }, { occurredAt: at(day) });
  expect(r.status).toBe("applied");
  return returnId;
};
const credit = (c: Ctx, returnId: string, amount: string, extra: Record<string, unknown> = {}, occurredAt = at(D[3])) =>
  envelope(c.O, "cost.supplier_credit", { id: id(), returnId, amount, reference: "CN-" + id().slice(-4), ...extra }, { occurredAt });
const sendCost = (c: Ctx, env: Awaited<ReturnType<typeof envelope>>) => send(c.O, env, { client: c.O.owner.client });
const profit = async (c: Ctx, from: string, to = from) =>
  num(await rpc<Record<string, unknown>>(c.O.owner.client, "report_profit", { p_shop: c.O.shopId, p_from: from, p_to: to }));
const supplierDue = async (c: Ctx) =>
  Number((await rpc<{ suppliers: { id: string; due: number }[] }>(c.O.owner.client, "report_dues", { p_org: c.O.orgId })).suppliers.find((s) => s.id === c.supplier)?.due ?? 0);
const returnCost = async (returnId: string) =>
  Number((await admin().from("purchase_return_costs").select("amount").eq("id", returnId).single()).data!.amount);

describe("supplier credit for damaged customer returns is inventory-loss recovery (D51)", () => {
  let c: Ctx; let normalReturn: string; let recoveryReturn: string; let firstCredit: Awaited<ReturnType<typeof envelope>>;

  beforeAll(async () => {
    c = await setup("recov", "12", "6");                                          // sellable 6 left
    expect((await op(c.O, "cost.purchase_invoice", { id: id(), supplierId: c.supplier, invoiceNo: "PT-" + id().slice(-5), invoiceDate: D[0],
      amount: "400.00", taxAmount: "0" }, { client: c.O.owner.client })).status).toBe("applied");
    expect((await customerReturn(c, "3", D[1])).status).toBe("applied");          // damaged 3 at zero
    expect((await op(c.O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null,
      lines: [{ variantId: c.v, locationId: c.L, condition: "damaged", qty: "1" }] }, { occurredAt: at(D[1]) })).status).toBe("applied");
    normalReturn = await supplierReturn(c, "sellable", "2", D[2]);                // sellable 4
    recoveryReturn = await supplierReturn(c, "damaged", "1", D[2]);               // damaged 1
    expect((await op(c.O, "stock.condition", { documentId: id(), reason: "Repaired", lines: [{ variantId: c.v, locationId: c.L,
      fromCondition: "damaged", toCondition: "sellable", qty: "1" }] }, { occurredAt: at(D[2]) })).status).toBe("applied");
  });

  it("a normal supplier return keeps its treatment: credited at average cost when made, no profit effect", async () => {
    expect(await returnCost(normalReturn)).toBe(80);
    const { data: lines } = await admin().from("purchase_return_items").select("recovery").eq("return_id", normalReturn);
    expect(lines).toEqual([{ recovery: false }]);
  });

  it("a return of damaged customer returns is not credited automatically and leaves stock at its zero carrying value", async () => {
    expect(await returnCost(recoveryReturn)).toBe(0);
    const { data: line } = await admin().from("purchase_return_items").select("id,recovery").eq("return_id", recoveryReturn).single();
    expect(line!.recovery).toBe(true);
    const { data: tx } = await admin().from("inventory_transactions").select("txn_type,qty,inventory_transaction_costs(unit_cost)").eq("ref_item_id", line!.id).single();
    expect([tx!.txn_type, Number(tx!.qty), Number((tx!.inventory_transaction_costs as unknown as { unit_cost: number }).unit_cost)]).toEqual(["purchase_return", 1, 0]);
    expect([await balance(c.O, c.v, c.L, "damaged"), await balance(c.O, c.v, c.L, "sellable")]).toEqual([0, 5]);
    expect(await supplierDue(c)).toBe(320);                                       // 400 − 80; nothing assumed for the damaged unit
  });

  it("a credit for a normal return is refused (it was already credited at average cost)", async () => {
    const r = await sendCost(c, await credit(c, normalReturn, "10.00"));
    expect(r.status).toBe("rejected");
  });

  it("partial credits at the confirmed amounts, each on its own credit date; a resend is applied once", async () => {
    firstCredit = await credit(c, recoveryReturn, "15.00");
    const all = await Promise.all([sendCost(c, firstCredit), sendCost(c, firstCredit), sendCost(c, firstCredit)]);
    expect(all.map((r) => r.status).sort()).toEqual(["applied", "duplicate", "duplicate"]);
    const again = await sendCost(c, await credit(c, recoveryReturn, "15.00", { id: (firstCredit.payload as { id: string }).id }));
    expect(again.status).toBe("conflict");                                       // same credit under a new operation
    expect((await sendCost(c, await credit(c, recoveryReturn, "10.00", { creditDate: D[4] }))).status).toBe("applied");
    const { data: rows } = await admin().from("supplier_return_credits").select("amount,credit_date,supplier_id,return_id").eq("return_id", recoveryReturn).order("credit_date");
    expect(rows!.map((r) => [Number(r.amount), r.credit_date, r.supplier_id])).toEqual([[15, D[3], c.supplier], [10, D[4], c.supplier]]);
    expect(await supplierDue(c)).toBe(295);
  });

  it("profit: recovery apart from revenue, on the credit dates; no cost of goods reversed; no loss counted twice", async () => {
    expect(await profit(c, D[1])).toMatchObject({ revenue: -300, cogs: 0, damagedReturns: 120, writeOffs: 0, inventoryRecovery: 0 });
    expect(await profit(c, D[2])).toMatchObject({ revenue: 0, cogs: 0, writeOffs: 0, inventoryRecovery: 0, estimatedNetProfit: 0 });
    expect(await profit(c, D[3])).toMatchObject({ revenue: 0, cogs: 0, writeOffs: 0, inventoryRecovery: 15, estimatedNetProfit: 15 });
    expect(await profit(c, D[4])).toMatchObject({ revenue: 0, inventoryRecovery: 10, estimatedNetProfit: 10 });
    expect(await profit(c, D[0], D[4])).toMatchObject({ revenue: 300, cogs: 240, grossProfit: 60, damagedReturns: 120, writeOffs: 0,
      inventoryRecovery: 25, estimatedNetProfit: 85 });
  });

  it("cash flow is unchanged by a credit (no money moved); stock value and reconciliation agree", async () => {
    const cash = num(await rpc<Record<string, unknown>>(c.O.owner.client, "report_cash_flow", { p_shop: c.O.shopId, p_from: D[3], p_to: D[4] }));
    expect(cash).toMatchObject({ salesReceived: 0, refundsPaid: 0, supplierPayments: 0 });
    const val = await rpc<Record<string, unknown>[]>(c.O.owner.client, "report_stock_valuation", { p_shop: c.O.shopId });
    expect(val.map((r) => [r.condition, Number(r.qty), Number(r.value)])).toEqual([["sellable", 5, 160]]);   // 4 at 40 + repaired at 0
    expect((await rpc<{ findings: number }>(c.O.owner.client, "run_reconciliation", { p_shop: c.O.shopId })).findings).toBe(0);
  });

  it("an offline credit keeps its time: without a credit date it counts on the business date in India when it was made", async () => {
    const night = await credit(c, recoveryReturn, "5.00", {}, `${D[3]}T18:45:00Z`);   // 00:15 on D5 in India, UTC date D4
    expect((await sendCost(c, night)).status).toBe("applied");
    const { data } = await admin().from("supplier_return_credits").select("credit_date").eq("id", (night.payload as { id: string }).id).single();
    expect(data!.credit_date).toBe(D[4]);
    expect((await profit(c, D[4])).inventoryRecovery).toBe(15);
  });

  it("invalid credits are refused: zero, negative, unknown return", async () => {
    for (const amount of ["0", "-5.00", "abc"]) expect((await sendCost(c, await credit(c, recoveryReturn, amount))).status, amount).toBe("rejected");
    expect((await sendCost(c, await credit(c, id(), "5.00"))).status).toBe("conflict");
  });

  it("credits are cost data: hidden from staff without cost access, and only a cost user's session can record one", async () => {
    const seller = await addStaff(c.O, "sales", "recsales");
    const { data, error } = await seller.client.from("supplier_return_credits").select("id");
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const r = await send(c.O, await envelope(c.O, "cost.supplier_credit", { id: id(), returnId: recoveryReturn, amount: "1.00" }, { actor: seller.id }), { client: seller.client })
      .then((x) => x.status, (e: Error) => e.message);
    expect(r).not.toBe("applied");
    const { count } = await admin().from("supplier_return_credits").select("id", { count: "exact", head: true }).eq("return_id", recoveryReturn);
    expect(count).toBe(3);
    const upd = await admin().from("supplier_return_credits").update({ amount: 1 }).eq("return_id", recoveryReturn);
    expect(upd.error?.message).toContain("append_only");
  });
});

describe("mixed damaged stock sent back to the supplier (D49 pool average + D51)", () => {
  it("the shop-damaged part of the carrying value is a loss on the return date; the credit is recovery; each loss once", async () => {
    const c = await setup("recmix", "6", "2");                                     // sellable 4
    expect((await customerReturn(c, "1", D[1])).status).toBe("applied");          // damaged pool 1 at 0
    expect((await op(c.O, "stock.condition", { documentId: id(), reason: "Dropped", lines: [{ variantId: c.v, locationId: c.L,
      fromCondition: "sellable", toCondition: "damaged", qty: "1" }] }, { occurredAt: at(D[1]) })).status).toBe("applied");   // pool 2 at 20
    const ret = await supplierReturn(c, "damaged", "2", D[2]);
    expect(await returnCost(ret)).toBe(0);
    expect((await sendCost(c, await credit(c, ret, "50.00", { creditDate: D[3] }))).status).toBe("applied");
    expect(await profit(c, D[2])).toMatchObject({ writeOffs: 40, inventoryRecovery: 0 });    // 2 × 20: the shop-damaged unit's 40
    expect(await profit(c, D[3])).toMatchObject({ writeOffs: 0, inventoryRecovery: 50 });
    // losses: customer return 40 (cost of goods, D2) + shop damage 40 (D3 return date) = 2 units × 40, once each; recovered 50
    expect(await profit(c, D[0], D[3])).toMatchObject({ revenue: 100, cogs: 80, damagedReturns: 40, writeOffs: 40, inventoryRecovery: 50,
      estimatedNetProfit: 30 });
    const { data: pools } = await admin().from("stock_pool_costs").select("unit_cost").eq("variant_id", c.v);
    expect(pools).toEqual([]);
    expect((await rpc<{ findings: number }>(c.O.owner.client, "run_reconciliation", { p_shop: c.O.shopId })).findings).toBe(0);
  });
});

describe("mixed damaged stock: carrying value leaves inventory on each supplier-return date (D53, your answer to Q16)", () => {
  /**
   * Pool: 1 customer return at 0 + 1 shop-damaged unit at 40 = 2 at 20 (D49 pool average).
   *   D2  return 1 of the 2 to the supplier       loss 20 on D2; damaged stock 1 at 20 left (value 20)
   *   D3  return the other one                    loss 20 on D3; no damaged stock left (value 0)
   *   D4  confirmed credit 30 (made offline on D4, synced later; sent twice)   recovery 30 on D4
   *   D5  confirmed credit 15 for the second return                           recovery 15 on D5
   *   D1–D5: revenue 100, cost of goods 80, damaged returns 40, losses 40, recovery 45, net 25
   */
  it("partial returns, partial credits, offline order and duplicates: stock value and profit reconcile", async () => {
    const c = await setup("recmix2", "6", "2");                                    // sellable 4 at 40
    expect((await customerReturn(c, "1", D[1])).status).toBe("applied");
    expect((await op(c.O, "stock.condition", { documentId: id(), reason: "Dropped", lines: [{ variantId: c.v, locationId: c.L,
      fromCondition: "sellable", toCondition: "damaged", qty: "1" }] }, { occurredAt: at(D[1]) })).status).toBe("applied");
    const value = async () => (await rpc<Record<string, unknown>[]>(c.O.owner.client, "report_stock_valuation", { p_shop: c.O.shopId }))
      .map((r) => [r.condition, Number(r.qty), Number(r.value)]).sort();
    expect(await value()).toEqual([["damaged", 2, 40], ["sellable", 3, 120]]);

    const first = await supplierReturn(c, "damaged", "1", D[1]);
    expect(await returnCost(first)).toBe(0);                                       // no credit assumed
    expect(await value()).toEqual([["damaged", 1, 20], ["sellable", 3, 120]]);    // 20 left inventory on D2
    expect(await profit(c, D[1])).toMatchObject({ revenue: -100, cogs: 0, damagedReturns: 40, writeOffs: 20, inventoryRecovery: 0 });

    const second = await supplierReturn(c, "damaged", "1", D[2]);
    expect(await returnCost(second)).toBe(0);
    expect(await value()).toEqual([["sellable", 3, 120]]);
    expect(await profit(c, D[2])).toMatchObject({ writeOffs: 20, inventoryRecovery: 0, estimatedNetProfit: -20 });
    expect(await supplierDue(c)).toBe(0);                                          // nothing credited automatically

    // made offline on D4 (no credit date given), reaches the server later, twice at once, then once more
    const offline = await credit(c, first, "30.00", { creditDate: undefined }, at(D[3]));
    const sent = await Promise.all([sendCost(c, offline), sendCost(c, offline)]);
    expect(sent.map((s) => s.status).sort()).toEqual(["applied", "duplicate"]);
    expect((await sendCost(c, offline)).status).toBe("duplicate");
    const doubleClick = await credit(c, first, "30.00", { id: (offline.payload as { id: string }).id }, at(D[3]));
    expect((await sendCost(c, doubleClick)).status).toBe("conflict");            // same credit under a second operation
    expect((await sendCost(c, await credit(c, second, "15.00", { creditDate: D[4] }))).status).toBe("applied");
    const { data: rows } = await admin().from("supplier_return_credits").select("amount, credit_date").in("return_id", [first, second]).order("credit_date");
    expect(rows!.map((r) => [Number(r.amount), r.credit_date])).toEqual([[30, D[3]], [15, D[4]]]);

    expect(await profit(c, D[3])).toMatchObject({ revenue: 0, cogs: 0, writeOffs: 0, inventoryRecovery: 30, estimatedNetProfit: 30 });
    expect(await profit(c, D[4])).toMatchObject({ writeOffs: 0, inventoryRecovery: 15, estimatedNetProfit: 15 });
    expect(await profit(c, D[0], D[4])).toMatchObject({ revenue: 100, cogs: 80, grossProfit: 20, damagedReturns: 40, writeOffs: 40,
      inventoryRecovery: 45, estimatedNetProfit: 25 });
    expect(await supplierDue(c)).toBe(-45);                                        // the supplier owes the shop the credits
    expect(await value()).toEqual([["sellable", 3, 120]]);                         // credits do not touch stock value
    const cash = num(await rpc<Record<string, unknown>>(c.O.owner.client, "report_cash_flow", { p_shop: c.O.shopId, p_from: D[3], p_to: D[4] }));
    expect(cash).toMatchObject({ salesReceived: 0, refundsPaid: 0, supplierPayments: 0 });
    expect((await rpc<{ findings: number }>(c.O.owner.client, "run_reconciliation", { p_shop: c.O.shopId })).findings).toBe(0);
  });
});
