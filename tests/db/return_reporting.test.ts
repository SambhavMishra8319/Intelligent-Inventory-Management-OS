import { beforeAll, describe, expect, it } from "vitest";
import { admin, balance, envelope, id, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * D48: a customer return is reported on the date it happened, in the shop's time zone (Asia/Kolkata).
 * The sale is made one second before midnight in India; the return exactly at midnight, i.e. the next business day,
 * although both are the same UTC date. Both were recorded offline and synced later (now).
 */
const D1 = "2026-11-20", D2 = "2026-11-21";
const SALE_AT = "2026-11-20T18:29:59Z";           // 23:59:59 IST on D1
const RETURN_AT = "2026-11-20T18:30:00Z";         // 00:00:00 IST on D2 (UTC date still D1)
const num = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? null : Number(v)]));

let O: Org; let v: string; let saleId: string; let lineId: string; let returnId: string;
const report = (fn: string, from: string, to = from) => rpc<unknown>(O.owner.client, fn, { p_shop: O.shopId, p_from: from, p_to: to });
const top = async (from: string, to = from) => ((await report("report_top_products", from, to)) as Record<string, unknown>[]).map((r) =>
  ({ variant: r.variant_id, sold: Number(r.sold_qty), returned: Number(r.returned_qty), qty: Number(r.qty), revenue: Number(r.revenue) }));
let before: unknown[];

beforeAll(async () => {
  O = await setupOrg("retdate");
  v = (await product(O, "Steel bottle", "100.00")).variantId;
  await stockIn(O, v, O.receivingId, "10");
  const cost = await send(O, await envelope(O, "cost.set_average", { variantId: v, avgCost: "40.00", reason: "Opening" }), { client: O.owner.client });
  expect(cost.status).toBe("applied");
  const t = cartTotals([{ qty: "3", unitPrice: "100.00", discount: "0.00", taxRate: "0" }], "inclusive");
  saleId = id(); lineId = id();
  const sale = await send(O, await envelope(O, "sale.complete", { saleId, documentNo: `${O.device.series}/26-27/R00001`, priceMode: "inclusive",
    lines: [{ id: lineId, variantId: v, locationId: O.receivingId, name: "Steel bottle", qty: "3", unitPrice: "100.00", discount: "0.00", taxRate: "0",
      taxableValue: t.amounts[0].taxable, taxAmount: t.amounts[0].tax, lineTotal: t.amounts[0].total }],
    payments: [{ method: "cash", amount: t.grandTotal }], totals: { grandTotal: t.grandTotal } }, { occurredAt: SALE_AT }));
  expect(sale.status).toBe("applied");
  // the reports for D1 as the owner saw them before any return
  before = await Promise.all([report("report_sales_daily", D1), top(D1), report("report_profit", D1), report("report_cash_flow", D1)]);
  returnId = id();
  const ret = await send(O, await envelope(O, "sale.return", { saleId, returnId, documentId: id(), documentNo: `${O.device.series}R/26-27/R00001`,
    reason: "Leaks", refundMethod: "cash", refundTotal: "100.00", lines: [{ saleItemId: lineId, qty: "1", restock: "sellable", locationId: O.receivingId }] },
    { occurredAt: RETURN_AT }));
  expect(ret.status).toBe("applied");
});

describe("returns are reported on the day they happened", () => {
  it("the offline return keeps its own time after sync (not the sale's time, not the sync time)", async () => {
    const { data: r } = await admin().from("sales_returns").select("occurred_at,created_at").eq("id", returnId).single();
    expect(new Date(r!.occurred_at).toISOString()).toBe(new Date(RETURN_AT).toISOString());
    expect(Date.now() - new Date(r!.created_at).getTime()).toBeLessThan(10 * 60_000);
    const { data: pay } = await admin().from("sale_payments").select("occurred_at").eq("return_id", returnId).single();
    expect(new Date(pay!.occurred_at).toISOString()).toBe(new Date(RETURN_AT).toISOString());
    const { data: doc } = await admin().from("stock_documents").select("occurred_at").eq("op_id", (await admin().from("sales_returns").select("op_id").eq("id", returnId).single()).data!.op_id).single();
    expect(new Date(doc!.occurred_at).toISOString()).toBe(new Date(RETURN_AT).toISOString());
  });

  it("the sale's day is unchanged by the later return: sales, top products, profit and cash flow", async () => {
    const after = await Promise.all([report("report_sales_daily", D1), top(D1), report("report_profit", D1), report("report_cash_flow", D1)]);
    expect(after).toEqual(before);
    expect(after[1]).toEqual([{ variant: v, sold: 3, returned: 0, qty: 3, revenue: 300 }]);
  });

  it("sales by day: the refund is on the return's day (midnight belongs to the new day in India)", async () => {
    const days = (await report("report_sales_daily", D1, D2)) as Record<string, unknown>[];
    expect(days.map((d) => ({ ...num(d), day: d.day }))).toEqual([
      { day: D1, bills: 1, gross_sales: 300, revenue: 300, tax: 0, refunds: 0, discounts: 0 },
      { day: D2, bills: 0, gross_sales: 0, revenue: -100, tax: 0, refunds: 100, discounts: 0 }]);
  });

  it("cash flow: the refund is paid on the return's day", async () => {
    expect(num((await report("report_cash_flow", D2)) as Record<string, unknown>)).toMatchObject({ salesReceived: 0, refundsPaid: 100 });
    expect(num((await report("report_cash_flow", D1)) as Record<string, unknown>)).toMatchObject({ salesReceived: 300, refundsPaid: 0 });
  });

  it("profit: revenue and the cost reversal of a sellable return fall on the return's day; stock is sellable again", async () => {
    expect(num((await report("report_profit", D2)) as Record<string, unknown>)).toMatchObject({ revenue: -100, cogs: -40, grossProfit: -60 });
    expect(num((await report("report_profit", D1)) as Record<string, unknown>)).toMatchObject({ revenue: 300, cogs: 120, grossProfit: 180 });
    expect(num((await report("report_profit", D1, D2)) as Record<string, unknown>)).toMatchObject({ revenue: 200, cogs: 80, grossProfit: 120 });
    expect(await balance(O, v, O.receivingId, "sellable")).toBe(8);
  });

  it("top products is period-based: a period with only the return shows it as negative; the two days together net out", async () => {
    expect(await top(D2)).toEqual([{ variant: v, sold: 0, returned: 1, qty: -1, revenue: -100 }]);
    expect(await top(D1, D2)).toEqual([{ variant: v, sold: 3, returned: 1, qty: 2, revenue: 200 }]);
    // the refund the customer received is independent of cost: 100 back, cost reversal 40
    const { data } = await admin().from("sales_return_items").select("amount,restock").eq("return_id", returnId).single();
    expect(data).toEqual({ amount: 100, restock: "sellable" });
  });
});
