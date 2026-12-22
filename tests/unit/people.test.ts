import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShopDB, type DeviceRecord, type LocalUser } from "@/offline/db";
import { SyncEngine, type PullChange, type Transport } from "@/offline/sync";
import { commit } from "@/offline/commands";
import { uuidv7 } from "@/lib/ids";

vi.mock("@/components/ui", () => ({}));
vi.mock("@/components/app", () => ({}));
import { userGrants } from "@/components/approve";

/** D66: people removed from a device, disabled, or left without a role lose access on the device itself after a sync. */
const DEV: DeviceRecord = { key: "device", deviceId: "dev", secret: "s", email: "e", seriesCode: "A", organizationId: "org", shopId: "shop", registeredAt: "" };
const person = (userId: string, permissions: string[] = []): LocalUser => ({ userId, name: userId, email: userId, pinHash: "x", pinSalt: "x", iterations: 1,
  permissions, failedAttempts: 0, lockedUntil: 0, enrolledAt: "2026-12-01T00:00:00Z" });
const enrolment = (id: string, device: string, user: string, revoked: string | null) => ({ id, device_id: device, user_id: user, revoked_at: revoked });
let db: ShopDB;
beforeEach(async () => { db = new ShopDB("people_" + uuidv7()); await db.open(); });

const syncWith = async (rows: [string, Record<string, unknown>][], fail = false) => {
  const changes = rows.map(([e, row], i) => ({ e, id: String(row.id), a: "upsert", s: i + 1, row })) as PullChange[];
  const t: Transport = {
    apply: async () => ({ status: "applied", serverSeq: 1 }),
    pull: async () => { if (fail) throw new Error("Failed to fetch"); return { epoch: "e", headSeq: rows.length, changes, nextCursor: rows.length, hasMore: false, serverTime: new Date().toISOString() }; },
    ping: async () => ({ epoch: "e", headSeq: rows.length, serverTime: new Date().toISOString(), deviceStatus: "active" }),
    deviceStatus: async () => ({ status: "active" }) };
  return new SyncEngine(db, DEV, t).run();
};
const left = async () => (await db.local_users.toArray()).map((u) => u.userId).sort();

describe("people on this device", () => {
  it("are removed after a sync when un-enrolled here or disabled; others, and other devices' enrolments, are untouched", async () => {
    await db.local_users.bulkPut(["owner", "gone", "disabled", "elsewhere", "unknown"].map((u) => person(u)));
    const at = "2026-12-20T00:00:00Z";
    await syncWith([
      ["memberships", { id: "m1", user_id: "owner", status: "active" }], ["device_users", enrolment("d1", "dev", "owner", null)],
      ["memberships", { id: "m2", user_id: "gone", status: "active" }], ["device_users", enrolment("d2", "dev", "gone", at)],
      ["memberships", { id: "m3", user_id: "disabled", status: "disabled" }], ["device_users", enrolment("d3", "dev", "disabled", null)],
      ["memberships", { id: "m4", user_id: "elsewhere", status: "active" }], ["device_users", enrolment("d4", "other", "elsewhere", at)],
      ["device_users", enrolment("d5", "dev", "elsewhere", null)]]);
    expect(await left()).toEqual(["elsewhere", "owner", "unknown"]);
  });
  it("stay when the sync did not reach the server, and the removed person's saved work is kept", async () => {
    await db.local_users.put(person("gone"));
    await db.table("device_users").put(enrolment("d2", "dev", "gone", "2026-12-20T00:00:00Z"));
    await commit(db, { orgId: "org", shopId: "shop", deviceId: "dev", seriesCode: "A", userId: "gone" }, { type: "brand.create", payload: { id: uuidv7(), name: "X" }, summary: "b" });
    await syncWith([], true);
    expect(await left()).toEqual(["gone"]);
    await syncWith([]);
    expect(await left()).toEqual([]);
    expect(await db.outbox.count()).toBe(1);
  });
});

describe("permissions of a person", () => {
  it("come from the enrolment snapshot only until their records have synced", async () => {
    expect([...(await userGrants(db, "u", "shop", ["sale.return"])).perms]).toEqual(["sale.return"]);
    await db.table("memberships").put({ id: "m", user_id: "u", status: "active" });
    expect((await userGrants(db, "u", "shop", ["sale.return"])).perms.size).toBe(0);
    await db.table("user_roles").put({ id: "ur", user_id: "u", role_id: "r", shop_id: null, discount_limit_pct: "5", approval_limit: "0" });
    await db.table("role_permissions").put({ id: "rp", role_id: "r", permission_code: "sale.discount" });
    expect((await userGrants(db, "u", "shop", ["sale.return"]))).toEqual({ perms: new Set(["sale.discount"]), discount: 5, approval: 0 });
    await db.table("memberships").put({ id: "m", user_id: "u", status: "disabled" });
    expect((await userGrants(db, "u", "shop", ["sale.return"])).perms.size).toBe(0);
  });
});
