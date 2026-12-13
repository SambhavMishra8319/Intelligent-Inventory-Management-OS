import type { LocalUser, ShopDB } from "./db";
import { b64, deriveBitsHex, randomBytes, safeEqual, unb64 } from "./crypto";

/** Offline PIN unlock (OFFLINE_FIRST_DESIGN section 9): slow salted hashes, attempt delays. */
export const PIN_ITERATIONS = 210_000;
export const MAX_FREE_ATTEMPTS = 5;

export function validPin(pin: string) {
  return /^\d{4,8}$/.test(pin) && !/^(\d)\1+$/.test(pin) && !["1234", "12345", "123456", "0123", "4321"].includes(pin);
}

export async function hashPin(pin: string, saltB64: string, iterations = PIN_ITERATIONS) {
  return deriveBitsHex(pin, unb64(saltB64), iterations);
}

export async function setPin(db: ShopDB, user: Omit<LocalUser, "pinHash" | "pinSalt" | "iterations" | "failedAttempts" | "lockedUntil">, pin: string) {
  if (!validPin(pin)) throw new Error("Choose a PIN of 4 to 8 digits that is not a simple sequence.");
  const salt = b64(randomBytes(16));
  const pinHash = await hashPin(pin, salt);
  await db.local_users.put({ ...user, pinHash, pinSalt: salt, iterations: PIN_ITERATIONS, failedAttempts: 0, lockedUntil: 0 });
}

export type UnlockResult = { ok: true; user: LocalUser } | { ok: false; reason: "wrong_pin" | "locked" | "unknown_user"; retryAt?: number };

/** Delay doubles after 5 failures: 30 s, 60 s, 120 s ... capped at 1 hour. */
export function lockoutMs(failed: number) {
  if (failed < MAX_FREE_ATTEMPTS) return 0;
  return Math.min(30_000 * 2 ** (failed - MAX_FREE_ATTEMPTS), 3_600_000);
}

export async function checkPin(db: ShopDB, userId: string, pin: string, now = Date.now()): Promise<UnlockResult> {
  const u = await db.local_users.get(userId);
  if (!u) return { ok: false, reason: "unknown_user" };
  if (u.lockedUntil > now) return { ok: false, reason: "locked", retryAt: u.lockedUntil };
  const h = await hashPin(pin, u.pinSalt, u.iterations);
  if (safeEqual(h, u.pinHash)) {
    await db.local_users.update(userId, { failedAttempts: 0, lockedUntil: 0 });
    return { ok: true, user: { ...u, failedAttempts: 0, lockedUntil: 0 } };
  }
  const failed = u.failedAttempts + 1;
  const lockedUntil = lockoutMs(failed) ? now + lockoutMs(failed) : 0;
  await db.local_users.update(userId, { failedAttempts: failed, lockedUntil });
  return { ok: false, reason: lockedUntil ? "locked" : "wrong_pin", retryAt: lockedUntil || undefined };
}
