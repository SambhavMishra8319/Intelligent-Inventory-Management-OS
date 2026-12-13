import type { OutboxRow, ShopDB, VaultKey, DeviceRecord } from "./db";
import { b64, decryptBytes, deriveAesKey, encryptBytes, PBKDF2_ITERATIONS, randomBytes, unb64 } from "./crypto";
import { sha256Hex } from "./envelope";

/**
 * Recovery export (SYNC_PROTOCOL section 9): all unsynced operations and pending images, with device id and
 * checksum, encrypted with a passphrase. Cost operations stay encrypted inside with the wrapped vault keys.
 */
export interface RecoveryContent {
  format: "smartshop-recovery";
  version: 1;
  createdAt: string;
  deviceId: string;
  organizationId: string;
  shopId: string;
  seriesCode: string;
  operations: OutboxRow[];
  vaultKeys: VaultKey[];
  uploads: { id: string; path: string; contentType: string; data: string; productId: string }[];
  checksum: string;
}
export interface RecoveryFile { format: "smartshop-recovery-encrypted"; version: 1; salt: string; iterations: number; iv: string; data: string }

export async function buildRecoveryExport(db: ShopDB, device: Pick<DeviceRecord, "deviceId" | "organizationId" | "shopId" | "seriesCode">,
  passphrase: string): Promise<{ file: RecoveryFile; count: number }> {
  if (passphrase.length < 10) throw new Error("Use an export passphrase of at least 10 characters.");
  const operations = await db.outbox.where("status").anyOf("pending", "syncing", "failed").sortBy("seq");
  const ups = await db.uploads.where("status").anyOf("pending", "failed").toArray();
  const uploads = [];
  for (const u of ups) uploads.push({ id: u.id, path: u.path, contentType: u.contentType, productId: u.productId,
    data: b64(new Uint8Array(await u.blob.arrayBuffer())) });
  const body = { format: "smartshop-recovery" as const, version: 1 as const, createdAt: new Date().toISOString(),
    deviceId: device.deviceId, organizationId: device.organizationId, shopId: device.shopId, seriesCode: device.seriesCode,
    operations, vaultKeys: await db.vault_keys.toArray(), uploads };
  const checksum = await sha256Hex(JSON.stringify(body));
  const plain = new TextEncoder().encode(JSON.stringify({ ...body, checksum }));
  const salt = randomBytes(16);
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, ["encrypt", "decrypt"]);
  const enc = await encryptBytes(key, plain);
  return { file: { format: "smartshop-recovery-encrypted", version: 1, salt: b64(salt), iterations: PBKDF2_ITERATIONS, ...enc },
    count: operations.length };
}

export async function readRecoveryExport(file: RecoveryFile, passphrase: string): Promise<RecoveryContent> {
  if (file.format !== "smartshop-recovery-encrypted") throw new Error("This is not a Smart Shop recovery file.");
  const key = await deriveAesKey(passphrase, unb64(file.salt), file.iterations, ["encrypt", "decrypt"]);
  let plain: Uint8Array;
  try { plain = await decryptBytes(key, file); } catch { throw new Error("Wrong passphrase, or the file is damaged."); }
  const content = JSON.parse(new TextDecoder().decode(plain)) as RecoveryContent;
  const { checksum, ...body } = content;
  if ((await sha256Hex(JSON.stringify(body))) !== checksum) throw new Error("Checksum mismatch: the file is damaged.");
  return content;
}

export const exportFileName = (deviceId: string, d = new Date()) =>
  `smartshop-recovery-${deviceId.slice(0, 8)}-${d.toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`;

/**
 * Minimal recovery when the local database cannot be opened by this app version (failed upgrade):
 * reads the outbox with the raw IndexedDB API, without the new schema.
 */
export function rawReadOutbox(dbName: string): Promise<OutboxRow[]> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains("outbox")) { idb.close(); resolve([]); return; }
      const tx = idb.transaction("outbox", "readonly");
      const all = tx.objectStore("outbox").getAll();
      all.onsuccess = () => { idb.close(); resolve((all.result as OutboxRow[]).filter((o) => o.status !== "synced")); };
      all.onerror = () => { idb.close(); reject(all.error); };
    };
  });
}
