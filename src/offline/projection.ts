import { balanceKey, type EffectRow, type Row, type ShopDB } from "./db";
import { fromUnits, toUnits } from "@/lib/money";

/**
 * shown quantity = confirmed balance + unconfirmed effects, never below zero (OFFLINE_FIRST_DESIGN section 4).
 * An effect is already contained in a confirmed balance row when its operation's serverSeq <= the row's change_seq.
 */
export interface StockCell {
  key: string;
  locationId: string;
  variantId: string;
  batchId: string | null;
  condition: string;
  confirmed: string;
  pending: string;
  shown: string;
}

export function project(balances: Row[], effects: EffectRow[]): Map<string, StockCell> {
  const out = new Map<string, StockCell & { _c: bigint; _p: bigint; _seq: number }>();
  for (const b of balances) {
    const k = balanceKey(b.location_id as string, b.variant_id as string, (b.batch_id as string) ?? null, b.condition as string);
    out.set(k, { key: k, locationId: b.location_id as string, variantId: b.variant_id as string,
      batchId: (b.batch_id as string) ?? null, condition: b.condition as string, confirmed: "0", pending: "0", shown: "0",
      _c: toUnits(String(b.qty)), _p: 0n, _seq: Number(b.change_seq ?? 0) });
  }
  for (const e of effects) {
    if (!e.active) continue;
    let c = out.get(e.key);
    if (!c) {
      c = { key: e.key, locationId: e.locationId, variantId: e.variantId, batchId: e.batchId, condition: e.condition,
        confirmed: "0", pending: "0", shown: "0", _c: 0n, _p: 0n, _seq: 0 };
      out.set(e.key, c);
    }
    if (e.serverSeq !== null && e.serverSeq <= c._seq) continue;
    c._p += toUnits(e.delta);
  }
  const res = new Map<string, StockCell>();
  for (const [k, c] of out) {
    const shown = c._c + c._p;
    res.set(k, { key: c.key, locationId: c.locationId, variantId: c.variantId, batchId: c.batchId, condition: c.condition,
      confirmed: fromUnits(c._c, 3), pending: fromUnits(c._p, 3), shown: fromUnits(shown < 0n ? 0n : shown, 3) });
  }
  return res;
}

export async function loadProjection(db: ShopDB, filter?: { variantId?: string; locationId?: string }) {
  let balances: Row[], effects: EffectRow[];
  if (filter?.variantId) {
    balances = await db.entity("inventory_balances").where("variant_id").equals(filter.variantId).toArray();
    effects = await db.effects.where("variantId").equals(filter.variantId).toArray();
  } else if (filter?.locationId) {
    balances = await db.entity("inventory_balances").where("location_id").equals(filter.locationId).toArray();
    effects = await db.effects.where("locationId").equals(filter.locationId).toArray();
  } else {
    balances = await db.entity("inventory_balances").toArray();
    effects = await db.effects.toArray();
  }
  return project(balances, effects);
}

/** Sum of shown quantities for one variant (optionally one condition / sellable storage only). */
export function totalFor(cells: Iterable<StockCell>, variantId: string, opts: { condition?: string; locationIds?: Set<string> } = {}) {
  let t = 0n;
  for (const c of cells) {
    if (c.variantId !== variantId) continue;
    if (opts.condition && c.condition !== opts.condition) continue;
    if (opts.locationIds && !opts.locationIds.has(c.locationId)) continue;
    t += toUnits(c.shown);
  }
  return fromUnits(t, 3);
}

/** Drops effects already reflected in pulled balances (cursor has passed their serverSeq). */
export async function pruneEffects(db: ShopDB, cursor: number) {
  return db.effects.filter((e) => e.serverSeq !== null && e.serverSeq <= cursor).delete();
}
