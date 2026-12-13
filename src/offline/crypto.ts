/** Web Crypto helpers: AES-GCM with PBKDF2-derived keys. Nothing here ever logs secrets. */
export const b64 = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export const PBKDF2_ITERATIONS = 310_000;

async function baseKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey", "deriveBits"]);
}

export async function deriveAesKey(secret: string, salt: Uint8Array, iterations = PBKDF2_ITERATIONS, usages: KeyUsage[] = ["encrypt", "decrypt", "wrapKey", "unwrapKey"]) {
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, await baseKey(secret),
    { name: "AES-GCM", length: 256 }, false, usages);
}

export async function deriveBitsHex(secret: string, salt: Uint8Array, iterations: number) {
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, await baseKey(secret), 256);
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function encryptBytes(key: CryptoKey, plain: Uint8Array) {
  const iv = randomBytes(12);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, plain as BufferSource);
  return { iv: b64(iv), data: b64(data) };
}
export async function decryptBytes(key: CryptoKey, c: { iv: string; data: string }) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(c.iv) as BufferSource }, key, unb64(c.data) as BufferSource));
}
export async function encryptJson(key: CryptoKey, v: unknown) {
  return encryptBytes(key, new TextEncoder().encode(JSON.stringify(v)));
}
export async function decryptJson<T>(key: CryptoKey, c: { iv: string; data: string }): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await decryptBytes(key, c))) as T;
}

/** Constant-time string comparison for hashes. */
export function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
