import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { ShopDB, balanceKey, getMeta, type DeviceRecord } from "@/offline/db";
import { commit, type ActorSession } from "@/offline/commands";
import { loadProjection } from "@/offline/projection";
import { SyncEngine, supabaseTransport, retryOperation, TransportError, type Transport } from "@/offline/sync";
import { createOrJoinVault, lockVault } from "@/offline/vault";
import { uuidv7 } from "@/lib/ids";
import { deviceEmail } from "@/lib/supabase/device-identity";
import { admin, balance, ledgerSum, location, registerDevice, rpc, setupOrg, signIn, type Org } from "./helpers";

let O: Org;
let S: ActorSession;
let DEV: DeviceRecord;
let db: ShopDB;
const transport = () => supabaseTransport(O.device.client, async () => {
  await O.device.client.auth.signInWithPassword({ email: deviceEmail(O.device.id), password: O.device.secret });
});

beforeAll(async () => {
  O = await setupOrg("engine");
  S = { orgId: O.orgId, shopId: O.shopId, deviceId: O.device.id, seriesCode: O.device.series, userId: O.owner.id };
  DEV = { key: "device", deviceId: O.device.id, secret: O.device.secret, email: deviceEmail(O.device.id), seriesCode: O.device.series,
    organizationId: O.orgId, shopId: O.shopId, registeredAt: new Date().toISOString() };
  db = new ShopDB("engine_" + uuidv7());
  await db.open();
});

describe("OFF-1 data path through the real sync engine", () => {
  let shelf1: string, shelf2: string, variantId: string;
  const opIds: string[] = [];

  it("steps 1-7: download, then record product, stock-in and transfer offline; survive a restart", async () => {
    shelf1 = await location(O, "SH1");
    shelf2 = await location(O, "SH2");
    const r = await new SyncEngine(db, DEV, transport()).run("start");
    expect(r.ok).toBe(true);
    expect(await db.entity("locations").get(shelf1)).toBeTruthy();

    // offline: nothing below talks to the server
    const productId = uuidv7(); variantId = uuidv7();
    const p = await commit(db, S, { type: "product.create", summary: "Add Steel Bottle",
      payload: { id: productId, fields: { name: "Steel Bottle 1L" }, variants: [{ id: variantId, is_default: true, sku: "SB-" + variantId.slice(-6), selling_price: "250.00" }] },
      rows: [{ entity: "products", row: { id: productId, name: "Steel Bottle 1L" } }] });
    const i = await commit(db, S, { type: "stock.in", summary: "20 in", payload: { documentId: uuidv7(), lines: [{ variantId, locationId: shelf1, qty: "20" }] },
      effects: [{ locationId: shelf1, variantId, delta: "20" }] });
    const t = await commit(db, S, { type: "stock.transfer", summary: "5 to SH2",
      payload: { documentId: uuidv7(), lines: [{ variantId, fromLocationId: shelf1, toLocationId: shelf2, qty: "5" }] },
      effects: [{ locationId: shelf1, variantId, delta: "-5" }, { locationId: shelf2, variantId, delta: "5" }] });
    opIds.push(p.opId, i.opId, t.opId);
    expect(i.envelope.dependsOn).toContain(p.opId);       // stock-in waits for the product
    expect(await db.outbox.where("status").equals("pending").count()).toBe(3);

    // browser restart
    const name = db.name; db.close(); db = new ShopDB(name); await db.open();
    const proj = await loadProjection(db);
    expect(proj.get(balanceKey(shelf1, variantId, null, "sellable"))!.shown).toBe("15.000");
    expect(proj.get(balanceKey(shelf2, variantId, null, "sellable"))!.shown).toBe("5.000");
    expect(await db.outbox.where("status").equals("pending").count()).toBe(3);
  });

  it("steps 8-10: reconnect, everything syncs; server has 15 and 5 and the ledger sums to the balances", async () => {
    const r = await new SyncEngine(db, DEV, transport()).run("online");
    expect(r.pushed).toBe(3);
    expect(r.failed).toBe(0);
    expect(await balance(O, variantId, shelf1)).toBe(15);
    expect(await balance(O, variantId, shelf2)).toBe(5);
    expect(await ledgerSum(variantId, shelf1)).toBe(15);
    expect(await ledgerSum(variantId, shelf2)).toBe(5);
    const proj = await loadProjection(db);
    expect(proj.get(balanceKey(shelf1, variantId, null, "sellable"))!.shown).toBe("15.000");
    expect(await db.effects.count()).toBe(0);
    expect(await getMeta(db, "lastSyncAt", null)).not.toBeNull();
    expect((await db.entity("products").toArray()).find((x) => x.name === "Steel Bottle 1L")?._op).toBeUndefined();
  });

  it("step 11: re-sending all three returns duplicate and adds no ledger rows", async () => {
    const { count: before } = await admin().from("inventory_transactions").select("*", { count: "exact", head: true }).eq("variant_id", variantId);
    const tr = transport();
    for (const opId of opIds) {
      const row = (await db.outbox.where("opId").equals(opId).first())!;
      const res = await tr.apply(row.envelope!, O.device.secret);
      expect(res.status).toBe("duplicate");
    }
    const { count: after } = await admin().from("inventory_transactions").select("*", { count: "exact", head: true }).eq("variant_id", variantId);
    expect(after).toBe(before);
  });

  it("steps 12-13: a second device removes 12; the queued removal of 10 is held as a conflict; 3 remain; retry and discard work", async () => {
    // test-only second writing device: made primary for its removal, then primary returns to the laptop
    const second = await registerDevice(O.owner.client, O.shopId, "Test device 2");
    const removal = await commit(db, S, { type: "stock.out", summary: "Remove 10", payload: { documentId: uuidv7(), reason: "Shop use",
      lines: [{ variantId, locationId: shelf1, qty: "10" }] }, effects: [{ locationId: shelf1, variantId, delta: "-10" }] });
    await rpc(O.owner.client, "set_primary_device", { p_shop: O.shopId, p_device: second.id });
    const { makeEnvelope } = await import("@/offline/envelope");
    const env = await makeEnvelope({ type: "stock.out", payload: { documentId: uuidv7(), reason: "Other device", lines: [{ variantId, locationId: shelf1, qty: "12" }] },
      organizationId: O.orgId, shopId: O.shopId, deviceId: second.id, deviceSeq: 1, actorUserId: O.owner.id });
    const r2 = await rpc<{ status: string }>(second.client, "apply_operation", { p_op: env, p_device_secret: second.secret });
    expect(r2.status).toBe("applied");
    await rpc(O.owner.client, "set_primary_device", { p_shop: O.shopId, p_device: O.device.id });

    const eng = new SyncEngine(db, DEV, transport());
    const r = await eng.run("online");
    expect(r.failed).toBe(1);
    const row = (await db.outbox.where("opId").equals(removal.opId).first())!;
    expect(row.status).toBe("failed");
    expect(row.lastError).toMatch(/server has 3/i);
    expect(await balance(O, variantId, shelf1)).toBe(3);
    // the device shows the server's 3, not 3 - 10
    expect((await loadProjection(db)).get(balanceKey(shelf1, variantId, null, "sellable"))!.shown).toBe("3.000");
    // conflict record pulled for the Sync Centre
    expect((await db.entity("sync_conflicts").where("op_id").equals(removal.opId).first())?.status).toBe("open");

    // retry (still insufficient) stays failed and is kept
    await retryOperation(db, row.seq);
    await eng.run("retry");
    expect((await db.outbox.get(row.seq))!.status).toBe("failed");
    // correct quantity: edit and resubmit supersedes
    const fix = await commit(db, S, { type: "stock.out", summary: "Remove 3", supersedes: removal.opId,
      payload: { documentId: uuidv7(), reason: "Shop use", lines: [{ variantId, locationId: shelf1, qty: "3" }] },
      effects: [{ locationId: shelf1, variantId, delta: "-3" }] });
    await db.outbox.update(row.seq, { status: "superseded" });
    await eng.run("online");
    expect((await db.outbox.where("opId").equals(fix.opId).first())!.status).toBe("synced");
    expect(await balance(O, variantId, shelf1)).toBe(0);
    const { data } = await admin().from("sync_operations").select("status").eq("op_id", removal.opId).single();
    expect(data!.status).toBe("superseded");
  });
});

describe("failure injection against the real server", () => {
  it("reply lost after commit: the operation is re-sent and applied once", async () => {
    const shelf = await location(O, "LOST");
    const real = transport();
    let dropped = false;
    const lossy: Transport = { ...real, apply: async (env, secret) => {
      const res = await real.apply(env, secret);
      if (!dropped) { dropped = true; throw new TransportError("network", "timeout after commit"); }
      return res;
    } };
    const pid = uuidv7(), vid = uuidv7();
    await commit(db, S, { type: "product.create", summary: "p", payload: { id: pid, fields: { name: "Lossy" }, variants: [{ id: vid, is_default: true, sku: "LO-" + vid.slice(-6), selling_price: "1.00" }] } });
    await commit(db, S, { type: "stock.in", summary: "in", payload: { documentId: uuidv7(), lines: [{ variantId: vid, locationId: shelf, qty: "4" }] },
      effects: [{ locationId: shelf, variantId: vid, delta: "4" }] });
    const r1 = await new SyncEngine(db, DEV, lossy).run();
    expect(r1.offline).toBe(true);
    const r2 = await new SyncEngine(db, DEV, real).run();
    expect(r2.failed).toBe(0);
    expect(await balance(O, vid, shelf)).toBe(4);
    const { count } = await admin().from("sync_operations").select("*", { count: "exact", head: true }).eq("device_id", O.device.id).eq("type", "product.create").like("payload->>id", pid);
    expect(count).toBe(1);
  });

  it("expired device session while offline: data kept; re-authentication resumes sync", async () => {
    await O.device.client.auth.signOut();
    await commit(db, S, { type: "category.upsert", summary: "cat", payload: { id: uuidv7(), fields: { name: "After signout " + uuidv7().slice(-5) } } });
    const r = await new SyncEngine(db, DEV, transport()).run();
    expect(r.failed).toBe(0);
    expect(await db.outbox.where("status").equals("pending").count()).toBe(0);
  });

  it("cost pulled with the owner's session is stored only encrypted", async () => {
    const shelf = await location(O, "COSTE");
    const vid = uuidv7(), pid = uuidv7(), docId = uuidv7();
    await commit(db, S, { type: "product.create", summary: "p", payload: { id: pid, fields: { name: "Costly" }, variants: [{ id: vid, is_default: true, sku: "CO-" + vid.slice(-6), selling_price: "1.00" }] } });
    await commit(db, S, { type: "stock.in", summary: "in", payload: { documentId: docId, lines: [{ variantId: vid, locationId: shelf, qty: "2" }] } });
    await createOrJoinVault(db, O.owner.id, "owner passphrase 1");
    await commit(db, S, { type: "cost.assign", summary: "cost", payload: { documentId: docId, lines: [{ variantId: vid, unitCost: "77.7700" }] } });
    const owner = await signIn(O.owner.email, "Test-password-123");
    const eng = new SyncEngine(db, DEV, transport(), () => supabaseTransport(owner));
    const r = await eng.run();
    expect(r.failed).toBe(0);
    const { data } = await admin().from("variant_costs").select("avg_cost").eq("variant_id", vid).single();
    expect(Number(data!.avg_cost)).toBe(77.77);
    expect(await db.cost_vault.count()).toBeGreaterThan(0);
    const everything = JSON.stringify(await Promise.all(db.tables.map((t) => t.toArray())));
    expect(everything).not.toMatch(/77\.77/);
    lockVault();
  });
});
