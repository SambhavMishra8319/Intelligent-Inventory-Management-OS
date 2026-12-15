import { beforeAll, describe, expect, it } from "vitest";
import { admin, envelope, id, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * Phase 2 QA, financial reconciliation: one business day played back as offline work (every operation carries that
 * day's time; the server receives it today). Each report figure must equal the hand-worked figure and the underlying rows.
 */
const DAY = "2026-11-10";
const AT = `${DAY}T06:30:00Z`;          // 12:00 in India
const num = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? null : Number(v)]));

let O: Org;
let seq = 0;
const ids = { A: "", B: "", cust: "", supplier: "", s1: { saleId: "", lineId: "" } };
const sent: Record<string, Awaited<ReturnType<typeof envelope>>> = {};

function sale(lines: { variantId: string; qty: string; price: string; discount?: string }[], payments: (total: string) => { method: string; amount: string }[],
  extra: Record<string, unknown> = {}) {
  const t = cartTotals(lines.map((l) => ({ qty: l.qty, unitPrice: l.price, discount: l.discount ?? "0.00", taxRate: "0" })), "inclusive");
  return { saleId: id(), documentNo: `${O.device.series}/26-27/R${String(++seq).padStart(5, "0")}`, priceMode: "inclusive",
    lines: lines.map((l, i) => ({ id: id(), variantId: l.variantId, locationId: O.receivingId, name: "Item", qty: l.qty, unitPrice: l.price,
      discount: l.discount ?? "0.00", taxRate: "0", taxableValue: t.amounts[i].taxable, taxAmount: t.amounts[i].tax, lineTotal: t.amounts[i].total })),
    payments: payments(t.grandTotal), totals: { grandTotal: t.grandTotal }, ...extra };
}
async function apply(type: string, payload: Record<string, unknown>, opts: { owner?: boolean; key?: string } = {}) {
  const env = await envelope(O, type, payload, { occurredAt: AT });
  if (opts.key) sent[opts.key] = env;
  const r = await send(O, env, opts.owner ? { client: O.owner.client } : {});
  expect(r.status, `${type}: ${JSON.stringify(r)}`).toBe("applied");
  return r;
}

beforeAll(async () => {
  O = await setupOrg("recon");
  ids.A = (await product(O, "Rice 1kg", "50.00")).variantId;
  ids.B = (await product(O, "Dal loose", "33.33")).variantId;
  await stockIn(O, ids.A, O.receivingId, "20");
  await stockIn(O, ids.B, O.receivingId, "10");
  await apply("cost.set_average", { variantId: ids.A, avgCost: "30.00", reason: "Opening cost" }, { owner: true });
  await apply("cost.set_average", { variantId: ids.B, avgCost: "20.00", reason: "Opening cost" }, { owner: true });
  ids.cust = id(); ids.supplier = id();
  await apply("customer.upsert", { id: ids.cust, fields: { name: "Meena", credit_limit: "1000.00" } });
  await apply("supplier.upsert", { id: ids.supplier, fields: { name: "Grain Mart " + id().slice(-4) } });

  // S1: 2 × 50 with 5 off = 95 cash · S2: 1.5 kg × 33.33 = 49.995 → 50.00 on credit · S3: 1 × 50 paid 20 cash + 30 UPI
  const s1 = sale([{ variantId: ids.A, qty: "2", price: "50.00", discount: "5.00" }], (t) => [{ method: "cash", amount: t }]);
  ids.s1 = { saleId: s1.saleId, lineId: s1.lines[0].id };
  await apply("sale.complete", s1, { key: "sale" });
  await apply("sale.complete", sale([{ variantId: ids.B, qty: "1.5", price: "33.33" }], (t) => [{ method: "credit", amount: t }], { customerId: ids.cust }));
  await apply("sale.complete", sale([{ variantId: ids.A, qty: "1", price: "50.00" }], () => [{ method: "cash", amount: "20.00" }, { method: "upi", amount: "30.00" }]));
  // one unit of S1 comes back into sellable stock: refund 95 × 1/2 = 47.50 cash
  await apply("sale.return", { saleId: s1.saleId, returnId: id(), documentId: id(), documentNo: `${O.device.series}R/26-27/R00001`, reason: "Unwanted",
    refundMethod: "cash", refundTotal: "47.50", lines: [{ saleItemId: s1.lines[0].id, qty: "1", restock: "sellable", locationId: O.receivingId }] });
  await apply("customer.payment", { id: id(), customerId: ids.cust, amount: "20.00", method: "cash", reference: "" }, { key: "payment" });
  const { data: cats } = await O.owner.client.from("expense_categories").select("id").limit(1);
  await apply("expense.create", { id: id(), categoryId: cats![0].id, amount: "100.00", paidVia: "cash", expenseDate: DAY, payee: "Electrician", note: "" }, { key: "expense" });
  const wrong = id();
  await apply("expense.create", { id: wrong, categoryId: cats![0].id, amount: "40.00", paidVia: "upi", expenseDate: DAY, payee: "Typo", note: "" });
  await apply("expense.reverse", { id: id(), reversalOf: wrong, reason: "Entered by mistake" });
  // one bag written off (cost 30)
  await apply("stock.out", { documentId: id(), reason: "Rat damage", lines: [{ variantId: ids.A, locationId: O.receivingId, qty: "1" }] });
  // supplier bill 600, 250 paid
  const invoiceId = id();
  await apply("cost.purchase_invoice", { id: invoiceId, supplierId: ids.supplier, invoiceNo: "GM-" + id().slice(-5), invoiceDate: DAY, amount: "600.00", taxAmount: "0" }, { owner: true });
  await apply("cost.supplier_payment", { id: id(), supplierId: ids.supplier, amount: "250.00", method: "bank", paidAt: DAY, allocations: [{ invoiceId, amount: "250.00" }] }, { owner: true });
});

const day = (fn: string) => rpc<Record<string, unknown>>(O.owner.client, fn, { p_shop: O.shopId, p_from: DAY, p_to: DAY });

describe("reports reconcile to the hand-worked day and to the underlying rows", () => {
  it("rounding: 1.5 × 33.33 = 49.995 is billed as 50.00 (half away from zero), on the device and the server", async () => {
    const { data } = await admin().from("sales").select("grand_total,credit_total").eq("customer_id", ids.cust).single();
    expect(num(data!)).toEqual({ grand_total: 50, credit_total: 50 });
  });

  it("sales by day", async () => {
    const [d] = await rpc<Record<string, unknown>[]>(O.owner.client, "report_sales_daily", { p_shop: O.shopId, p_from: DAY, p_to: DAY });
    // gross 95 + 50 + 50; revenue = 195 − 47.50 returned; no tax while registration is unconfirmed (D18)
    expect(num(d)).toMatchObject({ bills: 3, gross_sales: 195, revenue: 147.5, tax: 0, refunds: 47.5, discounts: 5 });
    const { data: rows } = await admin().from("sales").select("grand_total,discount_total").eq("shop_id", O.shopId);
    expect(rows!.reduce((t, r) => t + Number(r.grand_total), 0)).toBe(195);
  });

  it("cash flow", async () => {
    // received 95 + 20 + 30 (credit is not money); refunds 47.50; dues 20; expenses 100 + 40 − 40; supplier 250
    expect(num(await day("report_cash_flow"))).toEqual({ salesReceived: 145, refundsPaid: 47.5, customerDuesReceived: 20, expensesPaid: 100,
      supplierPayments: 250, net: -232.5 });
    const { data: pays } = await admin().from("sale_payments").select("kind,method,amount").eq("shop_id", O.shopId);
    const sum = (f: (p: { kind: string; method: string }) => boolean) => pays!.filter(f).reduce((t, p) => t + Number(p.amount), 0);
    expect(sum((p) => p.kind === "payment" && p.method !== "credit")).toBe(145);
    expect(sum((p) => p.kind === "refund")).toBe(47.5);
  });

  it("top products: net of returns", async () => {
    const top = await rpc<{ variant_id: string; qty: number; revenue: number }[]>(O.owner.client, "report_top_products", { p_shop: O.shopId, p_from: DAY, p_to: DAY });
    expect(top.map((t) => [t.variant_id, Number(t.qty), Number(t.revenue)])).toEqual([[ids.A, 2, 97.5], [ids.B, 1.5, 50]]);
  });

  it("dues: customer 50 − 20, supplier 600 − 250", async () => {
    const d = await rpc<{ customers: { id: string; due: number }[]; suppliers: { id: string; due: number }[] }>(O.owner.client, "report_dues", { p_org: O.orgId });
    expect(d.customers.map((c) => [c.id, Number(c.due)])).toEqual([[ids.cust, 30]]);
    expect(d.suppliers.map((s) => [s.id, Number(s.due)])).toEqual([[ids.supplier, 350]]);
  });

  it("stock value: A 20 − 2 − 1 + 1 − 1 = 17 × 30; B 10 − 1.5 = 8.5 × 20; ledger = balances", async () => {
    const v = await rpc<{ variant_id: string; qty: number; value: number }[]>(O.owner.client, "report_stock_valuation", { p_shop: O.shopId });
    expect(v.map((r) => [r.variant_id, Number(r.qty), Number(r.value)]).sort()).toEqual([[ids.A, 17, 510], [ids.B, 8.5, 170]].sort());
    const run = await rpc<{ findings: number }>(O.owner.client, "run_reconciliation", { p_shop: O.shopId });
    expect(run.findings).toBe(0);
  });

  it("profit for the day the work happened, including the write-off made that day (business date, not sync time)", async () => {
    // revenue 147.50; COGS (2 + 1) × 30 + 1.5 × 20 − 1 returned × 30 = 90; expenses 100; write-off 30
    expect(num(await day("report_profit"))).toEqual({ revenue: 147.5, cogs: 90, grossProfit: 57.5, provisionalCostLines: 0, damagedReturns: 0,
      expenses: 100, writeOffs: 30, inventoryRecovery: 0, estimatedNetProfit: -72.5 });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const t = num(await rpc(O.owner.client, "report_profit", { p_shop: O.shopId, p_from: today, p_to: today }));
    expect(t.writeOffs).toBe(0);         // synced today, but it happened on DAY
  });
});

describe("duplicate submissions and interrupted requests change no figure", () => {
  it("re-sending a sale, a customer payment and an expense returns duplicate; every report is unchanged", async () => {
    const before = await Promise.all([day("report_cash_flow"), day("report_profit"),
      rpc(O.owner.client, "report_dues", { p_org: O.orgId })]);
    for (const k of ["sale", "payment", "expense"]) {
      const results = await Promise.all([send(O, sent[k]), send(O, sent[k])]);   // a lost reply, resent twice at once
      expect(results.map((r) => r.status)).toEqual(["duplicate", "duplicate"]);
    }
    const after = await Promise.all([day("report_cash_flow"), day("report_profit"),
      rpc(O.owner.client, "report_dues", { p_org: O.orgId })]);
    expect(after).toEqual(before);
    const count = async (t: string) => (await admin().from(t).select("id", { count: "exact", head: true }).eq("organization_id", O.orgId)).count;
    expect([await count("sales"), await count("customer_payments"), await count("expenses")]).toEqual([3, 1, 3]);
  });
});
