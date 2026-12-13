"use client";
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { onVaultChange, readCosts, vaultUnlocked } from "@/offline/vault";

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
