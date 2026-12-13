"use client";
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { decryptPayload, onVaultChange, readCosts, vaultUnlocked } from "@/offline/vault";

/** Whether the cost vault is unlocked in this tab (D7: cost data stays encrypted at rest). */
export function useVaultUnlocked() {
  const [u, setU] = useState(vaultUnlocked());
  useEffect(() => { const off = onVaultChange(() => setU(vaultUnlocked())); return () => { off(); }; }, []);
  return u;
}

/** Decrypted rows of one cost entity; empty while locked. Re-reads when the vault contents change. */
export function useCosts<T = Record<string, unknown>>(entity: string): T[] | null {
  const { db } = useApp();
  const unlocked = useVaultUnlocked();
  const stamp = useLiveQuery(async () => (db ? db.cost_vault.where("entity").equals(entity).count() : 0), [db, entity]);
  const [rows, setRows] = useState<T[] | null>(null);
  useEffect(() => {
    let live = true;
    if (!db || !unlocked) { setRows(null); return; }
    void readCosts<T>(db, entity).then((r) => { if (live) setRows(r); });
    return () => { live = false; };
  }, [db, entity, unlocked, stamp]);
  return rows;
}

/**
 * Cost entries made on this device and not yet confirmed by the server, decrypted while unlocked, newest last.
 * Screens show them as "waiting to sync" until the server's cost rows arrive with the next cost pull.
 */
export function usePendingCostOps<T = Record<string, unknown>>(type: string): T[] {
  const { db } = useApp();
  const unlocked = useVaultUnlocked();
  const ops = useLiveQuery(async () => (db ? (await db.outbox.where("status").anyOf("pending", "syncing", "failed").toArray()).filter((o) => o.type === type && o.cipher) : []), [db, type]);
  const [rows, setRows] = useState<T[]>([]);
  useEffect(() => {
    let live = true;
    if (!unlocked || !ops?.length) { setRows([]); return; }
    void Promise.all(ops.map((o) => decryptPayload<T>(o.cipher!))).then((r) => { if (live) setRows(r); }, () => { if (live) setRows([]); });
    return () => { live = false; };
  }, [ops, unlocked]);
  return rows;
}
