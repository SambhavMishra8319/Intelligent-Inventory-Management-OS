"use client";
import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp, useMeta, usePermissions } from "@/components/app";
import { readCosts } from "@/offline/vault";
import { useVaultUnlocked } from "./costs";
import { buildViews, effectiveSettings, statesFor, type NotificationRow, type SettingRow, type StateRow } from "./notify";

/**
 * Notifications on this device for the signed-in person (D57): the pulled rows, plus supplier-money notifications from
 * the cost vault while it is unlocked. Works offline with whatever the last sync brought.
 */
export function useNotifications() {
  const { db, actor, device } = useApp();
  const perms = usePermissions();
  const unlocked = useVaultUnlocked();
  const costCursor = useMeta<number>("costCursor", 0);
  const local = useLiveQuery(async () => db ? {
    rows: (await db.entity("notifications").toArray()) as unknown as NotificationRow[],
    states: (await db.entity("notification_states").toArray()) as unknown as StateRow[],
  } : null, [db]);
  const [cost, setCost] = useState<NotificationRow[]>([]);
  useEffect(() => {
    let live = true;
    if (!db || !unlocked || !perms.has("cost.view")) { setCost([]); return; }
    void readCosts<NotificationRow>(db, "cost_notifications").then((r) => { if (live) setCost(r); });
    return () => { live = false; };
  }, [db, unlocked, perms, costCursor]);
  return useMemo(() => {
    if (!local || !actor || !device) return { views: [], states: new Map<string, StateRow>(), ready: false };
    return { views: buildViews([...local.rows, ...cost], local.states, perms, actor.userId, device.shopId),
      states: statesFor(local.states, actor.userId), ready: true };
  }, [local, cost, perms, actor, device]);
}

export function useNotificationSettings() {
  const { db, device } = useApp();
  const rows = useLiveQuery(async () => (db ? ((await db.entity("notification_settings").toArray()) as unknown as SettingRow[]) : null), [db]);
  return useMemo(() => (rows && device ? effectiveSettings(rows, device.shopId) : null), [rows, device]);
}
