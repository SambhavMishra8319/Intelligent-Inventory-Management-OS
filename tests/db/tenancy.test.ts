import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, anon, id, newUser, op, product, rpc, setupOrg, location, stockIn, type Org } from "./helpers";

let A: Org, B: Org;
beforeAll(async () => {
  A = await setupOrg("tenA");
  B = await setupOrg("tenB");
});

const TABLES = ["organizations", "shops", "memberships", "roles", "user_roles", "locations", "products", "product_variants",
  "inventory_balances", "inventory_transactions", "stock_documents", "sales", "customers", "suppliers", "audit_logs",
  "sync_operations", "sync_conflicts", "variant_costs", "sale_item_costs", "devices", "stock_pool_costs", "supplier_return_credits"];

describe("organization isolation (acceptance criterion 5)", () => {
  it("a user sees only their own organization's rows in every table", async () => {
    await product(A, "Alpha soap");
    await product(B, "Beta soap");
    for (const t of TABLES) {
      const { data, error } = await B.owner.client.from(t).select(t === "devices" ? "id,organization_id" : "*") as unknown as { data: Record<string, unknown>[] | null; error: unknown };
      expect(error, t).toBeNull();
      for (const row of data ?? []) {
        const org = (row as Record<string, unknown>).organization_id ?? (t === "organizations" ? (row as { id: string }).id : B.orgId);
        expect(org, `${t} leaked another organization's row`).toBe(B.orgId);
      }
    }
  });

  it("anonymous callers read nothing and cannot call RPCs", async () => {
    for (const t of ["organizations", "products", "inventory_balances", "audit_logs"]) {
      const { data } = await anon().from(t).select("*");
      expect(data ?? []).toHaveLength(0);
    }
    const { error } = await anon().rpc("apply_operation", { p_op: {}, p_device_secret: "x" });
    expect(error).not.toBeNull();
  });

  it("no authenticated client can write business tables directly", async () => {
    const attempts = [
      A.owner.client.from("inventory_balances").insert({ organization_id: A.orgId, shop_id: A.shopId, location_id: A.receivingId,
        variant_id: id(), condition: "sellable", qty: 5 }),
      A.owner.client.from("products").insert({ organization_id: A.orgId, name: "Direct" }),
      A.owner.client.from("audit_logs").delete().eq("organization_id", A.orgId),
      A.owner.client.from("shops").update({ name: "x" }).eq("id", A.shopId),
    ];
    for (const a of attempts) {
      const { error } = await a;
      expect(error).not.toBeNull();
    }
  });

  it("another organization's device cannot be used, and foreign ids in payloads are refused", async () => {
    // B's owner tries to push into A using A's device id with a wrong secret
    const { error } = await B.owner.client.rpc("apply_operation", {
      p_op: { opId: id(), protocol: 1, type: "category.upsert", typeVersion: 1, organizationId: A.orgId, shopId: A.shopId,
        deviceId: A.device.id, deviceSeq: 1, actorUserId: B.owner.id, occurredAt: new Date().toISOString(), payload: {} },
      p_device_secret: B.device.secret });
    expect(error?.message).toMatch(/device_auth_failed/);
    // B's device sends a payload naming A's location
    const aLoc = await location(A, "A-SH1");
    const { variantId } = await product(B, "B item");
    const r = await op(B, "stock.in", { documentId: id(), lines: [{ variantId, locationId: aLoc, qty: "1" }] });
    expect(r.status).not.toBe("applied");
    // B's device cannot claim A's organization in the envelope
    const { error: e2 } = await B.device.client.rpc("apply_operation", {
      p_op: { opId: id(), protocol: 1, type: "category.upsert", typeVersion: 1, organizationId: A.orgId, shopId: A.shopId,
        deviceId: B.device.id, deviceSeq: 99, actorUserId: B.owner.id, occurredAt: new Date().toISOString(),
        payload: { id: id(), fields: { name: "x" } } },
      p_device_secret: B.device.secret });
    expect(e2?.message).toMatch(/device_scope_mismatch/);
  });

  it("a device identity reads no tables at all (sync-only access, D16)", async () => {
    for (const t of ["products", "inventory_balances", "variant_costs", "sync_operations", "organizations"]) {
      const { data } = await A.device.client.from(t).select("*");
      expect(data ?? [], t).toHaveLength(0);
    }
  });

  it("a user cannot pull another organization's changes", async () => {
    const { error } = await B.owner.client.rpc("sync_pull", { p_device: A.device.id, p_secret: B.device.secret, p_cursor: 0 });
    expect(error).not.toBeNull();
  });
});

describe("roles and cost restriction (acceptance criterion 6, D7)", () => {
  it("staff without cost.view get no cost rows from tables, pulls or reports", async () => {
    const loc = await location(A, "COST1");
    const { variantId } = await product(A, "Costed item");
    const r = await stockIn(A, variantId, loc, "10");
    const doc = (r as unknown as { documentId: string }).documentId;
    const costOp = await op(A, "cost.assign", { documentId: doc, lines: [{ variantId, unitCost: "40.0000" }] },
      { client: A.owner.client });
    expect(costOp.status).toBe("applied");

    const staff = await addStaff(A, "inventory");
    for (const t of ["variant_costs", "inventory_transaction_costs", "sale_item_costs", "purchase_invoices", "supplier_products"]) {
      const { data } = await staff.client.from(t).select("*");
      expect(data ?? [], t).toHaveLength(0);
    }
    const { error: pullErr } = await staff.client.rpc("sync_pull", { p_device: A.device.id, p_secret: A.device.secret,
      p_cursor: 0, p_costs: true });
    expect(pullErr?.message).toMatch(/cost_view_required/);
    const { error: devErr } = await A.device.client.rpc("sync_pull", { p_device: A.device.id, p_secret: A.device.secret,
      p_cursor: 0, p_costs: true });
    expect(devErr?.message).toMatch(/cost_view_required/);
    const { error: repErr } = await staff.client.rpc("report_profit", { p_shop: A.shopId, p_from: "2020-01-01", p_to: "2100-01-01" });
    expect(repErr).not.toBeNull();

    // normal pull carries no cost entities, and the audit row of a cost op is hidden
    const pull = await rpc<{ changes: { e: string }[] }>(A.device.client, "sync_pull",
      { p_device: A.device.id, p_secret: A.device.secret, p_cursor: 0, p_limit: 1000 });
    expect(pull.changes.some((c) => ["variant_costs", "sale_item_costs", "purchase_invoices"].includes(c.e))).toBe(false);
    expect(JSON.stringify(pull)).not.toContain("40.0000");

    // the owner (cost.view) can pull cost changes with their own session
    const costs = await rpc<{ changes: { e: string; row: { avg_cost: string } }[] }>(A.owner.client, "sync_pull",
      { p_device: A.device.id, p_secret: A.device.secret, p_cursor: 0, p_costs: true, p_limit: 1000 });
    expect(costs.changes.find((c) => c.e === "variant_costs")?.row.avg_cost).toBe(40);
  });

  it("the device identity cannot submit cost operations", async () => {
    const r = await A.device.client.rpc("apply_operation", {
      p_op: { opId: id(), protocol: 1, type: "cost.set_average", typeVersion: 1, organizationId: A.orgId, shopId: A.shopId,
        deviceId: A.device.id, deviceSeq: 5000, actorUserId: A.owner.id, occurredAt: new Date().toISOString(),
        payload: { variantId: id(), avgCost: "1", reason: "x" } },
      p_device_secret: A.device.secret });
    expect(r.error?.message).toMatch(/cost_requires_user_session/);
  });

  it("only users.manage holders add members; an owner role is not grantable by an admin", async () => {
    const sales = await addStaff(A, "sales");
    const outsider = await newUser("outsider");
    const { error } = await sales.client.rpc("add_member", { p_org: A.orgId, p_email: outsider.email, p_role_id: A.roles.sales });
    expect(error?.message).toMatch(/permission_denied/);
    const adm = await addStaff(A, "admin");
    const { error: e2 } = await adm.client.rpc("add_member", { p_org: A.orgId, p_email: outsider.email, p_role_id: A.roles.owner });
    expect(e2?.message).toMatch(/only_owner_grants_owner/);
  });

  it("the last owner cannot be removed", async () => {
    const { data } = await A.owner.client.from("user_roles").select("id").eq("user_id", A.owner.id).eq("role_id", A.roles.owner);
    const { error } = await A.owner.client.rpc("remove_user_role", { p_user_role: data![0].id });
    expect(error?.message).toMatch(/cannot_remove_last_owner/);
  });
});

describe("append-only records (acceptance criteria 1, 8)", () => {
  it("ledger and audit rows cannot be updated or deleted, even by the database owner role via API", async () => {
    const { error: e1 } = await admin().from("inventory_transactions").delete().eq("organization_id", A.orgId);
    expect(e1?.message ?? "").toMatch(/append_only/);
    const { error: e2 } = await admin().from("audit_logs").update({ action: "x" }).eq("organization_id", A.orgId);
    expect(e2?.message ?? "").toMatch(/append_only/);
  });

  it("every applied operation leaves an audit record", async () => {
    const { count } = await admin().from("audit_logs").select("*", { count: "exact", head: true }).eq("organization_id", A.orgId)
      .like("action", "op.%");
    expect(count ?? 0).toBeGreaterThan(3);
  });
});
