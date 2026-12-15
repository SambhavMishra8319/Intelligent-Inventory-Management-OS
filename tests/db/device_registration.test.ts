import { describe, expect, it } from "vitest";
import { admin, newUser, registerDevice, rpc } from "./helpers";

/** D41: a registration whose sign-in identity was never created must not leave a dead primary device behind. */
describe("device registration that did not complete", () => {
  async function freshShop(label: string) {
    const owner = await newUser(label);
    const { organizationId, shopId } = await rpc<{ organizationId: string; shopId: string }>(owner.client,
      "create_organization", { p_name: `${label} org`, p_shop_code: "S1", p_shop_name: "Main shop" });
    return { owner, orgId: organizationId, shopId };
  }
  const primaryOf = async (shopId: string) =>
    (await admin().from("shops").select("primary_device_id").eq("id", shopId).single()).data!.primary_device_id as string | null;

  it("retires an unlinked first device, releases the primary role, audits it, and the retry becomes primary", async () => {
    const { owner, orgId, shopId } = await freshShop("abandon");
    // step 1 of the route succeeded; step 2 (identity) never happened
    const orphan = await rpc<{ deviceId: string; seriesCode: string }>(owner.client, "register_device", { p_shop: shopId, p_name: "Laptop" });
    expect(await primaryOf(shopId)).toBe(orphan.deviceId);

    await rpc(admin(), "abandon_device_registration", { p_device: orphan.deviceId, p_reason: "Registration did not complete" });
    const { data: dev } = await admin().from("devices").select("status,revoke_reason,auth_user_id").eq("id", orphan.deviceId).single();
    expect(dev).toMatchObject({ status: "retired", revoke_reason: "Registration did not complete", auth_user_id: null });
    expect(await primaryOf(shopId)).toBeNull();
    const { data: audit } = await admin().from("audit_logs").select("action,device_id,actor_user_id")
      .eq("organization_id", orgId).eq("action", "device.register_abandoned");
    expect(audit).toEqual([{ action: "device.register_abandoned", device_id: orphan.deviceId, actor_user_id: owner.id }]);

    // calling it again changes nothing
    await rpc(admin(), "abandon_device_registration", { p_device: orphan.deviceId, p_reason: "again" });
    expect((await admin().from("devices").select("revoke_reason").eq("id", orphan.deviceId).single()).data!.revoke_reason).toBe("Registration did not complete");

    // trying again registers a working device that becomes primary; the series code is not reused
    const retry = await registerDevice(owner.client, shopId);
    expect(await primaryOf(shopId)).toBe(retry.id);
    expect(retry.series).not.toBe(orphan.seriesCode);
  });

  it("refuses a device that has a sign-in identity", async () => {
    const { owner, shopId } = await freshShop("abandon-linked");
    const dev = await registerDevice(owner.client, shopId);
    const { error } = await admin().rpc("abandon_device_registration", { p_device: dev.id, p_reason: "x" });
    expect(error?.message).toContain("device identity already linked");
    expect(await primaryOf(shopId)).toBe(dev.id);
  });

  it("cannot be called by a signed-in user, even the Owner", async () => {
    const { owner, shopId } = await freshShop("abandon-user");
    const orphan = await rpc<{ deviceId: string }>(owner.client, "register_device", { p_shop: shopId, p_name: "Laptop" });
    const { error } = await owner.client.rpc("abandon_device_registration", { p_device: orphan.deviceId, p_reason: "x" });
    expect(error?.message).toMatch(/permission denied/i);
    expect(await primaryOf(shopId)).toBe(orphan.deviceId);
  });
});
