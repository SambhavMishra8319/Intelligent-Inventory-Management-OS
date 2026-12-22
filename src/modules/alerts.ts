"use client";
import { businessDate } from "@/lib/dates";
import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { computeAlerts } from "./domain";
import { useCatalog, useDiscrepancies, useLocations, useReservations } from "./data";
import { fromUnits, toUnits } from "@/lib/money";

export function todayIST() {
  return businessDate();
}

/**
 * Available = sellable condition in storage locations, minus active reservations there (PRD, DATABASE_SCHEMA section 6).
 * physical = the sellable storage quantity before reservations; reserved = what reservations hold in storage locations.
 */
export function useAvailable() {
  const resv = useReservations();
  const stock = resv.stock;
  const locs = useLocations();
  return useMemo(() => {
    const storage = new Set(locs.list.filter((l) => l.kind === "storage" && !l.archived_at).map((l) => l.id));
    const phys = new Map<string, bigint>();
    for (const c of stock.list) {
      if (c.condition !== "sellable" || !storage.has(c.locationId)) continue;
      phys.set(c.variantId, (phys.get(c.variantId) ?? 0n) + toUnits(c.shown));
    }
    // reservedAt is per location: sum each location once
    const resSum = new Map<string, bigint>();
    const seen = new Set<string>();
    for (const r of resv.list) {
      const k = `${r.location_id}|${r.variant_id}`;
      if (seen.has(k) || !storage.has(r.location_id)) continue;
      seen.add(k);
      resSum.set(r.variant_id, (resSum.get(r.variant_id) ?? 0n) + resv.reservedAt(r.variant_id, r.location_id));
    }
    const m = new Map<string, string>(), physical = new Map<string, string>(), reserved = new Map<string, string>();
    for (const v of new Set([...phys.keys(), ...resSum.keys()])) {
      const p = phys.get(v) ?? 0n, r = resSum.get(v) ?? 0n;
      physical.set(v, fromUnits(p, 3));
      if (r > 0n) reserved.set(v, fromUnits(r, 3));
      m.set(v, fromUnits(p - r < 0n ? 0n : p - r, 3));
    }
    return { available: m, physical, reserved, stock, locs };
  }, [stock, locs, resv]);
}

/** False until everything the alerts are worked out from has been read, so "nothing needs attention" is never a guess. */
export function useAlertsReady() {
  const cat = useCatalog();
  const { stock, locs } = useAvailable();
  return !cat.loading && !stock.loading && !locs.loading;
}

export function useAlerts() {
  const { db, device } = useApp();
  const cat = useCatalog();
  const { available, stock } = useAvailable();
  const disc = useDiscrepancies();
  const extra = useLiveQuery(async () => db ? {
    settings: (await db.entity("shop_variant_settings").toArray()).filter((s) => s.shop_id === device?.shopId),
    batches: await db.entity("batches").toArray(),
  } : null, [db, device?.shopId]);
  return useMemo(() => {
    if (!extra) return [];
    const batchQty = new Map<string, string>();
    for (const c of stock.list) if (c.batchId) batchQty.set(c.batchId, fromUnits(toUnits(batchQty.get(c.batchId) ?? "0") + toUnits(c.shown), 3));
    return computeAlerts({
      variants: cat.items.map((i) => ({ id: i.variant.id, label: i.label, archived: !!(i.variant.archived_at || i.product.archived_at) })),
      available,
      settings: new Map(extra.settings.map((s) => [s.variant_id as string, s as never])),
      batches: extra.batches as never,
      batchQty,
      discrepancies: disc as never,
      today: todayIST(),
    });
  }, [extra, cat.items, available, stock.list, disc]);
}
