import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, envelope, id, location, op, product, registerDevice, rpc, send, setupOrg, type Device, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * D60: item history in business-event order (occurred_at, then server application order, then ledger row id),
 * with before/after quantities replayed from the ledger in that order. Read-only: ledger and balances unchanged.
 *
 * Scenario (one day, India time = UTC + 5:30). Device A is the shop's primary device. Device B, a second laptop, sells
 * offline at 10:00; when it syncs, the server holds the sale (only the primary device changes stock) and the Owner
 * approves it in Admin → Review after the 11:00 and 12:00 entries were applied: the usual way a stock entry arrives late.
 *   09:00 A  stock in 20 → R1                     total  0 → 20   R1 sellable  0 → 20
 *   10:00 B  sale 3 from R1   (applied after 12:00) total 20 → 17 R1 sellable 20 → 17
 *   11:00 A  move 5 R1 → R2                       total 17 → 17   R1 sellable 17 → 12, R2 sellable 0 → 5
 *   12:00 A  adjust −1 at R1 by the manager       total 17 → 16   R1 sellable 12 → 11      ┐ same time: the server's
 *   12:00 A  R2 sellable → damaged 1 (Owner)      total 16 → 16   R2 sellable 5 → 4,       ┘ application order decides
 *                                                                 R2 damaged 0 → 1
 *   13:00 A  customer return 1, damaged, to R1    total 16 → 17   R1 damaged 0 → 1
 *   14:00 A  write-off 1 damaged at R2            total 17 → 16   R2 damaged 1 → 0
 *   15:00 A  stock in, two lines: 2 → R1, 3 → R2  total 16 → 21 (two ledger rows, one operation: row id decides)
 * Final balances: R1 sellable 11 + 2 = 13, R1 damaged 1, R2 sellable 4 + 3 = 7, R2 damaged 0; total 21.
 */
const DAY = "2026-11-20";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
type Row = Record<string, unknown> & { entry_no: number; txn_type: string; occurred_at: string; server_seq: number; id?: string };
const n = (x: unknown) => (x === null || x === undefined ? null : Number(x));

function saleLine(variantId: string, locationId: string, qty: string) {
  const t = cartTotals([{ qty, unitPrice: "50.00", discount: "0.00", taxRate: "0" }], "inclusive");
  return { t, line: { id: id(), variantId, locationId, name: "Brass lamp", qty, unitPrice: "50.00", discount: "0.00", taxRate: "0",
    taxableValue: t.amounts[0].taxable, taxAmount: t.amounts[0].tax, lineTotal: t.amounts[0].total } };
}

describe("item history: business-event order and before/after quantities (D60)", () => {
  let O: Org; let B: Device; let v: string; let R1: string; let R2: string;
  let mgr: Awaited<ReturnType<typeof addStaff>>;
  let hist: Row[];
  let saleEnv: Awaited<ReturnType<typeof envelope>>;
  let ledgerBefore: unknown; let balancesBefore: unknown;

  const history = async (limit = 1000, client = O.owner.client) =>
    rpc<Row[]>(client, "report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: limit });
  const snapshot = async () => ({
    ledger: (await admin().from("inventory_transactions").select("*").eq("variant_id", v).order("id")).data,
    balances: (await admin().from("inventory_balances").select("location_id,condition,batch_id,qty,change_seq").eq("variant_id", v).order("id")).data,
    docs: (await admin().from("stock_documents").select("*").eq("shop_id", O.shopId).order("id")).data,
  });

  beforeAll(async () => {
    O = await setupOrg("hist");
    B = await registerDevice(O.owner.client, O.shopId, "Counter laptop");
    mgr = await addStaff(O, "manager", "histmgr");
    R1 = await location(O, "R1");
    R2 = await location(O, "R2");
    v = (await product(O, "Brass lamp", "50.00")).variantId;

    // device B records the 10:00 sale while offline: the envelope is made now and sent much later
    const s = saleLine(v, R1, "3");
    const saleId = id();
    saleEnv = await envelope(O, "sale.complete", { saleId, documentNo: `${B.series}/26-27/S00001`, priceMode: "inclusive",
      lines: [s.line], payments: [{ method: "cash", amount: s.t.grandTotal }], totals: { grandTotal: s.t.grandTotal } },
      { device: B, occurredAt: at("10:00") });

    const ok = async (p: Promise<{ status: string }>) => expect(await p).toMatchObject({ status: "applied" });
    await ok(op(O, "stock.in", { documentId: id(), lines: [{ variantId: v, locationId: R1, qty: "20" }] }, { occurredAt: at("09:00") }));
    await ok(op(O, "stock.transfer", { documentId: id(), lines: [{ variantId: v, fromLocationId: R1, toLocationId: R2, qty: "5" }] },
      { occurredAt: at("11:00") }));
    await ok(op(O, "stock.adjust", { documentId: id(), reason: "Found broken", lines: [{ variantId: v, locationId: R1, delta: "-1" }] },
      { occurredAt: at("12:00"), actor: mgr.id }));
    await ok(op(O, "stock.condition", { documentId: id(), reason: "Dented", lines: [{ variantId: v, locationId: R2,
      fromCondition: "sellable", toCondition: "damaged", qty: "1" }] }, { occurredAt: at("12:00") }));
    // device B syncs its 10:00 sale now: held, then approved in Review, after everything above
    expect(await send(O, saleEnv, { device: B })).toMatchObject({ status: "conflict", reason: "not_primary_device" });
    expect(await rpc(O.owner.client, "review_operation", { p_op: saleEnv.opId, p_decision: "approve", p_note: "Sold offline on the counter laptop" }))
      .toMatchObject({ status: "approved" });
    await ok(op(O, "sale.return", { saleId, returnId: id(), documentId: id(), documentNo: `${O.device.series}R/26-27/S00001`,
      reason: "Cracked", refundMethod: "cash", refundTotal: "50.00", lines: [{ saleItemId: s.line.id, qty: "1", restock: "damaged", locationId: R1 }] },
      { occurredAt: at("13:00") }));
    await ok(op(O, "stock.write_off", { documentId: id(), reasonCode: "damaged", note: null,
      lines: [{ variantId: v, locationId: R2, condition: "damaged", qty: "1" }] }, { occurredAt: at("14:00") }));
    await ok(op(O, "stock.in", { documentId: id(), lines: [{ variantId: v, locationId: R1, qty: "2" }, { variantId: v, locationId: R2, qty: "3" }] },
      { occurredAt: at("15:00") }));

    const snap = await snapshot();
    ledgerBefore = snap.ledger; balancesBefore = snap.balances;
    hist = await history();
  });

  it("lists every ledger row once, newest business event first, not in sync order", async () => {
    const { data: ledger } = await admin().from("inventory_transactions").select("id").eq("variant_id", v);
    expect(hist.length).toBe(ledger!.length);
    expect(hist.length).toBe(9);
    const oldestFirst = [...hist].reverse();
    expect(oldestFirst.map((r) => [r.txn_type, n(r.qty)])).toEqual([
      ["stock_in", 20], ["sale", 3], ["transfer", 5], ["adjust_out", 1], ["condition", 1], ["sale_return", 1], ["write_off", 1],
      expect.anything(), expect.anything()]);
    expect(oldestFirst.map((r) => r.entry_no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // the offline sale was applied after the 11:00 and 12:00 operations, yet sits at 10:00
    const sale = hist.find((r) => r.txn_type === "sale")!;
    const move = hist.find((r) => r.txn_type === "transfer")!;
    expect(Number(sale.server_seq)).toBeGreaterThan(Number(move.server_seq));
    expect(Date.parse(sale.occurred_at)).toBe(Date.parse(at("10:00")));
    expect(Date.parse(String(sale.created_at))).toBeGreaterThan(Date.parse(String(move.created_at)));
    expect(sale.entry_no).toBeLessThan(move.entry_no);
  });

  it("equal times are ordered by the server's application order, then by ledger row id, the same on every call", async () => {
    const twelve = [...hist].reverse().filter((r) => Date.parse(r.occurred_at) === Date.parse(at("12:00")));
    expect(twelve.map((r) => r.txn_type)).toEqual(["adjust_out", "condition"]);
    expect(Number(twelve[0].server_seq)).toBeLessThan(Number(twelve[1].server_seq));
    // one operation, two rows: same time and same server_seq; order follows the ledger row id
    const { data: rows } = await admin().from("inventory_transactions").select("id,to_location_id,qty").eq("variant_id", v)
      .eq("txn_type", "stock_in").neq("qty", 20).order("id");
    const fifteen = [...hist].reverse().filter((r) => Date.parse(r.occurred_at) === Date.parse(at("15:00")));
    expect(fifteen.map((r) => r.to_location_id)).toEqual(rows!.map((r) => r.to_location_id));
    expect(new Set(fifteen.map((r) => r.server_seq)).size).toBe(1);
    // the whole list is sorted by (occurred_at, server_seq) and stable across calls
    const keys = [...hist].reverse().map((r) => [Date.parse(r.occurred_at), Number(r.server_seq)]);
    const sorted = [...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(keys).toEqual(sorted);
    for (let i = 0; i < 3; i++) expect(await history()).toEqual(hist);
  });

  it("before/after quantities follow the hand-worked figures", async () => {
    const f = [...hist].reverse().map((r) => ({ t: r.txn_type, total: [n(r.total_before), n(r.total_after)],
      from: [n(r.from_before), n(r.from_after)], to: [n(r.to_before), n(r.to_after)] }));
    expect(f.slice(0, 7)).toEqual([
      { t: "stock_in",    total: [0, 20],  from: [null, null], to: [0, 20] },
      { t: "sale",        total: [20, 17], from: [20, 17],     to: [null, null] },
      { t: "transfer",    total: [17, 17], from: [17, 12],     to: [0, 5] },
      { t: "adjust_out",  total: [17, 16], from: [12, 11],     to: [null, null] },
      { t: "condition",   total: [16, 16], from: [5, 4],       to: [0, 1] },
      { t: "sale_return", total: [16, 17], from: [null, null], to: [0, 1] },
      { t: "write_off",   total: [17, 16], from: [1, 0],       to: [null, null] },
    ]);
    const last = f.slice(7);
    expect(last.map((r) => r.total)).toEqual([[16, Number(last[0].total[1])], [Number(last[0].total[1]), 21]]);
    const r1 = [...hist].find((r) => r.entry_no >= 8 && r.to_location_id === R1)!;
    const r2 = [...hist].find((r) => r.entry_no >= 8 && r.to_location_id === R2)!;
    expect([n(r1.to_before), n(r1.to_after)]).toEqual([11, 13]);
    expect([n(r2.to_before), n(r2.to_after)]).toEqual([4, 7]);
  });

  it("reconciles to the ledger and today's balances: each row is before + movement = after, and the last after is the balance", async () => {
    const asc = [...hist].reverse();
    for (let i = 0; i < asc.length; i++) {
      const r = asc[i]; const q = Number(r.qty);
      const delta = (r.to_location_id ? q : 0) - (r.from_location_id ? q : 0);
      expect(n(r.total_after)! - n(r.total_before)!).toBe(delta);
      if (i > 0) expect(n(r.total_before)).toBe(n(asc[i - 1].total_after));
      if (r.from_location_id) expect(n(r.from_before)! - n(r.from_after)!).toBe(q);
      if (r.to_location_id) expect(n(r.to_after)! - n(r.to_before)!).toBe(q);
    }
    const lastAfter = new Map<string, number>();
    for (const r of asc) {
      if (r.from_location_id) lastAfter.set(`${r.from_location_id}|${r.from_condition}`, n(r.from_after)!);
      if (r.to_location_id) lastAfter.set(`${r.to_location_id}|${r.to_condition}`, n(r.to_after)!);
    }
    const { data: bal } = await admin().from("inventory_balances").select("location_id,condition,qty").eq("variant_id", v);
    const balances = new Map<string, number>();
    for (const b of bal!) balances.set(`${b.location_id}|${b.condition}`, (balances.get(`${b.location_id}|${b.condition}`) ?? 0) + Number(b.qty));
    expect(lastAfter).toEqual(balances);
    expect(Object.fromEntries(balances)).toEqual({ [`${R1}|sellable`]: 13, [`${R1}|damaged`]: 1, [`${R2}|sellable`]: 7, [`${R2}|damaged`]: 0 });
    expect(n(asc.at(-1)!.total_after)).toBe(21);
    const { data: onHand } = await admin().from("shop_variant_stock").select("on_hand").eq("shop_id", O.shopId).eq("variant_id", v).single();
    expect(Number(onHand!.on_hand)).toBe(21);
  });

  it("attributes each row to the person who did it, with the document's reason", async () => {
    const adj = hist.find((r) => r.txn_type === "adjust_out")!;
    expect(adj).toMatchObject({ user_id: mgr.id, reason: "Found broken" });
    expect(typeof adj.user_name === "string" || adj.user_name === null).toBe(true);
    expect(hist.filter((r) => r.txn_type !== "adjust_out").every((r) => r.user_id === O.owner.id)).toBe(true);
    expect(hist.find((r) => r.txn_type === "condition")!.reason).toBe("Dented");
    expect(hist.find((r) => r.txn_type === "sale_return")).toMatchObject({ to_condition: "damaged", to_location_id: R1 });
    expect(hist.find((r) => r.txn_type === "write_off")).toMatchObject({ from_condition: "damaged", from_location_id: R2, to_location_id: null });
  });

  it("a resent offline operation adds nothing; the limit keeps the newest entries with the same figures", async () => {
    expect(await send(O, saleEnv, { device: B })).toMatchObject({ status: "duplicate", originalStatus: "approved" });
    const again = await history();
    expect(again).toEqual(hist);
    const top3 = await history(3);
    expect(top3).toEqual(hist.slice(0, 3));
    expect(await history(0)).toEqual([]);
  });

  it("is read-only: ledger, documents and balances are unchanged by the report", async () => {
    for (let i = 0; i < 3; i++) await history();
    const snap = await snapshot();
    expect(snap.ledger).toEqual(ledgerBefore);
    expect(snap.balances).toEqual(balancesBefore);
  });

  it("respects permissions: the manager sees it; sales staff, a disabled manager and another organization do not", async () => {
    expect((await history(1000, mgr.client)).length).toBe(hist.length);
    const seller = await addStaff(O, "sales", "histsales");
    expect((await seller.client.rpc("report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 10 })).error).not.toBeNull();
    await rpc(O.owner.client, "set_member_status", { p_org: O.orgId, p_user: mgr.id, p_status: "disabled" });
    try {
      expect((await mgr.client.rpc("report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 10 })).error).not.toBeNull();
    } finally {
      await rpc(O.owner.client, "set_member_status", { p_org: O.orgId, p_user: mgr.id, p_status: "active" });
    }
    const other = await setupOrg("histB");
    const otherV = (await product(other, "Other lamp", "10.00")).variantId;
    expect((await other.owner.client.rpc("report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 10 })).error).not.toBeNull();
    // another organization's product asked for in this shop: nothing
    expect(await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: otherV, p_limit: 10 })).toEqual([]);
  });
});

describe("item history: a movement recorded late shows what the records said at that time (D60)", () => {
  it("an offline sale made before a delivery that was entered first gives a negative 'before' there, and the right final balance", async () => {
    const O = await setupOrg("histlate");
    const B = await registerDevice(O.owner.client, O.shopId, "Counter laptop");
    const R = await location(O, "R1");
    const v = (await product(O, "Clay pot", "50.00")).variantId;
    const s = saleLine(v, R, "2");
    const late = await envelope(O, "sale.complete", { saleId: id(), documentNo: `${B.series}/26-27/S00001`, priceMode: "inclusive",
      lines: [{ ...s.line, name: "Clay pot" }], payments: [{ method: "cash", amount: s.t.grandTotal }], totals: { grandTotal: s.t.grandTotal } },
      { device: B, occurredAt: at("10:00") });
    expect((await op(O, "stock.in", { documentId: id(), lines: [{ variantId: v, locationId: R, qty: "5" }] }, { occurredAt: at("11:00") })).status).toBe("applied");
    expect(await send(O, late, { device: B })).toMatchObject({ status: "conflict", reason: "not_primary_device" });
    expect(await rpc(O.owner.client, "review_operation", { p_op: late.opId, p_decision: "approve", p_note: "Counter laptop sale" }))
      .toMatchObject({ status: "approved" });                                  // the server had 5 when it applied the sale
    const h = (await rpc<Row[]>(O.owner.client, "report_item_history", { p_shop: O.shopId, p_variant: v, p_limit: 10 })).reverse();
    expect(h.map((r) => [r.txn_type, n(r.total_before), n(r.total_after), n(r.from_before), n(r.from_after), n(r.to_before), n(r.to_after)])).toEqual([
      ["sale", 0, -2, 0, -2, null, null],
      ["stock_in", -2, 3, null, null, -2, 3],
    ]);
    const { data: bal } = await admin().from("inventory_balances").select("qty").eq("variant_id", v).eq("location_id", R).single();
    expect(Number(bal!.qty)).toBe(3);
  });
});
