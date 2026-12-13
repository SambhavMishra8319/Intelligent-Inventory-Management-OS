import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { ShopDB } from "@/offline/db";
import { commit, type ActorSession } from "@/offline/commands";
import { buildRecoveryExport, readRecoveryExport, rawReadOutbox } from "@/offline/export";
import { uuidv7 } from "@/lib/ids";
import { admin, addStaff, balance, location, product, rpc, setupOrg, type Org } from "./helpers";

let O: Org;
beforeAll(async () => { O = await setupOrg("recov"); });

describe("recovery export and laptop replacement (BKP-2)", () => {
  it("exports unsynced work encrypted; a replacement imports it once; Owner approval applies it", async () => {
    const shelf = await location(O, "R1");
    const { variantId } = await product(O, "Recovered item");
    const S: ActorSession = { orgId: O.orgId, shopId: O.shopId, deviceId: O.device.id, seriesCode: O.device.series, userId: O.owner.id };
    const db = new ShopDB("recov_" + uuidv7());
    await commit(db, S, { type: "stock.in", summary: "in 6", payload: { documentId: uuidv7(), lines: [{ variantId, locationId: shelf, qty: "6" }] } });
    await commit(db, S, { type: "stock.transfer", summary: "2 to receiving", payload: { documentId: uuidv7(),
      lines: [{ variantId, fromLocationId: shelf, toLocationId: O.receivingId, qty: "2" }] } });

    const { file, count } = await buildRecoveryExport(db, { deviceId: O.device.id, organizationId: O.orgId, shopId: O.shopId,
      seriesCode: O.device.series }, "usb passphrase 123");
    expect(count).toBe(2);
    expect(JSON.stringify(file)).not.toContain(variantId);
    await expect(readRecoveryExport(file, "wrong passphrase")).rejects.toThrow(/Wrong passphrase/);

    const staff = await addStaff(O, "sales", "imp");
    // the laptop is lost: revoke, then import on a replacement (online, Owner)
    await rpc(O.owner.client, "revoke_device", { p_device: O.device.id, p_status: "lost", p_reason: "laptop stolen" });
    const content = await readRecoveryExport(file, "usb passphrase 123");
    const { error: denied } = await staff.client.rpc("import_recovered_operation", { p_op: content.operations[0].envelope, p_note: "x" });
    expect(denied).not.toBeNull();
    for (const op of content.operations) {
      const r = await rpc<{ status: string }>(O.owner.client, "import_recovered_operation", { p_op: op.envelope, p_note: "USB export" });
      expect(r.status).toBe("quarantined");
    }
    for (const op of content.operations) {   // importing twice: no extra effect
      const r = await rpc<{ status: string }>(O.owner.client, "import_recovered_operation", { p_op: op.envelope, p_note: "again" });
      expect(r.status).toBe("duplicate");
    }
    expect(await balance(O, variantId, shelf)).toBe(0);
    for (const op of content.operations) {
      const r = await rpc<{ status: string }>(O.owner.client, "review_operation", { p_op: op.opId, p_decision: "approve", p_note: "Verified against paper" });
      expect(r.status).toBe("approved");
    }
    expect(await balance(O, variantId, shelf)).toBe(4);
    expect(await balance(O, variantId, O.receivingId)).toBe(2);
    const { count: n } = await admin().from("sync_operations").select("*", { count: "exact", head: true }).in("op_id", content.operations.map((o) => o.opId));
    expect(n).toBe(2);

    // raw read works without the app schema (failed-upgrade recovery screen)
    const raw = await rawReadOutbox(db.name);
    expect(raw).toHaveLength(2);
    db.close();
  });
});
