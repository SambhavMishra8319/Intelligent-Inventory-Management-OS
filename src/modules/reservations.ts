/**
 * Stock reservations on the device (D33-D36). Physical stock comes from the stock projection; a reservation holds
 * part of it while status is "active" and it has not expired. Available = physical sellable − reserved.
 * The server is the authority: every change is an operation checked again at sync.
 */
import type { CommitInput } from "@/offline/commands";
import type { Row } from "@/offline/db";
import { uuidv7 } from "@/lib/ids";
import { fromUnits, toUnits } from "@/lib/money";

export interface Reservation extends Row {
  variant_id: string; location_id: string; customer_id: string | null; reference: string | null; note: string | null;
  qty: string | number; original_qty: string | number; fulfilled_qty: string | number; released_qty: string | number;
  status: "active" | "fulfilled" | "released" | "cancelled" | "expired"; expires_at: string; created_by: string | null;
  occurred_at: string; closed_at: string | null; close_reason: string | null;
}

/** Holding stock now: active and not expired (expiry does not wait for the server to record it). */
export const isHolding = (r: Pick<Reservation, "status" | "expires_at" | "qty">, now = Date.now()) =>
  r.status === "active" && Date.parse(r.expires_at) > now && toUnits(String(r.qty)) > 0n;

/** What the screens show: expired is derived from the clock when the server has not recorded it yet. */
export function displayStatus(r: Reservation, now = Date.now()): Reservation["status"] {
  return r.status === "active" && Date.parse(r.expires_at) <= now ? "expired" : r.status;
}

/** Reserved quantity per location|variant key. */
export function reservedIndex(rows: Reservation[], now = Date.now()) {
  const m = new Map<string, bigint>();
  for (const r of rows) if (isHolding(r, now)) {
    const k = `${r.location_id}|${r.variant_id}`;
    m.set(k, (m.get(k) ?? 0n) + toUnits(String(r.qty)));
  }
  return m;
}

/** physical, reserved, available (never below zero) and short (reserved beyond physical) */
export function availability(physical: string, reserved: bigint) {
  const p = toUnits(physical);
  const a = p - reserved;
  return { physical: fromUnits(p, 3), reserved: fromUnits(reserved, 3), available: fromUnits(a < 0n ? 0n : a, 3), short: fromUnits(a < 0n ? -a : 0n, 3) };
}

const now = () => new Date().toISOString();

export interface ReservationDraft { variantId: string; locationId: string; qty: string; expiresAt: string; customerId: string | null; reference: string | null; note: string | null }

export function validateDraft(d: ReservationDraft, available: string, nowMs = Date.now()): string | null {
  if (!d.customerId && !d.reference?.trim()) return "Choose a customer or type an order reference.";
  if (toUnits(d.qty) <= 0n) return "Enter a quantity above zero.";
  const exp = Date.parse(d.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return "The expiry must be in the future.";
  if (exp > nowMs + 90 * 86400_000) return "A reservation can last at most 90 days.";
  if (toUnits(d.qty) > toUnits(available)) return `Only ${fromUnits(toUnits(available), 3).replace(/\.?0+$/, "")} is free to reserve here.`;
  return null;
}

export function reservationCreate(actor: string, d: ReservationDraft, label: string): { id: string; input: CommitInput } {
  const id = uuidv7();
  const at = now();
  const reference = d.reference?.trim() || null;
  return { id, input: {
    type: "reservation.create",
    payload: { reservationId: id, variantId: d.variantId, locationId: d.locationId, qty: d.qty, expiresAt: d.expiresAt,
      customerId: d.customerId, reference, note: d.note?.trim() || null },
    summary: `Reserve ${d.qty.replace(/\.?0+$/, "")} × ${label}${reference ? ` (${reference})` : ""}`,
    rows: [{ entity: "stock_reservations", row: { id, variant_id: d.variantId, location_id: d.locationId, customer_id: d.customerId,
      reference, note: d.note?.trim() || null, qty: d.qty, original_qty: d.qty, fulfilled_qty: "0", released_qty: "0", status: "active",
      expires_at: d.expiresAt, created_by: actor, occurred_at: at, closed_at: null, close_reason: null } }],
  } };
}

export function reservationUpdate(r: Reservation, f: Partial<{ qty: string; expiresAt: string; locationId: string; customerId: string | null;
  reference: string | null; note: string | null }>): CommitInput | null {
  const payload: Record<string, unknown> = { reservationId: r.id };
  const row: Reservation = { ...r };
  if (f.qty !== undefined && toUnits(f.qty) !== toUnits(String(r.qty))) {
    payload.qty = f.qty; row.qty = f.qty;
    row.original_qty = fromUnits(toUnits(String(r.original_qty)) + (toUnits(f.qty) > toUnits(String(r.qty)) ? toUnits(f.qty) - toUnits(String(r.qty)) : 0n), 3);
  }
  if (f.expiresAt !== undefined && Date.parse(f.expiresAt) !== Date.parse(r.expires_at)) { payload.expiresAt = f.expiresAt; row.expires_at = f.expiresAt; }
  if (f.locationId !== undefined && f.locationId !== r.location_id) { payload.locationId = f.locationId; row.location_id = f.locationId; }
  if (f.customerId !== undefined && f.customerId !== r.customer_id) { payload.customerId = f.customerId; row.customer_id = f.customerId; }
  const ref = f.reference === undefined ? undefined : f.reference?.trim() || null;
  if (ref !== undefined && ref !== r.reference) { payload.reference = ref; row.reference = ref; }
  const note = f.note === undefined ? undefined : f.note?.trim() || null;
  if (note !== undefined && note !== r.note) { payload.note = note; row.note = note; }
  if (Object.keys(payload).length === 1) return null;
  return { type: "reservation.update", payload, summary: `Change reservation${r.reference ? ` ${r.reference}` : ""}`,
    rows: [{ entity: "stock_reservations", row }] };
}

export function reservationRelease(r: Reservation, qty: string | null, reason: string): CommitInput {
  const held = toUnits(String(r.qty));
  const rel = qty === null ? held : toUnits(qty);
  const left = held - rel;
  return { type: "reservation.release", payload: { reservationId: r.id, ...(qty === null ? {} : { qty }), reason: reason.trim() || null },
    summary: `Release ${fromUnits(rel, 3).replace(/\.?0+$/, "")} from reservation${r.reference ? ` ${r.reference}` : ""}`,
    rows: [{ entity: "stock_reservations", row: { ...r, qty: fromUnits(left, 3), released_qty: fromUnits(toUnits(String(r.released_qty)) + rel, 3),
      status: left === 0n ? "released" : "active", closed_at: left === 0n ? now() : null, close_reason: left === 0n ? reason.trim() || null : null } }] };
}

export function reservationCancel(r: Reservation, reason: string): CommitInput {
  return { type: "reservation.cancel", payload: { reservationId: r.id, reason: reason.trim() },
    summary: `Cancel reservation${r.reference ? ` ${r.reference}` : ""}`,
    rows: [{ entity: "stock_reservations", row: { ...r, status: "cancelled", closed_at: now(), close_reason: reason.trim() } }] };
}

/** Optimistic reservation rows after a sale fulfils them (the server does the same in sale.complete). */
export function fulfilledRows(lines: { reservationId?: string | null; qty: string }[], rows: Reservation[]): Reservation[] {
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  for (const l of lines) {
    const r = l.reservationId ? byId.get(l.reservationId) : undefined;
    if (!r || r.status !== "active") continue;
    const take = toUnits(l.qty) < toUnits(String(r.qty)) ? toUnits(l.qty) : toUnits(String(r.qty));
    const left = toUnits(String(r.qty)) - take;
    r.qty = fromUnits(left, 3);
    r.fulfilled_qty = fromUnits(toUnits(String(r.fulfilled_qty)) + take, 3);
    if (left === 0n) { r.status = "fulfilled"; r.closed_at = now(); }
  }
  return [...byId.values()].filter((r) => lines.some((l) => l.reservationId === r.id));
}

export const STATUS_TONE = { active: "ok", fulfilled: "neutral", released: "neutral", cancelled: "neutral", expired: "low" } as const;
/** <input type="datetime-local"> works in local time without a zone */
export const toLocalInput = (iso: string) => { const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : "");
export const fmtWhen = (iso: string) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
