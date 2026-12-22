"use client";
import { businessDate } from "@/lib/dates";
import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { project, type StockCell } from "@/offline/projection";
import type { Row, ShopDB } from "@/offline/db";
import { fromUnits, toUnits } from "@/lib/money";
import { NO_BATCH } from "./batches";
import { availability, reservedIndex, type Reservation } from "./reservations";

/** Local live queries over Dexie. Screens never read business data from the server. */

export interface Loc extends Row { code: string; name: string; parent_id: string | null; kind: string; holds_stock: boolean;
  archived_at: string | null; shop_id: string; capacity: string | null; sort_order: number; type_id: string | null; description?: string | null }
export interface LocInfo { loc: Loc; codes: string[]; names: string[]; label: string; depth: number }

export function buildLocationIndex(locs: Loc[]) {
  const byId = new Map(locs.map((l) => [l.id, l]));
  const info = new Map<string, LocInfo>();
  const walk = (l: Loc): LocInfo => {
    const cached = info.get(l.id);
    if (cached) return cached;
    const chain: Loc[] = [];
    let cur: Loc | undefined = l;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) { seen.add(cur.id); chain.unshift(cur); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined; }
    const r = { loc: l, codes: chain.map((c) => c.code), names: chain.map((c) => c.name), label: chain.map((c) => c.code).join(" · "), depth: chain.length - 1 };
    info.set(l.id, r);
    return r;
  };
  locs.forEach(walk);
  const children = new Map<string | null, Loc[]>();
  for (const l of locs) {
    const k = l.parent_id ?? null;
    children.set(k, [...(children.get(k) ?? []), l]);
  }
  for (const v of children.values()) v.sort((a, b) => a.sort_order - b.sort_order || a.code.localeCompare(b.code));
  /** all descendant ids including self */
  const subtree = (id: string): string[] => [id, ...(children.get(id) ?? []).flatMap((c) => subtree(c.id))];
  return { byId, info, children, subtree };
}

export function useLocations() {
  const { db, device } = useApp();
  const locs = useLiveQuery(async () => (db ? ((await db.entity("locations").toArray()) as Loc[]).filter((l) => l.shop_id === device?.shopId) : []),
    [db, device?.shopId]);
  return useMemo(() => ({ loading: !locs, list: locs ?? [], ...buildLocationIndex(locs ?? []) }), [locs]);
}

export interface Variant extends Row { product_id: string; is_default: boolean; name: string | null; sku: string; selling_price: string | number;
  mrp: string | number | null; price_includes_tax: boolean; archived_at: string | null; attributes: Record<string, string> }
export interface Product extends Row { name: string; category_id: string | null; brand_id: string | null; unit_id: string | null;
  tax_category_id: string | null; hsn_code: string | null; track_batch: boolean; track_expiry: boolean; archived_at: string | null;
  description: string | null; image_path: string | null }
export interface CatalogItem { variant: Variant; product: Product; label: string; barcodes: string[] }

export function variantLabel(p: Product | undefined, v: Variant | undefined) {
  if (!p) return "Unknown product";
  return v && !v.is_default && v.name ? `${p.name} — ${v.name}` : p.name;
}

export function useCatalog() {
  const { db } = useApp();
  const data = useLiveQuery(async () => {
    if (!db) return null;
    const [products, variants, barcodes] = await Promise.all([db.entity("products").toArray(), db.entity("product_variants").toArray(),
      db.entity("product_barcodes").toArray()]);
    return { products: products as Product[], variants: variants as Variant[], barcodes };
  }, [db]);
  return useMemo(() => {
    const products = new Map((data?.products ?? []).map((p) => [p.id, p]));
    const bcBy = new Map<string, string[]>();
    const byBarcode = new Map<string, string>();
    for (const b of data?.barcodes ?? []) {
      bcBy.set(b.variant_id as string, [...(bcBy.get(b.variant_id as string) ?? []), b.barcode as string]);
      byBarcode.set(String(b.barcode).toLowerCase(), b.variant_id as string);
    }
    const items: CatalogItem[] = (data?.variants ?? []).map((v) => {
      const p = products.get(v.product_id)!;
      return { variant: v, product: p, label: variantLabel(p, v), barcodes: bcBy.get(v.id) ?? [] };
    }).filter((i) => i.product);
    const byVariant = new Map(items.map((i) => [i.variant.id, i]));
    const bySku = new Map(items.map((i) => [i.variant.sku.toLowerCase(), i.variant.id]));
    /** exact barcode/SKU match first (scanner), then name words */
    const search = (q: string, opts: { includeArchived?: boolean; limit?: number } = {}): CatalogItem[] => {
      const s = q.trim().toLowerCase();
      if (!s) return [];
      const exact = byBarcode.get(s) ?? bySku.get(s);
      if (exact) { const it = byVariant.get(exact); if (it) return [it]; }
      const words = s.split(/\s+/);
      return items.filter((i) => (opts.includeArchived || (!i.variant.archived_at && !i.product.archived_at))
        && words.every((w) => i.label.toLowerCase().includes(w) || i.variant.sku.toLowerCase().includes(w) || i.barcodes.some((b) => b.toLowerCase().includes(w))))
        .slice(0, opts.limit ?? 30);
    };
    const exactCode = (code: string) => { const id = byBarcode.get(code.trim().toLowerCase()) ?? bySku.get(code.trim().toLowerCase()); return id ? byVariant.get(id) : undefined; };
    return { loading: !data, products, items, byVariant, search, exactCode, barcodes: data?.barcodes ?? [] };
  }, [data]);
}

/** Live stock projection: confirmed balances plus unconfirmed effects. */
export function useStock() {
  const { db } = useApp();
  const data = useLiveQuery(async () => db ? { b: await db.entity("inventory_balances").toArray(), e: await db.effects.toArray() } : null, [db]);
  return useMemo(() => {
    const cells = data ? project(data.b, data.e) : new Map<string, StockCell>();
    const list = [...cells.values()];
    const byVariant = new Map<string, StockCell[]>();
    const byLocation = new Map<string, StockCell[]>();
    for (const c of list) {
      if (c.shown === "0.000" && c.confirmed === "0.000") continue;
      byVariant.set(c.variantId, [...(byVariant.get(c.variantId) ?? []), c]);
      byLocation.set(c.locationId, [...(byLocation.get(c.locationId) ?? []), c]);
    }
    const sum = (cs: StockCell[] | undefined, pred: (c: StockCell) => boolean = () => true) =>
      fromUnits((cs ?? []).filter(pred).reduce((t, c) => t + toUnits(c.shown), 0n), 3);
    return { loading: !data, cells, list, byVariant, byLocation, sum,
      qty: (variantId: string, locationId: string, condition = "sellable", batchId: string | null = null) =>
        sum(byVariant.get(variantId), (c) => c.locationId === locationId && c.condition === condition && (batchId === null || (c.batchId ?? NO_BATCH) === batchId)) };
  }, [data]);
}

export function useDiscrepancies() {
  const { db } = useApp();
  return useLiveQuery(async () => (db ? (await db.entity("stock_discrepancies").toArray()).filter((d) => d.status === "open" || d.status === "partly_resolved") : []), [db]) ?? [];
}

export function useRows<T extends Row = Row>(entity: string, deps: unknown[] = []): T[] | undefined {
  const { db } = useApp();
  return useLiveQuery(async () => (db ? ((await db.entity(entity).toArray()) as T[]) : []), [db, entity, ...deps]);
}

export function useRow<T extends Row = Row>(entity: string, id: string | null | undefined): T | undefined | null {
  const { db } = useApp();
  return useLiveQuery(async () => (db && id ? ((await db.entity(entity).get(id)) as T | undefined) ?? null : null), [db, entity, id]);
}

export function useShopInfo() {
  const { db, device } = useApp();
  return useLiveQuery(async () => {
    if (!db || !device) return null;
    const shop = await db.entity("shops").get(device.shopId);
    const tax = (await db.entity("shop_tax_profiles").where("shop_id").equals(device.shopId).first()) ?? null;
    const org = await db.entity("organizations").get(device.organizationId);
    return { shop, tax, org };
  }, [db, device?.shopId]);
}

/** Tax rate for a product on a date, from local tax data. Charged only when registration is 'regular' (D18). */
export async function taxRateFor(db: ShopDB, product: Product | undefined, registration: string | undefined, on = new Date()): Promise<string> {
  if (registration !== "regular" || !product?.tax_category_id) return "0";
  const day = businessDate(on);          // the server uses the date in India too
  const rates = (await db.entity("tax_rates").where("tax_category_id").equals(product.tax_category_id).toArray())
    .filter((r) => (r.valid_from as string) <= day && (!r.valid_to || (r.valid_to as string) >= day))
    .sort((a, b) => String(b.valid_from).localeCompare(String(a.valid_from)));
  return rates[0] ? String(rates[0].rate) : "0";
}

export function useProfiles() {
  const rows = useRows("profiles");
  return useMemo(() => new Map((rows ?? []).map((p) => [p.id, (p.full_name as string) ?? (p.email as string)])), [rows]);
}

/** Customer balance from local rows: credit sales − credit refunds − payments received (mirrors app.customer_due). */
export function useCustomerDues() {
  const sales = useRows("sales"), pays = useRows("customer_payments"), salePays = useRows("sale_payments");
  return useMemo(() => {
    const due = new Map<string, bigint>();
    const saleCustomer = new Map((sales ?? []).map((s) => [s.id, s.customer_id as string | null]));
    for (const s of sales ?? []) if (s.customer_id) due.set(s.customer_id as string, (due.get(s.customer_id as string) ?? 0n) + toUnits(String(s.credit_total ?? 0)));
    for (const p of salePays ?? []) if (p.kind === "refund" && p.method === "credit") {
      const c = saleCustomer.get(p.sale_id as string);
      if (c) due.set(c, (due.get(c) ?? 0n) - toUnits(String(p.amount)));
    }
    for (const p of pays ?? []) due.set(p.customer_id as string, (due.get(p.customer_id as string) ?? 0n) - toUnits(String(p.amount)));
    return new Map([...due].map(([k, v]) => [k, fromUnits(v)]));
  }, [sales, pays, salePays]);
}

/** Next number of a local series (purchase orders): allocated in its own durable transaction; gaps are allowed. */
export async function nextLocalNumber(db: ShopDB, key: string) {
  return db.transaction("rw", db.meta, async () => {
    const cur = ((await db.meta.get(key))?.value as number | undefined) ?? 0;
    await db.meta.put({ key, value: cur + 1 });
    return cur + 1;
  });
}

/** Re-renders every 30 seconds so time-based states (reservation expiry) update on screen. */
export function useClock(ms = 30_000) {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setT(Date.now()), ms); return () => clearInterval(h); }, [ms]);
  return t;
}

/** Local reservations with physical / reserved / available per location and product (D33). */
export function useReservations() {
  const rows = useRows<Reservation>("stock_reservations");
  const stock = useStock();
  const clock = useClock();
  return useMemo(() => {
    const list = rows ?? [];
    const idx = reservedIndex(list, clock);
    const reservedAt = (variantId: string, locationId: string) => idx.get(`${locationId}|${variantId}`) ?? 0n;
    const reservedTotal = (variantId: string) => [...idx].filter(([k]) => k.endsWith(`|${variantId}`)).reduce((t, [, v]) => t + v, 0n);
    /** at one location, sellable condition */
    const at = (variantId: string, locationId: string) => availability(stock.qty(variantId, locationId), reservedAt(variantId, locationId));
    return { loading: !rows || stock.loading, list, now: clock, reservedAt, reservedTotal, at, stock };
  }, [rows, stock, clock]);
}
