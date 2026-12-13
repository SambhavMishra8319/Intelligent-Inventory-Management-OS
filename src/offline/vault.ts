import { COST_ENTITIES, type ShopDB, type VaultRecord } from "./db";
import { b64, decryptJson, deriveAesKey, encryptJson, PBKDF2_ITERATIONS, randomBytes, unb64 } from "./crypto";

/**
 * Cost vault (D7, OFFLINE_FIRST_DESIGN section 10). A random AES-GCM data key encrypts every cost record.
 * The data key is wrapped for each cost user with a key derived from their passphrase (not the PIN).
 * The unwrapped key lives in memory only and is cleared on lock, user switch or inactivity.
 */
let dataKey: CryptoKey | null = null;
let unlockedBy: string | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
export const onVaultChange = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };

export const vaultUnlocked = () => dataKey !== null;
export const vaultUser = () => unlockedBy;
export const vaultKey = () => dataKey;

export function lockVault() { dataKey = null; unlockedBy = null; notify(); }

export async function vaultExists(db: ShopDB) { return (await db.vault_keys.count()) > 0; }
export async function hasVaultAccess(db: ShopDB, userId: string) { return !!(await db.vault_keys.get(userId)); }

export function validPassphrase(p: string) { return p.length >= 10; }

async function wrapFor(userId: string, passphrase: string, key: CryptoKey) {
  const salt = randomBytes(16);
  const kek = await deriveAesKey(passphrase, salt);
  const iv = randomBytes(12);
  const wrapped = await crypto.subtle.wrapKey("raw", key, kek, { name: "AES-GCM", iv: iv as BufferSource });
  return { userId, salt: b64(salt), iv: b64(iv), wrapped: b64(wrapped), iterations: PBKDF2_ITERATIONS };
}

/** Creates the vault (first cost user) or, when unlocked, adds another cost user. */
export async function createOrJoinVault(db: ShopDB, userId: string, passphrase: string) {
  if (!validPassphrase(passphrase)) throw new Error("The passphrase must be at least 10 characters.");
  let key = dataKey;
  if (!key) {
    if (await vaultExists(db)) throw new Error("Unlock the cost vault with an existing passphrase first, then add this user.");
    key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  }
  await db.vault_keys.put(await wrapFor(userId, passphrase, key));
  dataKey = key; unlockedBy = userId; notify();
}

export async function unlockVault(db: ShopDB, userId: string, passphrase: string): Promise<boolean> {
  const k = await db.vault_keys.get(userId);
  if (!k) return false;
  try {
    const kek = await deriveAesKey(passphrase, unb64(k.salt), k.iterations);
    dataKey = await crypto.subtle.unwrapKey("raw", unb64(k.wrapped) as BufferSource, kek, { name: "AES-GCM", iv: unb64(k.iv) as BufferSource },
      { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    unlockedBy = userId; notify();
    return true;
  } catch {
    return false;
  }
}

/** Forgotten passphrase: drop the vault. Synced cost downloads again; unsynced cost operations cannot be decrypted. */
export async function resetVault(db: ShopDB) {
  await db.transaction("rw", db.vault_keys, db.cost_vault, db.meta, async () => {
    await db.vault_keys.clear();
    await db.cost_vault.clear();
    await db.meta.put({ key: "costCursor", value: 0 });
  });
  lockVault();
}

export async function putCostRows(db: ShopDB, entity: string, rows: { id: string }[], deletes: string[] = []) {
  if (!dataKey) throw new Error("Cost vault is locked");
  if (!(COST_ENTITIES as readonly string[]).includes(entity)) throw new Error("Not a cost entity: " + entity);
  const recs: VaultRecord[] = [];
  for (const r of rows) recs.push({ id: `${entity}:${r.id}`, entity, ...(await encryptJson(dataKey, r)) });
  return { recs, deleteIds: deletes.map((d) => `${entity}:${d}`) };
}

export async function readCosts<T = Record<string, unknown>>(db: ShopDB, entity: string): Promise<T[]> {
  if (!dataKey) return [];
  const recs = await db.cost_vault.where("entity").equals(entity).toArray();
  const out: T[] = [];
  for (const r of recs) out.push(await decryptJson<T>(dataKey, r));
  return out;
}

export async function encryptPayload(payload: unknown) {
  if (!dataKey) throw new Error("Unlock the cost vault to enter cost.");
  return encryptJson(dataKey, payload);
}
export async function decryptPayload<T>(c: { iv: string; data: string }): Promise<T> {
  if (!dataKey) throw new Error("Cost vault is locked");
  return decryptJson<T>(dataKey, c);
}
