import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, envelope, id, ledgerSum, location, op, product, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { STOCK_CONDITIONS } from "@/lib/conditions";

/** D47: dedicated write-off of damaged or expired stock (stock.write_off). */
const DAY = "2026-11-12";
const AT = `${DAY}T05:00:00Z`;                     // 10:30 in India; synced later
let O: Org; let shelf: string; let v: string;

const writeOff = (lines: { condition: string; qty: string; locationId?: string; variantId?: string }[], extra: Record<string, unknown> = {}) =>
  ({ documentId: id(), reasonCode: "damaged", note: "Water leak", ...extra,
     lines: lines.map((l) => ({ variantId: l.variantId ?? v, locationId: l.locationId ?? shelf, batchId: null, ...l })) });

beforeAll(async () => {
  O = await setupOrg("wo");
  shelf = await location(O, "W1");
  v = (await product(O, "Glass jar", "120.00")).variantId;
  await stockIn(O, v, shelf, "20");
  expect((await op(O, "cost.set_average", { variantId: v, avgCost: "30.00", reason: "Opening cost" }, { client: O.owner.client })).status).toBe("applied");
  // 6 damaged, 4 expired, 10 sellable
  for (const [to, qty] of [["damaged", "6"], ["expired", "4"]]) {
    const r = await op(O, "stock.condition", { documentId: id(), reason: "Sorted", lines: [{ variantId: v, locationId: shelf,
      fromCondition: "sellable", toCondition: to, qty }] });
    expect(r.status).toBe("applied");
  }
});

describe("write-off of damaged and expired stock", () => {
  it("damaged: removes damaged stock only, records who, when (business time), why and the note; ledger = balances", async () => {
    const p = writeOff([{ condition: "damaged", qty: "2" }]);
    const r = await op(O, "stock.write_off", p, { occurredAt: AT });
    expect(r.status).toBe("applied");
    expect([await balance(O, v, shelf, "damaged"), await balance(O, v, shelf, "sellable"), await balance(O, v, shelf, "expired")]).toEqual([4, 10, 4]);
    expect(await ledgerSum(v, shelf, "damaged")).toBe(4);
    const { data: doc } = await admin().from("stock_documents").select("type,reason_code,reason,created_by,occurred_at,device_id,op_id").eq("id", p.documentId).single();
    expect(doc).toMatchObject({ type: "write_off", reason_code: "damaged", reason: "Water leak", created_by: O.owner.id, device_id: O.device.id });
    expect(new Date(doc!.occurred_at).toISOString()).toBe(new Date(AT).toISOString());
    const { data: t } = await admin().from("inventory_transactions").select("txn_type,qty,from_condition,to_location_id,user_id").eq("document_id", p.documentId);
    expect(t).toEqual([{ txn_type: "write_off", qty: 2, from_condition: "damaged", to_location_id: null, user_id: O.owner.id }]);
  });

  it("expired, with no note", async () => {
    const r = await op(O, "stock.write_off", writeOff([{ condition: "expired", qty: "1.5" }], { reasonCode: "expired", note: "" }), { occurredAt: AT });
    expect(r.status).toBe("applied");
    expect(await balance(O, v, shelf, "expired")).toBe(2.5);
  });

  it("refuses more than the damaged or expired quantity, even when sellable stock could cover it; nothing changes", async () => {
    const r = await op(O, "stock.write_off", writeOff([{ condition: "expired", qty: "1" }, { condition: "damaged", qty: "5" }]));
    expect(r.status).toBe("conflict");
    expect(r.reason).toBe("insufficient_stock");
    expect([await balance(O, v, shelf, "damaged"), await balance(O, v, shelf, "expired"), await balance(O, v, shelf, "sellable")]).toEqual([4, 2.5, 10]);
  });

  it("never takes sellable or quarantined stock; needs a reason code", async () => {
    for (const condition of ["sellable", "quarantined", ""]) {
      const r = await op(O, "stock.write_off", writeOff([{ condition, qty: "1" }]));
      expect(r.status, condition).toBe("rejected");
    }
    for (const reasonCode of ["", "lost", null]) {
      const r = await op(O, "stock.write_off", writeOff([{ condition: "damaged", qty: "1" }], { reasonCode }));
      expect(r.status, String(reasonCode)).toBe("rejected");
    }
    expect(await balance(O, v, shelf, "sellable")).toBe(10);
  });

  it("a duplicate submission is applied once: same operation resent, or the same document under a new operation", async () => {
    const env = await envelope(O, "stock.write_off", writeOff([{ condition: "damaged", qty: "1" }]));
    const results = await Promise.all([send(O, env), send(O, env), send(O, env)]);
    expect(results.map((r) => r.status).sort()).toEqual(["applied", "duplicate", "duplicate"]);
    const again = await op(O, "stock.write_off", env.payload as Record<string, unknown>);   // new opId, same documentId
    expect(again.status).toBe("conflict");
    expect(await balance(O, v, shelf, "damaged")).toBe(3);
    const { count } = await admin().from("inventory_transactions").select("id", { count: "exact", head: true }).eq("document_id", (env.payload as { documentId: string }).documentId);
    expect(count).toBe(1);
  });

  it("concurrent write-offs of the same damaged stock: one applies, the other is held; balances never go below zero", async () => {
    const e1 = await envelope(O, "stock.write_off", writeOff([{ condition: "damaged", qty: "2" }]));
    const e2 = await envelope(O, "stock.write_off", writeOff([{ condition: "damaged", qty: "2" }]));
    const [r1, r2] = await Promise.all([send(O, e1), send(O, e2)]);
    expect([r1.status, r2.status].sort()).toEqual(["applied", "conflict"]);
    expect(await balance(O, v, shelf, "damaged")).toBe(1);
    expect(await ledgerSum(v, shelf, "damaged")).toBe(1);
  });

  it("needs a manager: inventory staff are held for approval unless a manager approves", async () => {
    const inv = await addStaff(O, "inventory", "woinv");
    const held = await op(O, "stock.write_off", writeOff([{ condition: "damaged", qty: "1" }]), { actor: inv.id });
    expect(held.status).toBe("conflict");
    expect(held.reason).toBe("approval_required");
    expect(await balance(O, v, shelf, "damaged")).toBe(1);
    const p = writeOff([{ condition: "damaged", qty: "1" }]);
    const ok = await op(O, "stock.write_off", p, { actor: inv.id, approver: O.owner.id });
    expect(ok.status).toBe("applied");
    const { data } = await admin().from("stock_documents").select("approved_by,created_by").eq("id", p.documentId).single();
    expect(data).toEqual({ approved_by: O.owner.id, created_by: inv.id });
    expect(await balance(O, v, shelf, "damaged")).toBe(0);
  });

  it("valuation, profit and reconciliation account for every write-off", async () => {
    // written off: damaged 2 + 1 + 2 + 1 = 6, expired 1.5; at 30 each. Two were dated DAY (2 damaged, 1.5 expired)
    const val = await rpc<{ variant_id: string; condition: string; qty: number; value: number }[]>(O.owner.client, "report_stock_valuation", { p_shop: O.shopId });
    expect(val.map((r) => [r.condition, Number(r.qty), Number(r.value)]).sort()).toEqual([["expired", 2.5, 75], ["sellable", 10, 300]]);
    const day = await rpc<Record<string, number>>(O.owner.client, "report_profit", { p_shop: O.shopId, p_from: DAY, p_to: DAY });
    expect(Number(day.writeOffs)).toBe(105);                       // (2 + 1.5) × 30, on the day they happened
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const now = await rpc<Record<string, number>>(O.owner.client, "report_profit", { p_shop: O.shopId, p_from: today, p_to: today });
    expect(Number(now.writeOffs)).toBe(120);                       // the other four, 4 × 30
    const run = await rpc<{ findings: number }>(O.owner.client, "run_reconciliation", { p_shop: O.shopId });
    expect(run.findings).toBe(0);
  });
});

describe("stock conditions on the device match the server", () => {
  it("every condition the screens offer is accepted by the server (regression: 'quarantine' was offered)", async () => {
    const s = await location(O, "Q1");
    await stockIn(O, v, s, "5");
    for (const c of STOCK_CONDITIONS.filter((x) => x !== "sellable")) {
      const r = await op(O, "stock.condition", { documentId: id(), reason: "Check", lines: [{ variantId: v, locationId: s, fromCondition: "sellable", toCondition: c, qty: "1" }] });
      expect(r.status, c).toBe("applied");
    }
    expect(await balance(O, v, s, "quarantined")).toBe(1);
  });
});
