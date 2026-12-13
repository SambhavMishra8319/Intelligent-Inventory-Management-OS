import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, anon, balance, envelope, id, location, newUser, op, product, registerDevice, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

let O: Org;
let seq = 0;
beforeAll(async () => { O = await setupOrg("resv"); });

const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const docNo = () => `${O.device.series}/26-27/R${String(++seq).padStart(5, "0")}`;

function salePayload(lines: { variantId: string; locationId: string; qty: string; price: string; reservationId?: string }[]) {
  const t = cartTotals(lines.map((l) => ({ qty: l.qty, unitPrice: l.price, discount: "0.00", taxRate: "0" })), "inclusive");
  return {
    saleId: id(), documentNo: docNo(), priceMode: "inclusive",
    lines: lines.map((l, i) => ({ id: id(), variantId: l.variantId, locationId: l.locationId, name: "Item", qty: l.qty,
      unitPrice: l.price, discount: "0.00", taxRate: "0", taxableValue: t.amounts[i].taxable, taxAmount: t.amounts[i].tax,
      lineTotal: t.amounts[i].total, ...(l.reservationId ? { reservationId: l.reservationId } : {}) })),
    payments: [{ method: "cash", amount: t.grandTotal }], totals: { grandTotal: t.grandTotal },
  };
}

async function reservation(rid: string) {
  const { data } = await admin().from("stock_reservations").select("*").eq("id", rid).single();
  return data!;
}
async function events(rid: string) {
  const { data } = await admin().from("stock_reservation_events").select("event,qty,user_id,op_id,sale_id").eq("reservation_id", rid).order("created_at");
  return data!;
}
async function setup(label: string, qty = "10") {
  const loc = await location(O, label);
  const { variantId } = await product(O, `Reserve ${label}`, "50.00");
  await stockIn(O, variantId, loc, qty);
  return { loc, variantId };
}
const create = (variantId: string, locationId: string, qty: string, extra: Record<string, unknown> = {}) =>
  ({ reservationId: id(), variantId, locationId, qty, expiresAt: inHours(48), reference: "ORDER-" + qty, ...extra });

describe("reservations: physical, reserved and available stock", () => {
  it("reserves only free stock and never changes physical stock", async () => {
    const { loc, variantId } = await setup("RA");
    const a = create(variantId, loc, "4");
    const r1 = await op(O, "reservation.create", a);
    expect(r1.status).toBe("applied");
    expect(await balance(O, variantId, loc)).toBe(10);                    // physical unchanged
    const tooMuch = await op(O, "reservation.create", create(variantId, loc, "7"));
    expect(tooMuch.status).toBe("conflict");
    expect(tooMuch.reason).toBe("insufficient_available");
    expect(tooMuch.serverView).toMatchObject({ onHand: 10, reserved: 4, available: 6 });
    expect((await op(O, "reservation.create", create(variantId, loc, "6"))).status).toBe("applied");
    expect((await op(O, "reservation.create", create(variantId, loc, "0.001"))).status).toBe("conflict");
    const row = await reservation(a.reservationId);
    expect(row).toMatchObject({ status: "active", created_by: O.owner.id, reference: "ORDER-4", variant_id: variantId, location_id: loc });
    expect(Number(row.qty)).toBe(4);
    expect(await events(a.reservationId)).toMatchObject([{ event: "created", user_id: O.owner.id }]);
  });

  it("validates input: customer or reference, expiry window, quantity, transit and unknown customers", async () => {
    const { loc, variantId } = await setup("RV");
    const bad = [
      { ...create(variantId, loc, "1"), reference: null },
      create(variantId, loc, "1", { expiresAt: new Date(Date.now() - 60_000).toISOString() }),
      create(variantId, loc, "1", { expiresAt: inHours(24 * 91) }),
      create(variantId, loc, "-1"), create(variantId, loc, "1.0001"),
    ];
    for (const p of bad) expect((await op(O, "reservation.create", p)).status, JSON.stringify(p)).toBe("rejected");
    expect((await op(O, "reservation.create", create(variantId, loc, "1", { customerId: id() }))).reason).toBe("invalid_reference");
    const { data: transit } = await admin().from("locations").select("id").eq("shop_id", O.shopId).eq("kind", "transit").single();
    expect((await op(O, "reservation.create", create(variantId, transit!.id, "1"))).status).toBe("rejected");
    const cust = id();
    expect((await op(O, "customer.upsert", { id: cust, fields: { name: "Asha" } })).status).toBe("applied");
    expect((await op(O, "reservation.create", { ...create(variantId, loc, "1", { customerId: cust }), reference: null })).status).toBe("applied");
  });
});

describe("reservations: duplicates, interrupted sync and concurrency", () => {
  it("a resent or parallel-resent create applies once; a different op reusing the id conflicts", async () => {
    const { loc, variantId } = await setup("RD");
    const payload = create(variantId, loc, "3");
    const env = await envelope(O, "reservation.create", payload);
    const results = await Promise.all([send(O, env), send(O, env), send(O, env), send(O, env)]);
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(3);
    // lost reply: the device resends after the server applied it
    const again = await send(O, env);
    expect(again).toMatchObject({ status: "duplicate", originalStatus: "applied" });
    const { count } = await admin().from("stock_reservations").select("*", { count: "exact", head: true }).eq("id", payload.reservationId);
    expect(count).toBe(1);
    expect(await events(payload.reservationId)).toHaveLength(1);
    const reuse = await op(O, "reservation.create", payload);
    expect(reuse).toMatchObject({ status: "conflict", reason: "duplicate" });
  });

  it("concurrent reservations for the last units: exactly one wins, reserved never exceeds physical", async () => {
    const { loc, variantId } = await setup("RC", "10");
    const envs = await Promise.all([1, 2, 3, 4].map(() => envelope(O, "reservation.create", create(variantId, loc, "6"))));
    const res = await Promise.all(envs.map((e) => send(O, e)));
    expect(res.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(res.filter((r) => r.reason === "insufficient_available")).toHaveLength(3);
    const { data } = await admin().from("stock_reservations").select("qty").eq("variant_id", variantId).eq("status", "active");
    expect(data!.reduce((s, r) => s + Number(r.qty), 0)).toBe(6);
  });

  it("a reservation and a write-off racing for the same units: never both", async () => {
    const { loc, variantId } = await setup("RX", "5");
    const e1 = await envelope(O, "reservation.create", create(variantId, loc, "5"));
    const e2 = await envelope(O, "stock.out", { documentId: id(), reason: "own use", lines: [{ variantId, locationId: loc, qty: "1" }] });
    const [r1, r2] = await Promise.all([send(O, e1), send(O, e2)]);
    expect([r1.status, r2.status].sort()).toEqual(["applied", "conflict"]);
    const phys = await balance(O, variantId, loc);
    const { data } = await admin().from("stock_reservations").select("qty").eq("variant_id", variantId).eq("status", "active");
    expect(data!.reduce((s, r) => s + Number(r.qty), 0)).toBeLessThanOrEqual(phys);
  });

  it("only the primary device may reserve; staff without stock.reserve are held for review", async () => {
    const { loc, variantId } = await setup("RP");
    const second = await registerDevice(O.owner.client, O.shopId, "Second laptop");
    const r = await op(O, "reservation.create", create(variantId, loc, "1"), { device: second });
    expect(r).toMatchObject({ status: "conflict", reason: "not_primary_device" });
    const inv = await addStaff(O, "inventory", "resv-inv");
    const q = await op(O, "reservation.create", create(variantId, loc, "1"), { actor: inv.id });
    expect(q).toMatchObject({ status: "quarantined", reason: "permission_denied" });
    const sales = await addStaff(O, "sales", "resv-sales");
    expect((await op(O, "reservation.create", create(variantId, loc, "1"), { actor: sales.id })).status).toBe("applied");
  });
});

describe("reservations: update, release, cancel, expiry", () => {
  it("update checks free stock excluding itself; release is partial or full; cancel needs a reason", async () => {
    const { loc, variantId } = await setup("RU", "10");
    const other = await location(O, "RU2");
    const a = create(variantId, loc, "4");
    await op(O, "reservation.create", a);
    expect((await op(O, "reservation.update", { reservationId: a.reservationId, qty: "10" })).status).toBe("applied");
    expect((await op(O, "reservation.update", { reservationId: a.reservationId, qty: "11" })).reason).toBe("insufficient_available");
    expect((await op(O, "reservation.update", { reservationId: a.reservationId, locationId: other })).reason).toBe("insufficient_available");
    expect((await op(O, "reservation.update", { reservationId: a.reservationId, qty: "5", reference: "PHONE ORDER" })).status).toBe("applied");
    expect((await op(O, "reservation.release", { reservationId: a.reservationId, qty: "6" })).reason).toBe("reservation_qty");
    expect((await op(O, "reservation.release", { reservationId: a.reservationId, qty: "2", reason: "took fewer" })).status).toBe("applied");
    let row = await reservation(a.reservationId);
    expect([row.status, Number(row.qty), Number(row.released_qty), row.reference]).toEqual(["active", 3, 2, "PHONE ORDER"]);
    expect((await op(O, "reservation.release", { reservationId: a.reservationId })).status).toBe("applied");
    row = await reservation(a.reservationId);
    expect([row.status, Number(row.qty), Number(row.released_qty)]).toEqual(["released", 0, 5]);
    expect((await op(O, "reservation.release", { reservationId: a.reservationId })).reason).toBe("reservation_not_active");

    const b = create(variantId, loc, "2");
    await op(O, "reservation.create", b);
    expect((await op(O, "reservation.cancel", { reservationId: b.reservationId })).status).toBe("rejected");
    expect((await op(O, "reservation.cancel", { reservationId: b.reservationId, reason: "Customer cancelled" })).status).toBe("applied");
    row = await reservation(b.reservationId);
    expect(row).toMatchObject({ status: "cancelled", close_reason: "Customer cancelled", closed_by: O.owner.id });
    expect((await op(O, "reservation.update", { reservationId: b.reservationId, qty: "1" })).reason).toBe("reservation_not_active");
    expect((await events(a.reservationId)).map((e) => e.event)).toEqual(["created", "updated", "updated", "released", "released"]);
    expect((await events(b.reservationId)).map((e) => e.event)).toEqual(["created", "cancelled"]);
    // all 10 are free again
    expect((await op(O, "reservation.create", create(variantId, loc, "10"))).status).toBe("applied");
  });

  it("expiry frees stock at once; the next operation records it; a reservation that arrives expired holds nothing", async () => {
    const { loc, variantId } = await setup("RE", "5");
    const a = create(variantId, loc, "5", { expiresAt: new Date(Date.now() + 2500).toISOString() });
    expect((await op(O, "reservation.create", a)).status).toBe("applied");
    expect((await op(O, "reservation.create", create(variantId, loc, "1"))).reason).toBe("insufficient_available");
    await new Promise((r) => setTimeout(r, 3000));
    const b = create(variantId, loc, "5");
    expect((await op(O, "reservation.create", b)).status).toBe("applied");     // expired one no longer counts
    const row = await reservation(a.reservationId);
    expect(row.status).toBe("expired");
    expect((await events(a.reservationId)).map((e) => e.event)).toEqual(["created", "expired"]);
    expect((await op(O, "reservation.update", { reservationId: a.reservationId, qty: "1" })).reason).toBe("reservation_not_active");

    // made offline two hours ago with a one-hour expiry, synced now
    const env = await envelope(O, "reservation.create", create(variantId, loc, "5", { expiresAt: new Date(Date.now() - 3600_000).toISOString() }));
    env.occurredAt = new Date(Date.now() - 7200_000).toISOString();
    const late = await send(O, env);
    expect(late.status).toBe("applied_with_issue");
    expect(late.issues!.map((i) => i.code)).toContain("reservation_expired_on_arrival");
    expect((await reservation(env.payload.reservationId as string)).status).toBe("expired");
  });
});

describe("reservations: other stock movements and sales", () => {
  it("transfers and write-offs cannot take reserved stock; counts and approved adjustments still record facts", async () => {
    const { loc, variantId } = await setup("RG", "10");
    const to = await location(O, "RG2");
    await op(O, "reservation.create", create(variantId, loc, "8"));
    const t = await op(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: loc, toLocationId: to, qty: "3" }] });
    expect(t).toMatchObject({ status: "conflict", reason: "reserved_stock" });
    expect(t.serverView).toMatchObject({ reserved: 8, movable: 2 });
    expect((await op(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: loc, toLocationId: to, qty: "2" }] })).status).toBe("applied");
    expect((await op(O, "stock.out", { documentId: id(), reason: "own use", lines: [{ variantId, locationId: loc, qty: "1" }] })).reason).toBe("reserved_stock");
    expect((await op(O, "stock.adjust", { documentId: id(), reason: "Found broken", lines: [{ variantId, locationId: loc, delta: "-1" }] })).status).toBe("applied");
    expect(await balance(O, variantId, loc)).toBe(7);    // the gap (8 reserved, 7 physical) is visible, not hidden
  });

  it("a sale fulfils its reservation; another sale using reserved stock is preserved and flagged", async () => {
    const { loc, variantId } = await setup("RS", "5");
    const a = create(variantId, loc, "3");
    await op(O, "reservation.create", a);
    const fulfil = salePayload([{ variantId, locationId: loc, qty: "2", price: "50.00", reservationId: a.reservationId }]);
    expect((await op(O, "sale.complete", fulfil)).status).toBe("applied");
    let row = await reservation(a.reservationId);
    expect([row.status, Number(row.qty), Number(row.fulfilled_qty)]).toEqual(["active", 1, 2]);
    expect((await events(a.reservationId)).at(-1)).toMatchObject({ event: "fulfilled", sale_id: fulfil.saleId });
    // 3 physical left, 1 reserved: a walk-in sale of 3 eats the reserved unit
    const walkIn = salePayload([{ variantId, locationId: loc, qty: "3", price: "50.00" }]);
    const r = await op(O, "sale.complete", walkIn);
    expect(r.status).toBe("applied_with_issue");
    expect(r.issues!.find((i) => i.code === "reserved_stock_used")).toMatchObject({ reserved: 1, onHand: 0, short: 1 });
    const { data: sale } = await admin().from("sales").select("grand_total,issues").eq("id", walkIn.saleId).single();
    expect(Number(sale!.grand_total)).toBe(150);
    expect((sale!.issues as { code: string }[]).map((i) => i.code)).toContain("reserved_stock_used");
    expect(await balance(O, variantId, loc)).toBe(0);
    row = await reservation(a.reservationId);
    expect(row.status).toBe("active");                     // still owed to the customer; shown as short
  });

  it("an offline sale made before expiry still fulfils the reservation when it syncs after expiry", async () => {
    const { loc, variantId } = await setup("RO", "2");
    const a = create(variantId, loc, "2", { expiresAt: new Date(Date.now() + 2000).toISOString() });
    await op(O, "reservation.create", a);
    const env = await envelope(O, "sale.complete", salePayload([{ variantId, locationId: loc, qty: "2", price: "50.00", reservationId: a.reservationId }]));
    await new Promise((r) => setTimeout(r, 2500));
    const r = await send(O, env);
    expect(r.status).toBe("applied");
    const row = await reservation(a.reservationId);
    expect([row.status, Number(row.fulfilled_qty)]).toEqual(["fulfilled", 2]);
  });

  it("a sale naming a closed reservation is still recorded, with an issue", async () => {
    const { loc, variantId } = await setup("RN", "2");
    const a = create(variantId, loc, "1");
    await op(O, "reservation.create", a);
    await op(O, "reservation.cancel", { reservationId: a.reservationId, reason: "Changed mind" });
    const r = await op(O, "sale.complete", salePayload([{ variantId, locationId: loc, qty: "1", price: "50.00", reservationId: a.reservationId }]));
    expect(r.status).toBe("applied_with_issue");
    expect(r.issues!.map((i) => i.code)).toContain("reservation_not_active");
    expect(await balance(O, variantId, loc)).toBe(1);
  });
});

describe("reservations: security and audit", () => {
  it("other organizations cannot read them; nobody writes them directly; the trail is append-only and audited", async () => {
    const { loc, variantId } = await setup("RZ");
    const a = create(variantId, loc, "1");
    expect((await op(O, "reservation.create", a)).status).toBe("applied");
    const outsider = await newUser("resv-outsider");
    const { data: seen } = await outsider.client.from("stock_reservations").select("id").eq("id", a.reservationId);
    expect(seen).toEqual([]);
    const { data: mine } = await O.owner.client.from("stock_reservations").select("id").eq("id", a.reservationId);
    expect(mine).toHaveLength(1);
    const ins = await O.owner.client.from("stock_reservations").insert({ id: id(), organization_id: O.orgId, shop_id: O.shopId,
      variant_id: variantId, location_id: loc, qty: 1, original_qty: 1, reference: "x", expires_at: inHours(1), occurred_at: new Date().toISOString() });
    expect(ins.error).not.toBeNull();
    const upd = await O.owner.client.from("stock_reservations").update({ qty: 100 }).eq("id", a.reservationId).select();
    expect(upd.data ?? []).toEqual([]);
    expect(Number((await reservation(a.reservationId)).qty)).toBe(1);
    const { error: evErr } = await admin().from("stock_reservation_events").update({ qty: 5 }).eq("reservation_id", a.reservationId);
    expect(evErr).not.toBeNull();
    const { data: ops } = await admin().from("sync_operations").select("op_id").eq("type", "reservation.create").contains("payload", { reservationId: a.reservationId });
    const { data: logs } = await admin().from("audit_logs").select("action,actor_user_id,device_id").eq("op_id", ops![0].op_id);
    expect(logs).toEqual([{ action: "op.applied", actor_user_id: O.owner.id, device_id: O.device.id }]);
    const { error: anonErr, data: anonData } = await anon().from("stock_reservations").select("id").limit(1);
    expect(anonErr !== null || (anonData ?? []).length === 0).toBe(true);
  });

  it("pull delivers reservations and their trail to the device", async () => {
    const { loc, variantId } = await setup("RL");
    const a = create(variantId, loc, "1");
    const r = await op(O, "reservation.create", a);
    const { data } = await O.device.client.rpc("sync_pull", { p_device: O.device.id, p_secret: O.device.secret, p_cursor: Number(r.serverSeq) - 1, p_limit: 50 });
    const ents = (data as { changes: { e: string; id: string }[] }).changes.map((c) => c.e);
    expect(ents).toEqual(expect.arrayContaining(["stock_reservations", "stock_reservation_events"]));
  });

  it("existing organizations' system roles gained stock.reserve", async () => {
    const { data } = await admin().from("role_permissions").select("permission_code,roles!inner(code)")
      .eq("organization_id", O.orgId).eq("permission_code", "stock.reserve");
    expect((data as unknown as { roles: { code: string } }[]).map((r) => r.roles.code).sort()).toEqual(["admin", "manager", "owner", "sales"]);
  });
});
