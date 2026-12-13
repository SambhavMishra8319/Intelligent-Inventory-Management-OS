"use client";
import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { computeAlerts } from "./domain";
import { useCatalog, useDiscrepancies, useLocations, useStock } from "./data";
import { fromUnits, toUnits } from "@/lib/money";

export function todayIST() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

/** Available = sellable condition in storage locations (OFFLINE_FIRST_DESIGN, DATABASE_SCHEMA section 6). */
export function useAvailable() {
  const stock = useStock();
  const locs = useLocations();
  return useMemo(() => {
    const storage = new Set(locs.list.filter((l) => l.kind === "storage" && !l.archived_at).map((l) => l.id));
    const m = new Map<string, string>();
    for (const c of stock.list) {
      if (c.condition !== "sellable" || !storage.has(c.locationId)) continue;
      m.set(c.variantId, fromUnits(toUnits(m.get(c.variantId) ?? "0") + toUnits(c.shown), 3));
    }
    return { available: m, stock, locs };
  }, [stock, locs]);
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
