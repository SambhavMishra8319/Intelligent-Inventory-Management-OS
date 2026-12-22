import { beforeEach, describe, expect, it } from "vitest";
import { admin, balance, id, ledgerSum, location, op, product, rpc, setupOrg, stockIn, type Org } from "./helpers";

/** D67: an approved correction brings stock to what the movements say now, not to what they said when the check ran. */
let O: Org, L: string, v: string;
beforeEach(async () => {
  O = await setupOrg("recfix"); L = await location(O, "R1"); v = (await product(O, "Tea", "10.00")).variantId;
  await stockIn(O, v, L, "10");
});
const breakBalance = async (qty: number) => { expect((await admin().from("inventory_balances").update({ qty }).eq("location_id", L).eq("variant_id", v)).error).toBeNull(); };
const run = () => rpc<{ findings: number }>(O.owner.client, "run_reconciliation", { p_shop: O.shopId });
const open = async () => (await O.owner.client.from("reconciliation_findings").select("id,kind,expected,actual").eq("organization_id", O.orgId).eq("status", "open").order("kind")).data!;
const fix = (f: string) => O.owner.client.rpc("approve_reconciliation_fix", { p_finding: f, p_note: "checked" });
const onHand = async () => Number((await admin().from("shop_variant_stock").select("on_hand").eq("shop_id", O.shopId).eq("variant_id", v).single()).data!.on_hand);
const takeOut = async (qty: string) => expect((await op(O, "stock.out", { documentId: id(), reason: "Used", lines: [{ variantId: v, locationId: L, qty }] })).status).toBe("applied");

describe("approving a reconciliation finding", () => {
  it("counts movements made after the check", async () => {
    await breakBalance(7); await run();
    const [f] = await open();
    await takeOut("2");                                     // 10 - 2 = 8 really there; the broken balance says 5
    expect((await fix(f.id)).error).toBeNull();
    expect(Number(await balance(O, v, L))).toBe(8);
    expect(Number(await ledgerSum(v, L))).toBe(8);
  });
  it("a wrong balance does not make the correct total look wrong", async () => {
    await breakBalance(7);
    expect((await run()).findings).toBe(1);
    expect((await open()).map((f) => [f.kind, Number(f.expected), Number(f.actual)])).toEqual([["balance_mismatch", 10, 7]]);
    await fix((await open())[0].id);
    expect([Number(await balance(O, v, L)), await onHand(), (await run()).findings]).toEqual([10, 10, 0]);
  });
  it("a wrong total is corrected from the movements, also after new ones", async () => {
    await admin().from("shop_variant_stock").update({ on_hand: 4 }).eq("shop_id", O.shopId).eq("variant_id", v);
    await run();
    const [f] = await open(); expect(f.kind).toBe("on_hand_mismatch");
    await takeOut("1");
    expect((await fix(f.id)).error).toBeNull();
    expect(await onHand()).toBe(9);
  });
  it("running the check again replaces its open findings instead of listing them twice", async () => {
    await breakBalance(7); await run(); await run();
    expect(await open()).toHaveLength(1);
    await fix((await open())[0].id); await run();
    expect(await open()).toHaveLength(0);
  });
});
