import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, envelope, id, ledgerSum, location, op, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * D49 (Q14 answered 2026-12-14): a damaged customer return keeps its cost of goods as a loss and is carried in stock at zero.
 * Damaged/expired stock holding such units keeps a pool-average carrying cost per location and condition; a repaired unit
 * joins sellable stock at that cost. Sellable returns are unchanged. Average cost 40, price 100, no tax.
 */
const D1 = "2026-11-20", D2 = "2026-11-21", D3 = "2026-11-22";
const at = (d: string) => `${d}T06:00:00Z`;        // 11:30 in India
const num = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? null : Number(v)]));

interface Ctx { O: Org; v: string; L: string; lineId: string; saleId: string; n: number }

async function setup(label: string, qty: string, sold: string): Promise<Ctx> {
  const O = await setupOrg(label);
  const L = await location(O, "R1");
  const v = (await product(O, "Ceramic mug", "100.00")).variantId;
  await stockIn(O, v, L, qty);
  expect((await op(O, "cost.set_average", { variantId: v, avgCost: "40.00", reason: "Opening" }, { client: O.owner.client })).status).toBe("applied");
  const t = cartTotals([{ qty: sold, unitPrice: "100.00", discount: "0.00", taxRate: "0" }], "inclusive");
  const saleId = id(), lineId = id();
  const sale = await op(O, "sale.complete", { saleId, documentNo: `${O.device.series}/26-27/D00001`, priceMode: "inclusive",
    lines: [{ id: lineId, variantId: v, locationId: L, name: "Ceramic mug", qty: sold, unitPrice: "100.00", discount: "0.00", taxRate: "0",
      taxableValue: t.amounts[0].taxable, taxAmount: t.amounts[0].tax, lineTotal: t.amounts[0].total }],
    payments: [{ method: "cash", amount: t.grandTotal }], totals: { grandTotal: t.grandTotal } }, { occurredAt: at(D1) });
  expect(sale.status).toBe("applied");
  return { O, v, L, lineId, saleId, n: 0 };
}

const returnPayload = (c: Ctx, restock: "sellable" | "damaged" | "none", locationId: string | null = c.L) =>
  ({ saleId: c.saleId, returnId: id(), documentId: id(), documentNo: `${c.O.device.series}R/26-27/D${String(++c.n).padStart(5, "0")}`,
     reason: restock === "damaged" ? "Cracked handle" : "Changed mind", refundMethod: "cash", refundTotal: "100.00",
     lines: [{ saleItemId: c.lineId, qty: "1", restock, locationId }] });

const profit = async (c: Ctx, from: string, to = from) =>
  num(await rpc<Record<string, unknown>>(c.O.owner.client, "report_profit", { p_shop: c.O.shopId, p_from: from, p_to: to }));
const valuation = async (c: Ctx) =>
  Object.fromEntries((await rpc<Record<string, unknown>[]>(c.O.owner.client, "report_stock_valuation", { p_shop: c.O.shopId }))
    .map((r) => [r.condition, { qty: Number(r.qty), value: Number(r.value), hasCost: r.has_cost }]));
const pool = async (c: Ctx, loc: string, cond = "damaged") => {
  const { data } = await admin().from("stock_pool_costs").select("unit_cost").eq("location_id", loc).eq("variant_id", c.v).eq("condition", cond).maybeSingle();
  return data ? Number(data.unit_cost) : null;
};
const avgCost = async (c: Ctx) =>
  Number((await admin().from("variant_costs").select("avg_cost").eq("shop_id", c.O.shopId).eq("variant_id", c.v).single()).data!.avg_cost);
const condition = (c: Ctx, from: string, to: string, qty: string, d: string) =>
  op(c.O, "stock.condition", { documentId: id(), reason: "Sorted", lines: [{ variantId: c.v, locationId: c.L, fromCondition: from, toCondition: to, qty }] },
     { occurredAt: at(d) });
const writeOff = (c: Ctx, qty: string, d: string) =>
  op(c.O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null, lines: [{ variantId: c.v, locationId: c.L, condition: "damaged", qty }] },
     { occurredAt: at(d) });

describe("damaged customer return: cost of goods not reversed, carried at zero (D49)", () => {
  let c: Ctx; let d1Before: unknown; let dmgReturnId: string; let dmgEnv: Awaited<ReturnType<typeof envelope>>;

  beforeAll(async () => {
    c = await setup("dmgret", "12", "6");        // sellable 6 left; sale cost 6 × 40 = 240 on D1
    d1Before = await profit(c, D1);
    const p = returnPayload(c, "damaged");
    dmgReturnId = p.returnId;
    dmgEnv = await envelope(c.O, "sale.return", p, { occurredAt: at(D2) });
    expect((await send(c.O, dmgEnv)).status).toBe("applied");
  });

  it("goes to damaged stock, not sellable, and is linked sale → return line → ledger entry at zero cost → audit", async () => {
    expect([await balance(c.O, c.v, c.L, "damaged"), await balance(c.O, c.v, c.L, "sellable")]).toEqual([1, 6]);
    expect(await ledgerSum(c.v, c.L, "damaged")).toBe(1);
    const { data: ri } = await admin().from("sales_return_items").select("id,sale_item_id,restock,cost_reversed,amount").eq("return_id", dmgReturnId).single();
    expect(ri).toMatchObject({ sale_item_id: c.lineId, restock: "damaged", cost_reversed: false });
    const { data: txn } = await admin().from("inventory_transactions").select("id,txn_type,to_condition,qty").eq("ref_item_id", ri!.id).single();
    expect(txn).toMatchObject({ txn_type: "sale_return", to_condition: "damaged", qty: 1 });
    const { data: cost } = await admin().from("inventory_transaction_costs").select("unit_cost,provisional").eq("transaction_id", txn!.id).single();
    expect(num(cost!)).toEqual({ unit_cost: 0, provisional: 0 });
    expect(await pool(c, c.L)).toBe(0);
    const { data: audit } = await admin().from("cost_adjustments").select("old_cost,new_cost,reason,user_id").like("reference", `%txn:${txn!.id}`).single();
    expect(audit).toMatchObject({ reason: "damaged customer return carried at zero (cost of goods not reversed)", user_id: c.O.owner.id });
    expect([Number(audit!.old_cost), Number(audit!.new_cost)]).toEqual([40, 0]);
  });

  it("the refund is computed from the sale line as before, independent of the cost treatment", async () => {
    const { data: r } = await admin().from("sales_returns").select("refund_total").eq("id", dmgReturnId).single();
    expect(Number(r!.refund_total)).toBe(100);
    const { data: pay } = await admin().from("sale_payments").select("kind,amount").eq("return_id", dmgReturnId).single();
    expect(num(pay!)).toMatchObject({ amount: 100 });
    const cash = num(await rpc<Record<string, unknown>>(c.O.owner.client, "report_cash_flow", { p_shop: c.O.shopId, p_from: D2, p_to: D2 }));
    expect(cash.refundsPaid).toBe(100);
  });

  it("profit: the cost stays in the cost of goods and is shown separately; the sale's day is unchanged", async () => {
    expect(await profit(c, D1)).toEqual(d1Before);
    expect(await profit(c, D2)).toMatchObject({ revenue: -100, cogs: 0, grossProfit: -100, damagedReturns: 40, writeOffs: 0 });
  });

  it("stock value: the damaged unit is worth nothing; sellable stock is unchanged", async () => {
    expect(await valuation(c)).toEqual({ damaged: { qty: 1, value: 0, hasCost: true }, sellable: { qty: 6, value: 240, hasCost: true } });
  });

  it("a duplicate submission is applied once (same operation resent; same return under a new operation)", async () => {
    expect((await send(c.O, dmgEnv)).status).toBe("duplicate");
    expect((await op(c.O, "sale.return", dmgEnv.payload as Record<string, unknown>, { occurredAt: at(D2) })).status).toBe("conflict");
    expect(await balance(c.O, c.v, c.L, "damaged")).toBe(1);
    expect((await profit(c, D2)).damagedReturns).toBe(40);
  });

  it("a sellable return keeps the existing behaviour: back to sellable stock, cost of goods reversed", async () => {
    const p = returnPayload(c, "sellable");
    expect((await op(c.O, "sale.return", p, { occurredAt: at(D2) })).status).toBe("applied");
    const { data: ri } = await admin().from("sales_return_items").select("cost_reversed").eq("return_id", p.returnId).single();
    expect(ri!.cost_reversed).toBe(true);
    expect(await balance(c.O, c.v, c.L, "sellable")).toBe(7);
    expect(await pool(c, c.L, "sellable")).toBeNull();
    expect(await profit(c, D2)).toMatchObject({ revenue: -200, cogs: -40, grossProfit: -160, damagedReturns: 40 });
    expect((await valuation(c)).sellable).toEqual({ qty: 7, value: 280, hasCost: true });
  });

  it("a return not restocked keeps its cost of goods as before and touches no stock", async () => {
    const p = returnPayload(c, "none", null);
    expect((await op(c.O, "sale.return", p, { occurredAt: at(D2) })).status).toBe("applied");
    const { data: ri } = await admin().from("sales_return_items").select("cost_reversed").eq("return_id", p.returnId).single();
    expect(ri!.cost_reversed).toBe(false);
    expect(await profit(c, D2)).toMatchObject({ revenue: -300, cogs: -40, damagedReturns: 40 });
    expect([await balance(c.O, c.v, c.L, "damaged"), await balance(c.O, c.v, c.L, "sellable")]).toEqual([1, 7]);
  });

  it("mixed with shop-damaged stock: pool average; writing everything off counts each loss once", async () => {
    expect((await condition(c, "sellable", "damaged", "1", D3)).status).toBe("applied");   // shop-damaged, at 40
    expect(await pool(c, c.L)).toBe(20);                                                   // (0 + 40) / 2
    expect((await valuation(c)).damaged).toEqual({ qty: 2, value: 40, hasCost: true });
    expect((await writeOff(c, "1", D3)).status).toBe("applied");
    expect(await pool(c, c.L)).toBe(20);
    expect((await writeOff(c, "1", D3)).status).toBe("applied");
    expect(await pool(c, c.L)).toBeNull();                                                 // empty: back to the shop average
    // 40 of losses written off on D3: only the shop-damaged unit. The returned unit's 40 stays in D2's cost of goods.
    expect(await profit(c, D3)).toMatchObject({ writeOffs: 40, damagedReturns: 0 });
    const all = await profit(c, D1, D3);
    expect(all).toMatchObject({ revenue: 300, cogs: 200, grossProfit: 100, damagedReturns: 40, writeOffs: 40 });
    expect(all.estimatedNetProfit).toBe(60);                                               // 2 units lost × 40, once each
    const { data: wo } = await admin().from("inventory_transactions").select("id,inventory_transaction_costs(unit_cost)").eq("variant_id", c.v).eq("txn_type", "write_off");
    expect(wo!.map((t) => Number((t.inventory_transaction_costs as unknown as { unit_cost: number }).unit_cost))).toEqual([20, 20]);
  });

  it("repaired: a damaged return made sellable again comes back at zero cost (sellable stock value unchanged)", async () => {
    // sellable: 7 - 1 (damaged on D3) = 6, worth 240
    expect((await valuation(c)).sellable).toEqual({ qty: 6, value: 240, hasCost: true });
    const p = returnPayload(c, "damaged");
    expect((await op(c.O, "sale.return", p, { occurredAt: at(D3) })).status).toBe("applied");
    expect(await pool(c, c.L)).toBe(0);
    expect((await condition(c, "damaged", "sellable", "1", D3)).status).toBe("applied");
    expect(await pool(c, c.L)).toBeNull();
    expect(await avgCost(c)).toBeCloseTo(240 / 7, 4);
    expect((await valuation(c)).sellable).toEqual({ qty: 7, value: 240, hasCost: true });
    const { data: audit } = await admin().from("cost_adjustments").select("reason").eq("variant_id", c.v).eq("reason", "repaired stock made sellable at its carrying cost");
    expect(audit).toHaveLength(1);
  });

  it("ledger = balances; reconciliation finds nothing", async () => {
    const run = await rpc<{ findings: number }>(c.O.owner.client, "run_reconciliation", { p_shop: c.O.shopId });
    expect(run.findings).toBe(0);
  });

  it("pool costs are restricted to people who can see costs", async () => {
    const p = returnPayload(c, "damaged");
    expect((await op(c.O, "sale.return", p, { occurredAt: at(D3) })).status).toBe("applied");
    const { data: own } = await c.O.owner.client.from("stock_pool_costs").select("unit_cost").eq("variant_id", c.v);
    expect(own).toHaveLength(1);
    const seller = await addStaff(c.O, "sales", "dmgsales");
    const { data: theirs, error } = await seller.client.from("stock_pool_costs").select("unit_cost").eq("variant_id", c.v);
    expect(error).toBeNull();
    expect(theirs).toEqual([]);
  });
});

describe("pooled cost moves with the stock (D49)", () => {
  let c: Ctx; let M: string;

  beforeAll(async () => {
    c = await setup("dmgmove", "10", "2");      // sellable 8 left
    M = await location(c.O, "R2");
    expect((await op(c.O, "sale.return", returnPayload(c, "damaged"), { occurredAt: at(D2) })).status).toBe("applied");
  });

  it("a transfer takes the pool cost to the new location; the old pool goes back to the shop average", async () => {
    const r = await op(c.O, "stock.transfer", { documentId: id(), lines: [{ variantId: c.v, fromLocationId: c.L, toLocationId: M, condition: "damaged", qty: "1" }] });
    expect(r.status).toBe("applied");
    expect([await pool(c, c.L), await pool(c, M)]).toEqual([null, 0]);
    expect((await valuation(c)).damaged).toEqual({ qty: 1, value: 0, hasCost: true });
  });

  it("receipt costing averages only stock carried at the shop average", async () => {
    const doc = id();
    expect((await op(c.O, "stock.in", { documentId: doc, lines: [{ variantId: c.v, locationId: c.L, qty: "8" }] })).status).toBe("applied");
    expect((await op(c.O, "cost.assign", { documentId: doc, lines: [{ variantId: c.v, unitCost: "60.00" }] }, { client: c.O.owner.client })).status).toBe("applied");
    expect(await avgCost(c)).toBe(50);                       // (8 × 40 + 8 × 60) / 16; the zero-value damaged unit is not averaged in
    expect(await valuation(c)).toEqual({ damaged: { qty: 1, value: 0, hasCost: true }, sellable: { qty: 16, value: 800, hasCost: true } });
    const run = await rpc<{ findings: number }>(c.O.owner.client, "run_reconciliation", { p_shop: c.O.shopId });
    expect(run.findings).toBe(0);
  });
});

describe("returns recorded before D49 keep their treatment (history is not rewritten)", () => {
  it("a legacy damaged return line (no cost treatment recorded) still reverses its cost of goods", async () => {
    const c = await setup("dmglegacy", "5", "2");
    const p = returnPayload(c, "damaged");
    expect((await op(c.O, "sale.return", p, { occurredAt: at(D2) })).status).toBe("applied");
    // simulate a line written before migration 16 added the column
    expect((await admin().from("sales_return_items").update({ cost_reversed: null }).eq("return_id", p.returnId)).error).toBeNull();
    expect(await profit(c, D2)).toMatchObject({ revenue: -100, cogs: -40, damagedReturns: 0 });
  });
});
