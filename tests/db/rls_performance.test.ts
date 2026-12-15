import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addStaff, admin, envelope, id, op, product, registerDevice, rpc, send, setupOrg, type Device, type Org } from "./helpers";

/**
 * Migration 18: read policies check membership and permissions once per query (sets), not once per row.
 * These tests pin down that the rules did not change (equivalence with the per-row rules, shop-scoped roles,
 * suspended members, cost-restricted rows, other organizations) and that reads stay fast when the table holds
 * many rows of other organizations (the case that exceeded the 8 s statement timeout before).
 */

const ids = async (c: SupabaseClient, table: string, column = "id") => {
  const { data, error } = await c.from(table).select(column);
  expect(error, `${table}: ${error?.message}`).toBeNull();
  return new Set((data as unknown as Record<string, unknown>[]).map((r) => String(r[column])));
};

describe("read policies keep the same rules (migration 18)", () => {
  let A: Org; let B: Org; let shop2: string; let dev2: Device;
  let opS1: string; let opS2: string; let opB: string;
  let scopedManager: Awaited<ReturnType<typeof addStaff>>;
  let wideManager: Awaited<ReturnType<typeof addStaff>>;
  let seller: Awaited<ReturnType<typeof addStaff>>;
  let auditor: Awaited<ReturnType<typeof addStaff>>;
  let leaver: Awaited<ReturnType<typeof addStaff>>;

  beforeAll(async () => {
    A = await setupOrg("rlsA");
    B = await setupOrg("rlsB");
    shop2 = await rpc<string>(A.owner.client, "create_shop", { p_org: A.orgId, p_code: "S2", p_name: "Second shop" });
    dev2 = await registerDevice(A.owner.client, shop2, "Second till");
    const A2 = { ...A, shopId: shop2, device: dev2 };
    // one operation recorded in each shop of A, one in B
    const e1 = await envelope(A, "supplier.upsert", { id: id(), fields: { name: "S1 supplier" } });
    const e2 = await envelope(A2, "supplier.upsert", { id: id(), fields: { name: "S2 supplier" } });
    const e3 = await envelope(B, "supplier.upsert", { id: id(), fields: { name: "B supplier" } });
    expect((await send(A, e1)).status).toBe("applied");
    expect((await send(A2, e2, { device: dev2 })).status).toBe("applied");
    expect((await send(B, e3)).status).toBe("applied");
    [opS1, opS2, opB] = [e1.opId, e2.opId, e3.opId];
    // a cost operation writes a cost-restricted audit entry
    const { variantId } = await product(A, "Bowl", "10.00");
    expect((await op(A, "cost.set_average", { variantId, avgCost: "4.00", reason: "Opening" }, { client: A.owner.client })).status).toBe("applied");

    scopedManager = await addStaff(A, "manager", "rlsmgr1");                 // org-wide by default; re-scoped below
    wideManager = await addStaff(A, "manager", "rlsmgr2");
    seller = await addStaff(A, "sales", "rlssales");
    auditor = await addStaff(A, "inventory", "rlsaud");
    leaver = await addStaff(A, "manager", "rlsleave");
    // scope the first manager to shop 1 only
    const { data: ur } = await admin().from("user_roles").select("id").eq("user_id", scopedManager.id).eq("organization_id", A.orgId);
    for (const r of ur!) await rpc(A.owner.client, "remove_user_role", { p_user_role: r.id });
    await rpc(A.owner.client, "set_user_role", { p_org: A.orgId, p_user: scopedManager.id, p_role_id: A.roles.manager, p_shop: A.shopId });
    // the inventory role gains audit.view but not cost.view
    const { data: invPerms } = await admin().from("role_permissions").select("permission_code").eq("role_id", A.roles.inventory);
    await rpc(A.owner.client, "set_role_permissions", { p_role: A.roles.inventory,
      p_codes: [...invPerms!.map((p) => p.permission_code as string), "audit.view"] });
    await rpc(A.owner.client, "set_member_status", { p_org: A.orgId, p_user: leaver.id, p_status: "disabled" });
  });

  it("a role scoped to one shop sees that shop's sync records only; an organization-wide role sees both", async () => {
    const { data: scoped } = await admin().from("user_roles").select("shop_id").eq("user_id", scopedManager.id).eq("organization_id", A.orgId);
    expect(scoped!.map((r) => r.shop_id)).toEqual([A.shopId]);
    const s = await ids(scopedManager.client, "sync_operations", "op_id");
    expect(s.has(opS1)).toBe(true);
    expect(s.has(opS2)).toBe(false);
    expect(s.has(opB)).toBe(false);
    const w = await ids(wideManager.client, "sync_operations", "op_id");
    expect([w.has(opS1), w.has(opS2), w.has(opB)]).toEqual([true, true, false]);
    const o = await ids(A.owner.client, "sync_operations", "op_id");
    expect([o.has(opS1), o.has(opS2), o.has(opB)]).toEqual([true, true, false]);
  });

  it("each user's visible rows equal the rule applied to all rows (sync records, audit, products)", async () => {
    const all = async (table: string, cols: string) => (await admin().from(table).select(cols).in("organization_id", [A.orgId, B.orgId])).data as unknown as Record<string, unknown>[];
    const ops = await all("sync_operations", "op_id,organization_id,shop_id,is_cost");
    const expectOps = (shops: string[] | "all") => new Set(ops.filter((r) => r.organization_id === A.orgId
      && (shops === "all" || shops.includes(String(r.shop_id)))).map((r) => String(r.op_id)));
    expect(await ids(scopedManager.client, "sync_operations", "op_id")).toEqual(expectOps([A.shopId]));
    expect(await ids(wideManager.client, "sync_operations", "op_id")).toEqual(expectOps("all"));
    expect(await ids(seller.client, "sync_operations", "op_id")).toEqual(new Set());          // no conflict.resolve

    const audit = await all("audit_logs", "id,organization_id,restricted");
    const own = audit.filter((r) => r.organization_id === A.orgId);
    expect(own.some((r) => r.restricted)).toBe(true);
    expect(await ids(A.owner.client, "audit_logs")).toEqual(new Set(own.map((r) => String(r.id))));
    expect(await ids(auditor.client, "audit_logs")).toEqual(new Set(own.filter((r) => !r.restricted).map((r) => String(r.id))));
    expect(await ids(seller.client, "audit_logs")).toEqual(new Set());                        // no audit.view

    const products = await all("products", "id,organization_id");
    expect(await ids(seller.client, "products")).toEqual(new Set(products.filter((r) => r.organization_id === A.orgId).map((r) => String(r.id))));
  });

  it("a disabled member sees nothing; another organization's owner sees none of A's rows", async () => {
    for (const [t, col] of [["products", "id"], ["audit_logs", "id"], ["sync_operations", "op_id"], ["organizations", "id"], ["shops", "id"]]) {
      expect((await ids(leaver.client, t, col)).size, t).toBe(0);
    }
    const bOps = await ids(B.owner.client, "sync_operations", "op_id");
    expect([bOps.has(opS1), bOps.has(opS2), bOps.has(opB)]).toEqual([false, false, true]);
    const { data } = await B.owner.client.from("audit_logs").select("organization_id");
    expect(new Set(data!.map((r) => r.organization_id))).toEqual(new Set([B.orgId]));
  });
});

describe("policy check (migration 19)", () => {
  it("no read policy checks membership or permissions per row; only the service role may run the check", async () => {
    const { data, error } = await admin().rpc("rls_policy_check");
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const O = await setupOrg("rlscheck");
    const denied = await O.owner.client.rpc("rls_policy_check");
    expect(denied.error).not.toBeNull();
  });
});

describe("read performance with many rows of other organizations (migration 18)", () => {
  it("an owner's unfiltered read of audit_logs and sync_operations stays fast and returns only their rows", async () => {
    const other = await setupOrg("rlsbulk");
    const mine = await setupOrg("rlsmine");
    expect((await op(mine, "supplier.upsert", { id: id(), fields: { name: "Mine" } })).status).toBe("applied");
    // at least 10,000 audit entries of other organizations (the old per-row check needed about 0.6 ms each).
    // Topped up only when fewer exist, so repeated runs on a development database do not keep adding rows.
    const { count } = await admin().from("audit_logs").select("id", { count: "exact", head: true }).neq("organization_id", mine.orgId);
    const missing = Math.max(0, 10000 - (count ?? 0));
    const rows = Array.from({ length: missing }, (_, i) => ({ organization_id: other.orgId, action: "bulk.test", entity: "probe",
      entity_id: String(i), restricted: i % 2 === 0 }));
    for (let i = 0; i < rows.length; i += 2500) {
      const { error } = await admin().from("audit_logs").insert(rows.slice(i, i + 2500));
      expect(error).toBeNull();
    }
    const { count: after } = await admin().from("audit_logs").select("id", { count: "exact", head: true }).neq("organization_id", mine.orgId);
    expect(after).toBeGreaterThanOrEqual(10000);
    const time = async (table: string) => {
      const t0 = performance.now();
      const { data, error } = await mine.owner.client.from(table).select("organization_id");
      expect(error, `${table}: ${error?.message}`).toBeNull();
      return { ms: performance.now() - t0, orgs: new Set(data!.map((r) => r.organization_id)) };
    };
    for (const table of ["audit_logs", "sync_operations"]) {
      await time(table);                                                       // warm-up
      const r = await time(table);
      expect(r.orgs, table).toEqual(new Set([mine.orgId]));
      expect(r.ms, `${table} took ${Math.round(r.ms)} ms`).toBeLessThan(2000);
    }
  });
});
