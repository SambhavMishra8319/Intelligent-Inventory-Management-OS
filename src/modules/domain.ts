/** Pure business logic shared by screens and tests (no I/O). */
import { cmp, fromUnits, toUnits } from "@/lib/money";

export type AlertKind = "out_of_stock" | "low_stock" | "expiring" | "expired" | "discrepancy" | "over_max";
export interface Alert { kind: AlertKind; variantId: string; severity: "critical" | "low"; message: string; qty?: string; suggest?: string; batchId?: string; days?: number }

export interface AlertInput {
  variants: { id: string; label: string; archived: boolean }[];
  available: Map<string, string>;                         // sellable in storage, by variant
  settings: Map<string, { min_stock: string | number; max_stock: string | number | null; reorder_qty: string | number }>;
  batches: { id: string; variant_id: string; batch_no: string; expiry_date: string | null }[];
  batchQty: Map<string, string>;                          // on hand by batch
  discrepancies: { variant_id: string; qty_short: string | number; qty_resolved: string | number; detected_at: string }[];
  today: string;                                          // YYYY-MM-DD in shop time zone
  expiryWarnDays?: number;
}

const days = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400_000);

/** Threshold, expiry and discrepancy alerts computed on the device so they work offline (Phase 4). */
export function computeAlerts(i: AlertInput): Alert[] {
  const out: Alert[] = [];
  const warn = i.expiryWarnDays ?? 30;
  for (const v of i.variants) {
    if (v.archived) continue;
    const s = i.settings.get(v.id);
    const avail = i.available.get(v.id) ?? "0";
    const min = String(s?.min_stock ?? 0);
    if (s && (cmp(min, 0) > 0 || toUnits(avail) === 0n)) {
      if (toUnits(avail) <= 0n) {
        out.push({ kind: "out_of_stock", variantId: v.id, severity: "critical", qty: avail, message: `${v.label} is out of stock`,
          suggest: simpleReorder(avail, s) });
      } else if (cmp(avail, min) <= 0) {
        out.push({ kind: "low_stock", variantId: v.id, severity: "low", qty: avail, message: `${v.label}: ${fmt(avail)} left (minimum ${fmt(min)})`,
          suggest: simpleReorder(avail, s) });
      }
    }
    if (s?.max_stock !== null && s?.max_stock !== undefined && cmp(String(s.max_stock), 0) > 0 && cmp(avail, String(s.max_stock)) > 0) {
      out.push({ kind: "over_max", variantId: v.id, severity: "low", qty: avail, message: `${v.label} is above its maximum (${fmt(String(s.max_stock))})` });
    }
  }
  const labels = new Map(i.variants.map((v) => [v.id, v.label]));
  for (const b of i.batches) {
    if (!b.expiry_date) continue;
    const q = i.batchQty.get(b.id) ?? "0";
    if (toUnits(q) <= 0n) continue;
    const d = days(i.today, b.expiry_date);
    const label = labels.get(b.variant_id) ?? "Product";
    if (d < 0) out.push({ kind: "expired", variantId: b.variant_id, batchId: b.id, severity: "critical", qty: q, days: d,
      message: `${label} batch ${b.batch_no} expired ${-d} day(s) ago (${fmt(q)} in stock)` });
    else if (d <= warn) out.push({ kind: "expiring", variantId: b.variant_id, batchId: b.id, severity: d <= 7 ? "critical" : "low", qty: q, days: d,
      message: `${label} batch ${b.batch_no} expires in ${d} day(s)` });
  }
  for (const d of i.discrepancies) {
    const open = fromUnits(toUnits(String(d.qty_short)) - toUnits(String(d.qty_resolved)), 3);
    const age = days(d.detected_at.slice(0, 10), i.today);
    out.push({ kind: "discrepancy", variantId: d.variant_id, severity: "critical", qty: open, days: age,
      message: `${labels.get(d.variant_id) ?? "Product"}: ${fmt(open)} sold without recorded stock (${age} day(s) open)` });
  }
  const order = { critical: 0, low: 1 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

const fmt = (q: string) => fromUnits(toUnits(q), 3).replace(/\.?0+$/, "") || "0";

/** Simple reorder (Phase 4): the configured reorder quantity, or enough to reach maximum. */
export function simpleReorder(available: string, s?: { min_stock: string | number; max_stock: string | number | null; reorder_qty: string | number }): string | undefined {
  if (!s) return undefined;
  if (cmp(String(s.reorder_qty), 0) > 0) return fromUnits(toUnits(String(s.reorder_qty)), 3);
  if (s.max_stock !== null && cmp(String(s.max_stock), available) > 0) return fromUnits(toUnits(String(s.max_stock)) - toUnits(available), 3);
  if (cmp(String(s.min_stock), available) >= 0) return fromUnits(toUnits(String(s.min_stock)) * 2n - toUnits(available), 3);
  return undefined;
}

/**
 * Smart reorder (ROADMAP 5c):
 *   reorder point = max(minimum stock, daily velocity × lead time days)
 *   position      = available + pending on open orders
 *   if position <= reorder point: suggest max(reorder qty, reorder point + velocity × cover days − position)
 * Velocity = units sold net of returns over 30 days, counting only days in stock.
 * With under 14 days of history, use the minimum-stock rule alone.
 */
export interface ReorderInput {
  available: number; pendingOnOrder: number; minStock: number; reorderQty: number; leadTimeDays: number; coverDays: number;
  netSold30: number; daysInStock30: number; historyDays: number;
}
export interface ReorderResult { velocity: number; reorderPoint: number; position: number; suggest: number; rule: "velocity" | "minimum" }

export function smartReorder(i: ReorderInput): ReorderResult {
  const position = i.available + i.pendingOnOrder;
  if (i.historyDays < 14 || i.daysInStock30 <= 0) {
    const rp = i.minStock;
    const suggest = position <= rp && rp > 0 ? Math.max(i.reorderQty, rp - position) : 0;
    return { velocity: 0, reorderPoint: rp, position, suggest: round3(suggest), rule: "minimum" };
  }
  const velocity = Math.max(0, i.netSold30) / i.daysInStock30;
  const reorderPoint = Math.max(i.minStock, velocity * i.leadTimeDays);
  const suggest = position <= reorderPoint ? Math.max(i.reorderQty, reorderPoint + velocity * i.coverDays - position) : 0;
  return { velocity: round3(velocity), reorderPoint: round3(reorderPoint), position, suggest: Math.ceil(suggest), rule: "velocity" };
}
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Days in stock over a window, from a daily closing-quantity series (true when stock > 0 at any point that day). */
export function daysInStock(dailyInStock: boolean[]) { return dailyInStock.filter(Boolean).length; }

/** Next free document number in a device series: counters are local; the server only checks uniqueness. */
export function parseDocNo(no: string) {
  const m = /^([A-Z]{1,3})\/(\d{2}-\d{2})\/(\d{1,9})/.exec(no);
  return m ? { series: m[1], fy: m[2], n: Number(m[3]) } : null;
}
