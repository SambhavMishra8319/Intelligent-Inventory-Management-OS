import { describe, expect, it } from "vitest";
import Dexie from "dexie";
import { ENTITY_STORES, ShopDB } from "@/offline/db";
import { commit, type ActorSession } from "@/offline/commands";
import { uuidv7 } from "@/lib/ids";
import { toUnits } from "@/lib/money";
import { availability, displayStatus, fulfilledRows, isHolding, reservationCancel, reservationCreate, reservationRelease,
  reservationUpdate, reservedIndex, validateDraft, type Reservation } from "@/modules/reservations";
import { saleComplete } from "@/modules/ops";

const NOW = Date.parse("2026-12-13T10:00:00Z");
const hours = (h: number) => new Date(NOW + h * 3600_000).toISOString();
const res = (p: Partial<Reservation> = {}): Reservation => ({ id: uuidv7(), variant_id: "v1", location_id: "L1", customer_id: null, reference: "ORD-1",
  note: null, qty: "3.000", original_qty: "3.000", fulfilled_qty: "0", released_qty: "0", status: "active", expires_at: hours(24), created_by: "u",
  occurred_at: hours(-1), closed_at: null, close_reason: null, ...p });

describe("reservation quantities", () => {
  it("only active, unexpired, non-empty reservations hold stock", () => {
    expect(isHolding(res(), NOW)).toBe(true);
    expect(isHolding(res({ expires_at: hours(-0.01) }), NOW)).toBe(false);
    expect(isHolding(res({ status: "cancelled" }), NOW)).toBe(false);
    expect(isHolding(res({ status: "fulfilled", qty: "0" }), NOW)).toBe(false);
    expect(displayStatus(res({ expires_at: hours(-1) }), NOW)).toBe("expired");
    expect(displayStatus(res({ status: "released" }), NOW)).toBe("released");
  });

  it("sums per location and product; available never goes below zero; short shows the gap", () => {
    const idx = reservedIndex([res(), res({ qty: "2.5" }), res({ location_id: "L2" }), res({ status: "cancelled" }), res({ expires_at: hours(-2) })], NOW);
    expect(idx.get("L1|v1")).toBe(toUnits("5.5"));
    expect(idx.get("L2|v1")).toBe(toUnits("3"));
    expect(availability("10", toUnits("5.5"))).toEqual({ physical: "10.000", reserved: "5.500", available: "4.500", short: "0.000" });
    expect(availability("4", toUnits("5.5"))).toEqual({ physical: "4.000", reserved: "5.500", available: "0.000", short: "1.500" });
  });

  it("validates a draft before saving", () => {
    const d = { variantId: "v1", locationId: "L1", qty: "2", expiresAt: hours(5), customerId: null, reference: "R", note: null };
    expect(validateDraft(d, "2", NOW)).toBeNull();
    expect(validateDraft(d, "1.999", NOW)).toMatch(/Only 1.999/);
    expect(validateDraft({ ...d, reference: " " }, "5", NOW)).toMatch(/customer or/);
    expect(validateDraft({ ...d, expiresAt: hours(-1) }, "5", NOW)).toMatch(/future/);
    expect(validateDraft({ ...d, expiresAt: hours(24 * 91) }, "5", NOW)).toMatch(/90 days/);
    expect(validateDraft({ ...d, qty: "0" }, "5", NOW)).toMatch(/above zero/);
    expect(validateDraft({ ...d, reference: null, customerId: "c1" }, "5", NOW)).toBeNull();
  });
});

describe("reservation commands", () => {
  it("create carries a device-chosen id so a resend can never make a second reservation", () => {
    const a = reservationCreate("u", { variantId: "v1", locationId: "L1", qty: "2.000", expiresAt: hours(5), customerId: null, reference: " R1 ", note: "" }, "Soap");
    expect(a.input.type).toBe("reservation.create");
    expect(a.input.payload).toMatchObject({ reservationId: a.id, qty: "2.000", reference: "R1", note: null });
    expect(a.input.rows![0].row).toMatchObject({ id: a.id, status: "active", qty: "2.000" });
    expect(a.input.effects).toBeUndefined();         // a reservation never changes physical stock
  });

  it("update sends only what changed; release and cancel compute the local row", () => {
    const r = res();
    expect(reservationUpdate(r, { qty: "3", reference: "ORD-1" })).toBeNull();
    const u = reservationUpdate(r, { qty: "5", expiresAt: hours(48) })!;
    expect(u.payload).toEqual({ reservationId: r.id, qty: "5", expiresAt: hours(48) });
    expect(u.rows![0].row).toMatchObject({ qty: "5", original_qty: "5.000" });
    const part = reservationRelease(r, "1", "took fewer");
    expect(part.payload).toEqual({ reservationId: r.id, qty: "1", reason: "took fewer" });
    expect(part.rows![0].row).toMatchObject({ qty: "2.000", released_qty: "1.000", status: "active" });
    const all = reservationRelease(r, null, "");
    expect(all.payload).toEqual({ reservationId: r.id, reason: null });
    expect(all.rows![0].row).toMatchObject({ qty: "0.000", status: "released" });
    expect(reservationCancel(r, " Customer cancelled ").rows![0].row).toMatchObject({ status: "cancelled", close_reason: "Customer cancelled" });
  });

  it("a sale line names the reservation it fulfils and updates it locally", () => {
    const r = res({ qty: "3.000" });
    const rows = fulfilledRows([{ reservationId: r.id, qty: "2.000" }], [r]);
    expect(rows[0]).toMatchObject({ qty: "1.000", fulfilled_qty: "2.000", status: "active" });
    expect(fulfilledRows([{ reservationId: r.id, qty: "5.000" }], [r])[0]).toMatchObject({ qty: "0.000", status: "fulfilled" });
    const s = saleComplete({ seriesCode: "A", actor: "u", customerId: null, priceMode: "inclusive", payments: [{ method: "cash", amount: "20.00" }],
      reservations: [r], items: [{ lineId: uuidv7(), variantId: "v1", batchId: null, locationId: "L1", name: "Soap", sku: "S", hsn: null, qty: "2.000",
        unitPrice: "10.00", listPrice: "10.00", discount: "0.00", taxRate: "0.00", reservationId: r.id }] });
    expect((s.input.payload.lines as { reservationId?: string }[])[0].reservationId).toBe(r.id);
    expect(s.input.rows!.find((x) => x.entity === "stock_reservations")!.row).toMatchObject({ id: r.id, qty: "1.000" });
  });
});

describe("MIG-1: local database upgrade from version 1 (to the current version, 3)", () => {
  it("keeps every pending operation, adds the reservation stores and re-pulls from the start", async () => {
    const name = "mig_" + uuidv7();
    // a version-1 database exactly as released
    const v1 = new Dexie(name);
    const v1Stores = Object.fromEntries(Object.entries(ENTITY_STORES).filter(([k]) => !k.startsWith("stock_reservation") && !k.startsWith("notification")));
    v1.version(1).stores({ ...v1Stores, outbox: "seq, &opId, status, type", effects: "++id, opId, key, variantId, locationId",
      cost_vault: "id, entity", vault_keys: "userId", local_users: "userId", sync_log: "++id, at", uploads: "id, status", meta: "key" });
    await v1.open();
    const S: ActorSession = { orgId: "org", shopId: "shop", deviceId: "dev", seriesCode: "A", userId: "user" };
    await v1.table("outbox").bulkAdd([1, 2, 3].map((seq) => ({ seq, opId: uuidv7(), type: "stock.in", status: seq === 3 ? "failed" : "pending",
      envelope: { opId: "x", payload: { n: seq } }, dependsOn: [], actorUserId: "user", summary: "s", createdAt: "", attempts: 0, appVersion: "0.1.0" })));
    await v1.table("effects").add({ opId: "x", key: "k", locationId: "L", variantId: "v", batchId: null, condition: "sellable", delta: "1", serverSeq: null, active: 1 });
    await v1.table("meta").bulkPut([{ key: "cursor", value: 1234 }, { key: "deviceSeq", value: 3 }]);
    await v1.table("cost_vault").put({ id: "c1", entity: "variant_costs", iv: "i", data: "d" });
    v1.close();

    const db = new ShopDB(name);
    await db.open();
    expect(db.verno).toBe(3);
    expect(await db.outbox.count()).toBe(3);
    expect((await db.outbox.toArray()).map((o) => o.status)).toEqual(["pending", "pending", "failed"]);
    expect(await db.effects.count()).toBe(1);
    expect(await db.cost_vault.count()).toBe(1);
    expect((await db.meta.get("cursor"))!.value).toBe(0);
    expect((await db.meta.get("deviceSeq"))!.value).toBe(3);
    // new stores work, and the local write path still numbers operations after the old ones
    const { input } = reservationCreate("user", { variantId: "v", locationId: "L", qty: "1", expiresAt: hours(5), customerId: null, reference: "R", note: null }, "X");
    await commit(db, S, input);
    expect(await db.entity("stock_reservations").count()).toBe(1);
    expect((await db.outbox.orderBy("seq").last())!.seq).toBe(4);
    db.close();
  });

  it("a fresh install starts at version 3 with no cursor", async () => {
    const db = new ShopDB("fresh_" + uuidv7());
    await db.open();
    expect(db.verno).toBe(3);
    expect(await db.meta.get("cursor")).toBeUndefined();
    db.close();
  });

  it("version 2 to 3 (notifications, D57): keeps every pending operation and the vault; both pulls start again", async () => {
    const name = "mig3_" + uuidv7();
    const v2 = new Dexie(name);
    const at = (v: number) => Object.fromEntries(Object.entries(ENTITY_STORES).filter(([k]) =>
      v >= 2 ? !k.startsWith("notification") : !k.startsWith("stock_reservation") && !k.startsWith("notification")));
    const sys = { outbox: "seq, &opId, status, type", effects: "++id, opId, key, variantId, locationId", cost_vault: "id, entity",
      vault_keys: "userId", local_users: "userId", sync_log: "++id, at", uploads: "id, status", meta: "key" };
    v2.version(1).stores({ ...at(1), ...sys });
    v2.version(2).stores(Object.fromEntries(Object.entries(ENTITY_STORES).filter(([k]) => k.startsWith("stock_reservation"))));
    await v2.open();
    await v2.table("outbox").bulkAdd([1, 2].map((seq) => ({ seq, opId: uuidv7(), type: "reservation.create", status: "pending",
      envelope: { opId: "x", payload: { n: seq } }, dependsOn: [], actorUserId: "user", summary: "s", createdAt: "", attempts: 0, appVersion: "0.2.0" })));
    await v2.table("stock_reservations").put({ id: "r1", variant_id: "v", location_id: "L", status: "active", customer_id: null, _op: "x" });
    await v2.table("meta").bulkPut([{ key: "cursor", value: 900 }, { key: "costCursor", value: 77 }, { key: "deviceSeq", value: 2 }]);
    await v2.table("cost_vault").put({ id: "variant_costs:c1", entity: "variant_costs", iv: "i", data: "d" });
    v2.close();

    const db = new ShopDB(name);
    await db.open();
    expect(db.verno).toBe(3);
    expect((await db.outbox.toArray()).map((o) => o.status)).toEqual(["pending", "pending"]);
    expect(await db.entity("stock_reservations").count()).toBe(1);
    expect(await db.cost_vault.count()).toBe(1);
    expect((await db.meta.get("cursor"))!.value).toBe(0);
    expect((await db.meta.get("costCursor"))!.value).toBe(0);
    expect((await db.meta.get("deviceSeq"))!.value).toBe(2);
    expect(await db.entity("notifications").count()).toBe(0);           // new stores exist
    await db.entity("notification_states").put({ id: "s", notification_id: "n", user_id: "u" });
    db.close();
  });
});
