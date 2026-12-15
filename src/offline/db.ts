import Dexie, { type Table } from "dexie";
import type { OpEnvelope, ApplyResult } from "./envelope";

/**
 * Local database. One per organization per device: smartshop_<orgId>.
 * Entity stores hold the last server-confirmed rows (plus offline-created rows marked with _op).
 * Business data never lives in Cache Storage.
 *
 * Schema versions are append-only: a released version is never edited (OFFLINE_FIRST_DESIGN section 13).
 */

export type Row = { id: string; _op?: string; [k: string]: unknown };

/** Entities pulled from the server (= table names). Indexes beyond the primary key are listed per store. */
export const ENTITY_STORES: Record<string, string> = {
  organizations: "id",
  shops: "id",
  profiles: "id",
  memberships: "id, user_id",
  roles: "id, code",
  role_permissions: "id, role_id",
  user_roles: "id, user_id",
  device_users: "id, user_id",
  location_types: "id",
  locations: "id, parent_id, kind",
  categories: "id, parent_id",
  brands: "id",
  units: "id",
  tax_categories: "id",
  tax_rates: "id, tax_category_id",
  shop_tax_profiles: "id, shop_id",
  products: "id, name, category_id",
  product_variants: "id, product_id, sku",
  product_barcodes: "id, &barcode, variant_id",
  shop_variant_settings: "id, variant_id",
  batches: "id, variant_id, expiry_date",
  stock_documents: "id, occurred_at, type",
  inventory_balances: "id, variant_id, location_id, [location_id+variant_id]",
  stock_discrepancies: "id, variant_id, status",
  stock_counts: "id, location_id",
  suppliers: "id, name",
  purchase_orders: "id, status, supplier_id",
  purchase_order_items: "id, po_id, variant_id",
  goods_receipts: "id, po_id",
  goods_receipt_items: "id, receipt_id",
  purchase_returns: "id, supplier_id",
  purchase_return_items: "id, return_id",
  customers: "id, name, phone",
  sales: "id, occurred_at, customer_id, document_no",
  sale_items: "id, sale_id, variant_id",
  sale_payments: "id, sale_id",
  sales_returns: "id, sale_id",
  sales_return_items: "id, return_id, sale_item_id",
  customer_payments: "id, customer_id",
  document_series: "id",
  expense_categories: "id",
  expenses: "id, expense_date",
  sync_conflicts: "id, op_id, status",
  // schema version 2
  stock_reservations: "id, variant_id, location_id, status, customer_id",
  stock_reservation_events: "id, reservation_id",
  // schema version 3: in-app notifications (D57). Supplier money notifications are cost data: cost_vault only.
  notifications: "id, kind, shop_id",
  notification_states: "id, notification_id, user_id",
  notification_settings: "id, kind, shop_id",
};

/** Entity stores added after version 1, by the schema version that added them. */
const ADDED_IN: Record<string, number> = { stock_reservations: 2, stock_reservation_events: 2,
  notifications: 3, notification_states: 3, notification_settings: 3 };
const storesAt = (v: number) => Object.fromEntries(Object.entries(ENTITY_STORES).filter(([k]) => (ADDED_IN[k] ?? 1) <= v));

/** Cost entities: stored ONLY encrypted, in cost_vault (D7). */
export const COST_ENTITIES = ["variant_costs", "sale_item_costs", "purchase_order_item_costs", "purchase_invoices",
  "purchase_return_costs", "supplier_payments", "supplier_products", "supplier_return_credits", "cost_notifications"] as const;

export type OutboxStatus = "pending" | "syncing" | "synced" | "failed" | "superseded" | "discarded";

export interface OutboxRow {
  seq: number;                    // = deviceSeq, ascending send order
  opId: string;
  type: string;
  status: OutboxStatus;
  envelope: OpEnvelope | null;    // null for cost operations, which are stored encrypted
  cipher?: { iv: string; data: string } | null;
  dependsOn: string[];
  actorUserId: string;
  summary: string;                // plain-language description for the Sync Centre (never contains cost)
  createdAt: string;
  attempts: number;
  nextAttemptAt?: number;
  lastError?: string | null;
  result?: ApplyResult | null;
  serverSeq?: number | null;
  syncedAt?: string | null;
  appVersion: string;
}

export interface EffectRow {
  id?: number;
  opId: string;
  key: string;                    // location|variant|batch|condition
  locationId: string;
  variantId: string;
  batchId: string | null;
  condition: string;
  delta: string;                  // decimal string
  serverSeq: number | null;       // set when the operation is acknowledged
  active: 0 | 1;                  // 0 while the operation is failed (not applied on the server)
}

export interface LocalUser {
  userId: string;
  name: string;
  email: string;
  pinHash: string;
  pinSalt: string;
  iterations: number;
  permissions: string[];
  failedAttempts: number;
  lockedUntil: number;
  enrolledAt: string;
}

export interface VaultRecord { id: string; entity: string; iv: string; data: string }
export interface VaultKey { userId: string; salt: string; iv: string; wrapped: string; iterations: number }
export interface SyncLogRow { id?: number; at: string; kind: string; ok: boolean; detail: string }
export interface UploadRow { id: string; path: string; blob: Blob; contentType: string; status: "pending" | "done" | "failed";
  attempts: number; createdAt: string; productId: string; opId?: string }
export interface MetaRow { key: string; value: unknown }

export const SCHEMA_VERSION = 3;

export class ShopDB extends Dexie {
  outbox!: Table<OutboxRow, number>;
  effects!: Table<EffectRow, number>;
  cost_vault!: Table<VaultRecord, string>;
  vault_keys!: Table<VaultKey, string>;
  local_users!: Table<LocalUser, string>;
  sync_log!: Table<SyncLogRow, number>;
  uploads!: Table<UploadRow, string>;
  meta!: Table<MetaRow, string>;

  constructor(name: string) {
    // strict durability: the commit is on disk before "Saved on this device" is shown
    super(name, { chromeTransactionDurability: "strict" });
    this.version(1).stores({
      ...storesAt(1),
      outbox: "seq, &opId, status, type",
      effects: "++id, opId, key, variantId, locationId",
      cost_vault: "id, entity",
      vault_keys: "userId",
      local_users: "userId",
      sync_log: "++id, at",
      uploads: "id, status",
      meta: "key",
    });
    // Version 2 adds reservation stores. Rows of new stores were skipped by older app versions during pulls, so the
    // next pull starts again from the beginning (a re-download that never touches the outbox, effects or vault).
    this.version(2).stores(Object.fromEntries(Object.entries(ADDED_IN).filter(([, v]) => v === 2).map(([k]) => [k, ENTITY_STORES[k]])))
      .upgrade(async (tx) => {
        const cur = await tx.table("meta").get("cursor");
        if (cur) await tx.table("meta").put({ key: "cursor", value: 0 });
      });
    // Version 3 adds notification stores, and cost_notifications in the vault: both pulls start again (same reason).
    this.version(3).stores(Object.fromEntries(Object.entries(ADDED_IN).filter(([, v]) => v === 3).map(([k]) => [k, ENTITY_STORES[k]])))
      .upgrade(async (tx) => {
        if (await tx.table("meta").get("cursor")) await tx.table("meta").put({ key: "cursor", value: 0 });
        if (await tx.table("meta").get("costCursor")) await tx.table("meta").put({ key: "costCursor", value: 0 });
      });
  }

  entity(name: string): Table<Row, string> {
    return this.table(name) as Table<Row, string>;
  }
}

/** Small database that survives organization switches: which org/device this browser profile belongs to. */
export interface DeviceRecord {
  key: "device";
  deviceId: string;
  secret: string;
  email: string;
  seriesCode: string;
  organizationId: string;
  shopId: string;
  registeredAt: string;
}

export class RegistryDB extends Dexie {
  registry!: Table<DeviceRecord, string>;
  constructor() {
    super("smartshop_registry", { chromeTransactionDurability: "strict" });
    this.version(1).stores({ registry: "key" });
  }
}

let registry: RegistryDB | null = null;
export const registryDb = () => (registry ??= new RegistryDB());

const shopDbs = new Map<string, ShopDB>();
export function shopDb(orgId: string): ShopDB {
  let d = shopDbs.get(orgId);
  if (!d) { d = new ShopDB(`smartshop_${orgId}`); shopDbs.set(orgId, d); }
  return d;
}
export function closeShopDb(orgId: string) {
  shopDbs.get(orgId)?.close();
  shopDbs.delete(orgId);
}

export async function getMeta<T>(db: ShopDB, key: string, fallback: T): Promise<T> {
  const r = await db.meta.get(key);
  return r === undefined ? fallback : (r.value as T);
}
export const setMeta = (db: ShopDB, key: string, value: unknown) => db.meta.put({ key, value });

export const balanceKey = (locationId: string, variantId: string, batchId: string | null | undefined, condition: string) =>
  `${locationId}|${variantId}|${batchId ?? ""}|${condition}`;
