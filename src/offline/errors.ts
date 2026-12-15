import type { ShopDB } from "./db";
import { APP_VERSION } from "./commands";

/**
 * D61: uncaught browser errors are kept on the device (meta key "client_errors", at most 50 distinct, merged by
 * fingerprint with a count) and sent to the server with the next sync (public.report_client_errors). Works offline:
 * nothing is lost while the shop has no internet, and nothing is sent anywhere else.
 * Query strings and fragments are removed from URLs (they can carry ids); texts are cut to the server's limits.
 */
export type ErrorKind = "error" | "unhandledrejection" | "render";
export interface ClientError {
  kind: ErrorKind; fingerprint: string; message: string; stack?: string; path?: string; build?: string; userAgent?: string;
  firstAt: string; lastAt: string; count: number; userId?: string | null;
}

const KEY = "client_errors";
export const MAX_ERRORS = 50;

export function redact(s: string): string {
  return s.replace(/((?:https?|file):\/\/[^\s?#)"']+)[?#][^\s)"']*/g, "$1");
}

/** FNV-1a, 32 bit, hex: stable across reloads, so repeats of one error merge. */
export function fingerprint(kind: string, message: string, stack?: string): string {
  const top = (stack ?? "").split("\n").slice(0, 4).join("\n");
  let h = 0x811c9dc5;
  for (const ch of `${kind}|${message}|${top}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

export function describe(reason: unknown): { message: string; stack?: string } {
  if (reason instanceof Error) return { message: `${reason.name}: ${reason.message}`, stack: reason.stack };
  if (typeof reason === "string") return { message: reason };
  try { return { message: JSON.stringify(reason) ?? String(reason) }; } catch { return { message: String(reason) }; }
}

export async function queuedErrors(db: ShopDB): Promise<ClientError[]> {
  return (((await db.meta.get(KEY))?.value as ClientError[] | undefined) ?? []);
}

export async function recordError(db: ShopDB, e: { kind: ErrorKind; message: string; stack?: string; path?: string; userId?: string | null },
  now = new Date(), userAgent = typeof navigator !== "undefined" ? navigator.userAgent : undefined) {
  const message = redact(e.message || "(no message)").slice(0, 500);
  const stack = e.stack ? redact(e.stack).slice(0, 4000) : undefined;
  const fp = fingerprint(e.kind, message, stack);
  const at = now.toISOString();
  await db.transaction("rw", db.meta, async () => {
    const list = await queuedErrors(db);
    const hit = list.find((x) => x.fingerprint === fp);
    if (hit) { hit.count += 1; hit.lastAt = at; if (e.userId) hit.userId = e.userId; }
    else list.push({ kind: e.kind, fingerprint: fp, message, stack, path: e.path ? redact(e.path).split(/[?#]/)[0].slice(0, 200) : undefined, build: String(APP_VERSION).slice(0, 64),
      userAgent: userAgent?.slice(0, 300), firstAt: at, lastAt: at, count: 1, userId: e.userId ?? null });
    list.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    await db.meta.put({ key: KEY, value: list.slice(0, MAX_ERRORS) });
  });
}

/** After the server accepted `sent`: remove them; occurrences recorded since stay queued with their own count. */
export async function forgetSent(db: ShopDB, sent: ClientError[]) {
  await db.transaction("rw", db.meta, async () => {
    const by = new Map(sent.map((s) => [s.fingerprint, s]));
    const left: ClientError[] = [];
    for (const x of await queuedErrors(db)) {
      const s = by.get(x.fingerprint);
      if (!s) { left.push(x); continue; }
      if (x.count > s.count) left.push({ ...x, count: x.count - s.count, firstAt: s.lastAt });
    }
    await db.meta.put({ key: KEY, value: left });
  });
}

/** Listens for uncaught errors and rejections on this page. Returns a function that stops listening. */
export function installErrorCapture(db: ShopDB, currentUser: () => string | null,
  target: EventTarget = window, currentPath: () => string = () => location.pathname): () => void {
  // one write at a time, in order; a failure while recording is swallowed (never re-reported, so no loop)
  let chain: Promise<unknown> = Promise.resolve();
  const keep = (kind: ErrorKind, reason: unknown) => {
    const d = describe(reason), path = currentPath(), userId = currentUser();
    chain = chain.then(() => recordError(db, { kind, ...d, path, userId })).catch(() => undefined);
  };
  const onError = (ev: Event) => { const e = ev as ErrorEvent; keep("error", e.error ?? e.message); };
  const onRejection = (ev: Event) => keep("unhandledrejection", (ev as PromiseRejectionEvent).reason);
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => { target.removeEventListener("error", onError); target.removeEventListener("unhandledrejection", onRejection); };
}
