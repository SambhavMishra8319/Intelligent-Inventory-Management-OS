import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, balance, id, location, newUser, op, product, registerDevice, rpc, setupOrg, stockIn, type Device, type Org } from "./helpers";

/** D66: more than one shop in a business, editable role permissions, and removing a person from a device. */
interface Page { changes: { e: string; row: Record<string, unknown> | null }[]; nextCursor: number; hasMore: boolean }
const pullAll = async (d: Device) => {
  const out: Page["changes"] = [];
  for (let cursor = 0, more = true; more;) {
    const p = await rpc<Page>(d.client, "sync_pull", { p_device: d.id, p_secret: d.secret, p_cursor: cursor, p_limit: 500, p_meta: {}, p_costs: false });
    out.push(...p.changes); cursor = p.nextCursor; more = p.hasMore;
  }
  return out;
};

describe("a second shop", () => {
  let O: Org, second: Org, rack: string, v: string;
  beforeAll(async () => {
    O = await setupOrg("twoshops");
    rack = await location(O, "R1"); v = (await product(O, "Lamp", "200.00")).variantId;
    await stockIn(O, v, rack, "10");
    const shopId = await rpc<string>(O.owner.client, "create_shop", { p_org: O.orgId, p_code: "s2", p_name: "Branch", p_address: "Station Road" });
    const { data: locs } = await O.owner.client.from("locations").select("id,kind").eq("shop_id", shopId);
    second = { ...O, shopId, device: await registerDevice(O.owner.client, shopId, "Branch laptop"), receivingId: locs!.find((l) => l.kind === "receiving")!.id };
  });

  it("is ready to use: own receiving location, own primary device, own bill series; the code is unique", async () => {
    const { data } = await admin().from("shops").select("code,name,address,primary_device_id").eq("id", second.shopId).single();
    expect(data).toEqual({ code: "S2", name: "Branch", address: "Station Road", primary_device_id: second.device.id });
    expect(second.device.series).not.toBe(O.device.series);
    const { error } = await O.owner.client.rpc("create_shop", { p_org: O.orgId, p_code: "S2", p_name: "Copy", p_address: null });
    expect(error?.message).toContain("shops_organization_id_code_key");
  });
  it("shares products but keeps its stock apart, on the server and on its device", async () => {
    await stockIn(second, v, second.receivingId, "3");
    expect(Number(await balance(O, v, rack))).toBe(10);
    expect(Number(await balance(second, v, second.receivingId))).toBe(3);
    const shopsIn = (cs: Page["changes"], e: string) => [...new Set(cs.filter((c) => c.e === e && c.row).map((c) => c.row!.shop_id))];
    const a = await pullAll(O.device), b = await pullAll(second.device);
    expect(shopsIn(a, "inventory_balances")).toEqual([O.shopId]);
    expect(shopsIn(b, "inventory_balances")).toEqual([second.shopId]);
    expect(shopsIn(b, "locations")).toEqual([second.shopId]);
    expect(b.some((c) => c.e === "product_variants" && c.row?.id === v)).toBe(true);
  });
  it("numbers its bills and returns without repeating the first shop's", async () => {
    for (const [o, loc] of [[O, rack], [second, second.receivingId]] as const) {
      const saleId = id(), lineId = id();
      const sale = await op(o, "sale.complete", { saleId, documentNo: `${o.device.series}/26-27/000001`, priceMode: "inclusive",
        lines: [{ id: lineId, variantId: v, locationId: loc, name: "Lamp", qty: "1", unitPrice: "200.00", discount: "0.00", taxRate: "0", taxableValue: "200.00", taxAmount: "0.00", lineTotal: "200.00" }],
        payments: [{ method: "cash", amount: "200.00" }], totals: { grandTotal: "200.00" } });
      expect(sale.status, JSON.stringify(sale)).toBe("applied");
      const ret = await op(o, "sale.return", { saleId, returnId: id(), documentId: id(), documentNo: `${o.device.series}R/26-27/000001`, reason: "Not needed",
        refundMethod: "cash", refundTotal: "200.00", lines: [{ saleItemId: lineId, qty: "1", restock: "sellable", locationId: loc }] });
      expect(ret.status, JSON.stringify(ret)).toBe("applied");
    }
  });
  it("cannot use the other shop's locations", async () => {
    const r = await op(second, "stock.in", { documentId: id(), lines: [{ variantId: v, locationId: rack, qty: "1" }] });
    expect(["conflict", "rejected"]).toContain(r.status);
    expect(Number(await balance(O, v, rack))).toBe(10);
  });
  it("only the Owner adds or renames shops; the Owner of another business cannot", async () => {
    const mgr = await addStaff(O, "manager"); const stranger = await setupOrg("stranger");
    for (const c of [mgr.client, stranger.owner.client]) {
      expect((await c.rpc("create_shop", { p_org: O.orgId, p_code: "S9", p_name: "No", p_address: null })).error?.message).toContain("permission_denied");
      expect((await c.rpc("update_shop_settings", { p_shop: second.shopId, p_settings: { name: "No" } })).error?.message).toContain("permission_denied");
    }
    await rpc(O.owner.client, "update_shop_settings", { p_shop: second.shopId, p_settings: { name: "Branch two", address: "" } });
    expect((await admin().from("shops").select("name,address").eq("id", second.shopId).single()).data).toEqual({ name: "Branch two", address: "" });
  });
});

describe("role permissions", () => {
  it("changes apply to the next operation and are audited; the Owner role is fixed; managers cannot change them", async () => {
    const O = await setupOrg("roleperm"); const mgr = await addStaff(O, "manager");
    const { data: before } = await admin().from("role_permissions").select("permission_code").eq("role_id", O.roles.manager);
    const codes = before!.map((r) => r.permission_code as string);
    expect((await op(O, "expense_category.upsert", { id: id(), fields: { name: "Rent" } }, { actor: mgr.id })).status).toBe("applied");
    await rpc(O.owner.client, "set_role_permissions", { p_role: O.roles.manager, p_codes: codes.filter((c) => c !== "expense.create" && c !== "finance.view") });
    expect((await op(O, "expense_category.upsert", { id: id(), fields: { name: "Tea" } }, { actor: mgr.id })).reason).toBe("permission_denied");
    expect((await O.owner.client.rpc("set_role_permissions", { p_role: O.roles.owner, p_codes: [] })).error?.message).toContain("owner_role_is_fixed");
    expect((await mgr.client.rpc("set_role_permissions", { p_role: O.roles.sales, p_codes: codes })).error?.message).toContain("permission_denied");
    const { data: log } = await admin().from("audit_logs").select("action").eq("organization_id", O.orgId).eq("action", "role.permissions");
    expect(log).toHaveLength(1);
  });
});

describe("removing a person from a device", () => {
  it("reaches the device by sync, holds their later work, and enrolling again restores them", async () => {
    const O = await setupOrg("unenrol"); const st = await addStaff(O, "sales");
    await rpc(O.owner.client, "unenroll_device_user", { p_device: O.device.id, p_user: st.id });
    const row = (await pullAll(O.device)).filter((c) => c.e === "device_users" && c.row?.user_id === st.id).at(-1)!.row!;
    expect(row.revoked_at).toBeTruthy(); expect(row.device_id).toBe(O.device.id);
    const customer = () => op(O, "customer.upsert", { id: id(), fields: { name: "Asha" } }, { actor: st.id });
    expect((await customer()).status).not.toBe("applied");
    await rpc(st.client, "enroll_on_device", { p_device: O.device.id, p_secret: O.device.secret });
    expect((await customer()).status).toBe("applied");
    const other = await newUser("outsider");
    expect((await other.client.rpc("unenroll_device_user", { p_device: O.device.id, p_user: st.id })).error?.message).toContain("permission_denied");
  });
});
