import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, id, location, op, product, rpc, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * Phase 6 exit test "reports reconcile to ledger": the two reports not covered by reconciliation.test.ts.
 * Item history must list exactly the ledger rows of the item, and replaying them must give today's balances.
 * Staff activity must count exactly the operations recorded per person, type and outcome, by business date in India.
 */
const D1 = "2026-11-20", D2 = "2026-11-21";
type Row = Record<string, unknown>;

describe("item history reconciles to the stock ledger and balances", () => {
  let O: Org; let v: string; let L1: string; let L2: string;
  let other: Org; let otherVariant: string;

  beforeAll(async () => {
    O = await setupOrg("ledger");
    L1 = await location(O, "R1");
    L2 = await location(O, "R2");
    v = (await product(O, "Brass bell", "50.00")).variantId;
    await stockIn(O, v, L1, "10");                                                            // L1 sellable 10
    expect((await op(O, "stock.transfer", { documentId: id(), lines: [{ variantId: v, fromLocationId: L1, toLocationId: L2, qty: "3" }] })).status).toBe("applied");
    expect((await op(O, "stock.condition", { documentId: id(), reason: "Dented", lines: [{ variantId: v, locationId: L1,
      fromCondition: "sellable", toCondition: "damaged", qty: "1" }] })).status).toBe("applied");
    const t = cartTotals([{ qty: "2", unitPrice: "50.00", discount: "0.00", taxRate: "0" }], "inclusive");
    expect((await op(O, "sale.complete", { saleId: id(), documentNo: `${O.device.series}/26-27/S00001`, priceMode: "inclusive",
      lines: [{ id: id(), variantId: v, locationId: L1, name: "Brass bell", qty: "2", unitPrice: "50.00", discount: "0.00", taxRate: "0",
        taxableValue: t.amounts[0].taxable, taxAmount: t.amounts[0].tax, lineTotal: t.amounts[0].total }],
      payments: [{ method: "cash", amount: t.grandTotal }], totals: { grandTotal: t.grandTotal } })).status).toBe("applied");
    expect((await op(O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null,
      lines: [{ variantId: v, locationId: L1, condition: "damaged", qty: "1" }] })).status).toBe("applied");
    other = await setupOrg("ledgerB");
    otherVariant = (await product(other, "Other bell", "50.00")).variantId;
  });

  it("lists every ledger row of the item once, newest first, with document reason and user", async () => {
    const hist = await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 200 });
    const { data: ledger } = await admin().from("inventory_transactions").select("id,txn_type,qty,created_at,user_id")
      .eq("variant_id", v).order("created_at", { ascending: false });
    expect(hist.length).toBe(ledger!.length);
    expect(hist.map((r) => [r.txn_type, Number(r.qty)])).toEqual(ledger!.map((r) => [r.txn_type, Number(r.qty)]));
    // D60: newest business event first (occurred_at, then the server's application order)
    const keys = hist.map((r) => [Date.parse(String(r.occurred_at)), Number(r.server_seq)]);
    expect([...keys].sort((a, b) => b[0] - a[0] || b[1] - a[1])).toEqual(keys);
    expect(hist.find((r) => r.to_condition === "damaged" && r.from_condition === "sellable")?.reason).toBe("Dented");
    expect(hist.every((r) => typeof r.user_name === "string" || r.user_name === null)).toBe(true);
    // the limit is respected
    expect((await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 2 })).length).toBe(2);
  });

  it("replaying the history gives today's balance in every location and condition", async () => {
    const hist = await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 1000 });
    const replay = new Map<string, number>();
    const add = (loc: unknown, cond: unknown, q: number) => {
      if (!loc) return;
      const k = `${loc}|${cond}`;
      replay.set(k, (replay.get(k) ?? 0) + q);
    };
    for (const r of hist) {
      add(r.from_location_id, r.from_condition, -Number(r.qty));
      add(r.to_location_id, r.to_condition, Number(r.qty));
    }
    const { data: bal } = await admin().from("inventory_balances").select("location_id,condition,qty").eq("variant_id", v);
    const balances = new Map(bal!.map((b) => [`${b.location_id}|${b.condition}`, Number(b.qty)]));
    const nonZero = (m: Map<string, number>) => new Map([...m].filter(([, q]) => q !== 0));
    expect(nonZero(replay)).toEqual(nonZero(balances));
    // the hand-worked figures: L1 sellable 10 − 3 − 1 − 2 = 4, L1 damaged 1 − 1 = 0, L2 sellable 3
    expect(nonZero(balances)).toEqual(new Map([[`${L1}|sellable`, 4], [`${L2}|sellable`, 3]]));
  });

  it("is refused without report access and shows nothing of another organization's item", async () => {
    const seller = await addStaff(O, "sales", "ledsales");
    const { error } = await seller.client.rpc("report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 10 });
    expect(error).not.toBeNull();
    expect(await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: otherVariant, p_limit: 10 })).toEqual([]);
    const { error: cross } = await O.owner.client.rpc("report_item_history", { p_shop: other.shopId, p_variant: otherVariant, p_limit: 10 });
    expect(cross).not.toBeNull();
  });
});

describe("staff activity reconciles to the recorded operations", () => {
  it("counts per person, operation type and outcome equal the operation log, by business date in India", async () => {
    const O = await setupOrg("staffact");
    const seller = await addStaff(O, "sales", "actsales");
    const at = (d: string, hhmm = "06:00") => `${d}T${hhmm}:00Z`;
    // owner: two supplier edits on D1; seller: one customer edit on D1, one refused supplier edit (no permission)
    for (let i = 0; i < 2; i++) {
      expect((await op(O, "supplier.upsert", { id: id(), fields: { name: "Sup " + i } }, { occurredAt: at(D1) })).status).toBe("applied");
    }
    expect((await op(O, "customer.upsert", { id: id(), fields: { name: "Asha" } }, { actor: seller.id, occurredAt: at(D1) })).status).toBe("applied");
    expect((await op(O, "supplier.upsert", { id: id(), fields: { name: "Not allowed" } }, { actor: seller.id, occurredAt: at(D1) })).status).not.toBe("applied");
    // 00:30 on D2 in India is 19:00 on D1 in UTC: counts on D2
    expect((await op(O, "supplier.upsert", { id: id(), fields: { name: "Late" } }, { occurredAt: at(D1, "19:00") })).status).toBe("applied");

    const report = async (from: string, to: string) =>
      (await rpc<Row[]>(O.owner.client, "report_staff_activity", { p_shop: O.shopId, p_from: from, p_to: to }))
        .map((r) => `${r.actor_user_id}|${r.type}|${r.status}|${Number(r.n)}`).sort();
    const { data: ops } = await admin().from("sync_operations").select("actor_user_id,type,status,occurred_at").eq("shop_id", O.shopId);
    const indiaDate = (t: string) => new Date(Date.parse(t) + 330 * 60000).toISOString().slice(0, 10);
    const expected = (day: string) => {
      const m = new Map<string, number>();
      for (const o of ops!.filter((o) => indiaDate(String(o.occurred_at)) === day)) {
        const k = `${o.actor_user_id}|${o.type}|${o.status}`;
        m.set(k, (m.get(k) ?? 0) + 1);
      }
      return [...m].map(([k, n]) => `${k}|${n}`).sort();
    };
    expect(await report(D1, D1)).toEqual(expected(D1));
    expect(await report(D2, D2)).toEqual(expected(D2));
    expect(await report(D2, D2)).toEqual([`${O.owner.id}|supplier.upsert|applied|1`]);
    const d1 = await report(D1, D1);
    expect(d1).toContain(`${O.owner.id}|supplier.upsert|applied|2`);
    expect(d1).toContain(`${seller.id}|customer.upsert|applied|1`);
    expect(d1.some((r) => r.startsWith(`${seller.id}|supplier.upsert|`) && !r.includes("|applied|"))).toBe(true);

    // without audit access the report is refused
    const { error } = await seller.client.rpc("report_staff_activity", { p_shop: O.shopId, p_from: D1, p_to: D2 });
    expect(error).not.toBeNull();
  });
});
