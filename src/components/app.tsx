"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { setServerDown, useNavigate } from "./navigate";
import { registryDb, shopDb, getMeta, setMeta, type DeviceRecord, type LocalUser, type ShopDB } from "@/offline/db";
import { SyncEngine, supabaseTransport, type EngineState } from "@/offline/sync";
import { commit as commitOp, type ActorSession, type CommitInput } from "@/offline/commands";
import { lockVault } from "@/offline/vault";
import { installErrorCapture } from "@/offline/errors";
import { deviceClient, getUserSession, onUserSession, setUserSession, type UserSession } from "@/lib/supabase/browser";

export type Phase = "loading" | "unregistered" | "locked" | "ready" | "revoked" | "db_error";

interface AppCtx {
  phase: Phase;
  device: DeviceRecord | null;
  db: ShopDB | null;
  actor: LocalUser | null;
  engine: SyncEngine | null;
  sync: EngineState;
  userSession: UserSession | null;
  dbError: string | null;
  unlock: (u: LocalUser) => void;
  lock: () => void;
  reload: () => Promise<void>;
  runSync: (trigger?: string) => Promise<void>;
}
const Ctx = createContext<AppCtx | null>(null);

export const AUTO_LOCK_MS = 10 * 60_000;
const ACTOR_KEY = "smartshop-actor";

export function AppProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [device, setDevice] = useState<DeviceRecord | null>(null);
  const [db, setDb] = useState<ShopDB | null>(null);
  const [actor, setActor] = useState<LocalUser | null>(null);
  const [engine, setEngine] = useState<SyncEngine | null>(null);
  const [sync, setSync] = useState<EngineState>({ running: false, lastReport: null, lastRunAt: null });
  const [userSession, setUS] = useState<UserSession | null>(getUserSession());
  const [dbError, setDbError] = useState<string | null>(null);

  useEffect(() => onUserSession(() => setUS(getUserSession())), []);

  const load = useCallback(async () => {
    try {
      const rec = await registryDb().registry.get("device");
      if (!rec) { setPhase("unregistered"); return; }
      const d = shopDb(rec.organizationId);
      await d.open();
      setDevice(rec); setDb(d);
      if ((await getMeta<string>(d, "deviceStatus", "active")) !== "active") { setPhase("revoked"); return; }
      // the acting user survives a reload (same tab), never a browser restart
      const saved = sessionStorage.getItem(ACTOR_KEY);
      if (saved) {
        const { userId, at } = JSON.parse(saved) as { userId: string; at: number };
        const u = await d.local_users.get(userId);
        if (u && Date.now() - at < AUTO_LOCK_MS) { setActor(u); setPhase("ready"); return; }
      }
      setPhase("locked");
    } catch (e) {
      setDbError(String((e as Error)?.message ?? e));
      setPhase("db_error");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // sync engine for this device
  useEffect(() => {
    if (!db || !device) return;
    const client = deviceClient();
    const reauth = async () => {
      const { error } = await client.auth.signInWithPassword({ email: device.email, password: device.secret });
      if (error) throw error;
    };
    const eng = new SyncEngine(db, device, supabaseTransport(client, reauth),
      () => { const s = getUserSession(); return s ? supabaseTransport(s.client) : null; },
      { onEpochChange: () => console.warn("Server epoch changed: replaying retained operations") });
    setEngine(eng);
    const unsub = eng.subscribe((s) => { setSync(s); if (!s.running && s.lastReport) setServerDown(s.lastReport.offline); });
    return () => { unsub(); };
  }, [db, device]);

  // D61: uncaught errors on this page are kept on the device and sent with the next sync
  const actorRef = useRef<string | null>(null);
  useEffect(() => { actorRef.current = actor?.userId ?? null; }, [actor]);
  useEffect(() => (db ? installErrorCapture(db, () => actorRef.current) : undefined), [db]);

  const runSync = useCallback(async (trigger = "manual") => {
    if (!engine) return;
    const r = await engine.run(trigger);
    if (r.deviceStatus && r.deviceStatus !== "active") setPhase("revoked");
  }, [engine]);

  // triggers: start, connectivity restored, after a local save, every 5 minutes, tab visible
  useEffect(() => {
    if (!engine) return;
    void runSync("start");
    let t: ReturnType<typeof setTimeout> | undefined;
    const onSaved = () => { clearTimeout(t); t = setTimeout(() => void runSync("after-save"), 2500); };
    const onOnline = () => void runSync("online");
    const onVisible = () => { if (document.visibilityState === "visible") void runSync("visible"); };
    window.addEventListener("smartshop:saved", onSaved);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    const iv = setInterval(() => void runSync("interval"), 5 * 60_000);
    return () => {
      clearTimeout(t); clearInterval(iv);
      window.removeEventListener("smartshop:saved", onSaved);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [engine, runSync]);

  const lock = useCallback(() => {
    sessionStorage.removeItem(ACTOR_KEY);
    lockVault();
    setUserSession(null);
    setActor(null);
    setPhase((p) => (p === "ready" ? "locked" : p));
  }, []);

  const unlock = useCallback((u: LocalUser) => {
    sessionStorage.setItem(ACTOR_KEY, JSON.stringify({ userId: u.userId, at: Date.now() }));
    setActor(u); setPhase("ready");
  }, []);

  // removed from this device, or disabled, while unlocked: lock at once (D66)
  const removed = useLiveQuery(async () => !!db && !!actor && !(await db.local_users.get(actor.userId)), [db, actor?.userId]);
  useEffect(() => { if (removed) lock(); }, [removed, lock]);

  // auto-lock after inactivity
  const last = useRef(0);
  useEffect(() => {
    if (phase !== "ready") return;
    last.current = Date.now();
    const bump = () => {
      last.current = Date.now();
      const saved = sessionStorage.getItem(ACTOR_KEY);
      if (saved) sessionStorage.setItem(ACTOR_KEY, JSON.stringify({ ...JSON.parse(saved), at: last.current }));
    };
    const evs = ["pointerdown", "keydown", "touchstart"] as const;
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const iv = setInterval(() => { if (Date.now() - last.current > AUTO_LOCK_MS) lock(); }, 15_000);
    return () => { evs.forEach((e) => window.removeEventListener(e, bump)); clearInterval(iv); };
  }, [phase, lock]);

  const value = useMemo<AppCtx>(() => ({ phase, device, db, actor, engine, sync, userSession, dbError, unlock, lock,
    reload: load, runSync }), [phase, device, db, actor, engine, sync, userSession, dbError, unlock, lock, load, runSync]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useApp outside AppProvider");
  return c;
}

/** For screens inside the gate: db, device and actor are present. */
export function useShop() {
  const a = useApp();
  if (!a.db || !a.device) throw new Error("Shop context not ready");
  const db = a.db, device = a.device, actor = a.actor;
  const session: ActorSession | null = actor ? { orgId: device.organizationId, shopId: device.shopId, deviceId: device.deviceId,
    seriesCode: device.seriesCode, userId: actor.userId } : null;
  const commit = useCallback(async (input: CommitInput) => {
    if (!session) throw new Error("Unlock with your PIN first.");
    return commitOp(db, session, input);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, session?.userId, session?.shopId]);
  return { ...a, db, device, actor, session, commit };
}

/** Effective permissions of the acting user: from synced roles, falling back to the enrolment snapshot. */
export function usePermissions(): Set<string> {
  const { db, actor, device } = useApp();
  const perms = useLiveQuery(async () => {
    if (!db || !actor || !device) return null;
    const urs = await db.entity("user_roles").where("user_id").equals(actor.userId).toArray();
    const mem = await db.entity("memberships").where("user_id").equals(actor.userId).first();
    if (mem && mem.status !== "active") return new Set<string>();
    if (!urs.length && !mem) return null;   // not synced yet: the enrolment snapshot applies (D66)
    const set = new Set<string>();
    for (const ur of urs) {
      if (ur.shop_id && ur.shop_id !== device.shopId) continue;
      const rps = await db.entity("role_permissions").where("role_id").equals(ur.role_id as string).toArray();
      rps.forEach((r) => set.add(r.permission_code as string));
    }
    return set;
  }, [db, actor?.userId, device?.shopId]);
  return perms ?? new Set(actor?.permissions ?? []);
}

export function useCan() {
  const p = usePermissions();
  return (code: string) => p.has(code);
}

export function useMeta<T>(key: string, fallback: T): T {
  const { db } = useApp();
  return useLiveQuery(async () => (db ? getMeta<T>(db, key, fallback) : fallback), [db, key]) ?? fallback;
}

export function useSyncCounts() {
  const { db } = useApp();
  return useLiveQuery(async () => {
    if (!db) return { pending: 0, failed: 0, oldestPending: null as string | null, openConflicts: 0 };
    const pending = await db.outbox.where("status").anyOf("pending", "syncing").toArray();
    const failed = await db.outbox.where("status").equals("failed").count();
    const openConflicts = await db.entity("sync_conflicts").where("status").equals("open").count();
    return { pending: pending.length, failed, openConflicts,
      oldestPending: pending.reduce<string | null>((m, o) => (!m || o.createdAt < m ? o.createdAt : m), null) };
  }, [db]) ?? { pending: 0, failed: 0, oldestPending: null, openConflicts: 0 };
}

export function useRequireRegistered() {
  const { phase } = useApp();
  const navigate = useNavigate();
  useEffect(() => { if (phase === "unregistered") navigate("/setup", { replace: true }); }, [phase, navigate]);
}

export async function requestPersistence(db: ShopDB) {
  try {
    const granted = await navigator.storage?.persist?.();
    await setMeta(db, "persisted", !!granted);
    return !!granted;
  } catch { await setMeta(db, "persisted", false); return false; }
}
