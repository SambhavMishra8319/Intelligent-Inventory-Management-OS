/**
 * In-app notifications on the device (D57): pure logic shared by screens and tests (no I/O).
 * The server derives notifications; the device only shows them, filters them by the signed-in person's permissions and
 * saves that person's read / dismissed state and the shop's settings through the outbox (works offline).
 */
import { uuidv7 } from "@/lib/ids";
import type { CommitInput } from "@/offline/commands";

export type NotificationKind = "stock_out" | "stock_low" | "reorder_suggestion" | "po_overdue" | "supplier_payment_due"
  | "customer_credit_overdue" | "stock_written_off" | "discrepancy_open" | "approval_pending" | "sync_conflict" | "device_stale"
  | "daily_summary";

/** Mirrors app.notification_kinds (migration 20). */
export const KINDS: Record<NotificationKind, { label: string; audience: string; scope: "shop" | "organization";
  threshold?: { unit: "days" | "hours"; default: number; help: string } }> = {
  stock_out: { label: "Out of stock", audience: "stock.move", scope: "shop" },
  stock_low: { label: "Low stock", audience: "stock.move", scope: "shop" },
  reorder_suggestion: { label: "Reorder suggestions", audience: "po.create", scope: "shop" },
  po_overdue: { label: "Overdue purchase orders", audience: "po.create", scope: "shop",
    threshold: { unit: "days", default: 0, help: "Days after the expected date" } },
  supplier_payment_due: { label: "Supplier payments due", audience: "cost.view", scope: "organization",
    threshold: { unit: "days", default: 3, help: "Days before the due date" } },
  customer_credit_overdue: { label: "Overdue customer credit", audience: "finance.view", scope: "organization",
    threshold: { unit: "days", default: 30, help: "Credit older than (days)" } },
  stock_written_off: { label: "Damaged or expired stock", audience: "stock.adjust", scope: "shop",
    threshold: { unit: "days", default: 7, help: "Look back (days)" } },
  discrepancy_open: { label: "Stock discrepancies", audience: "stock.adjust", scope: "shop" },
  approval_pending: { label: "Approvals pending", audience: "po.approve", scope: "shop" },
  sync_conflict: { label: "Sync problems", audience: "conflict.resolve", scope: "shop" },
  device_stale: { label: "Devices not syncing", audience: "device.manage", scope: "shop",
    threshold: { unit: "hours", default: 24, help: "Hours without sync" } },
  daily_summary: { label: "Daily summary (owner)", audience: "org.manage", scope: "shop" },
};

export interface NotificationRow {
  id: string; organization_id: string; shop_id: string | null; kind: NotificationKind; subject_key: string; audience: string;
  recipient_user_id: string | null; severity: "critical" | "warning" | "info"; title: string; body: string; link: string;
  data: Record<string, unknown>; episode: number; raised_at: string; resolved_at: string | null; updated_at: string;
}
export interface StateRow { id: string; notification_id: string; user_id: string; read_episode: number; dismissed_episode: number;
  shop_id?: string | null; updated_at?: string; _op?: string }
export interface SettingRow { id: string; shop_id: string | null; kind: string; enabled: boolean; threshold: number | null; _op?: string }

export interface NotificationView extends NotificationRow { read: boolean; dismissed: boolean; resolved: boolean; stateId: string | null }

/** A person's state per notification. A row saved on this device (not yet synced) wins over the server's copy. */
export function statesFor(states: StateRow[], userId: string): Map<string, StateRow> {
  const out = new Map<string, StateRow>();
  for (const s of states) {
    if (s.user_id !== userId) continue;
    const cur = out.get(s.notification_id);
    if (!cur || (s._op && !cur._op)) out.set(s.notification_id, s);
  }
  return out;
}

/** What this person may see: the kind's audience permission in this shop, or their own refused operation. */
export function visibleTo(n: Pick<NotificationRow, "audience" | "recipient_user_id" | "shop_id">, perms: Set<string>, userId: string, shopId: string) {
  if (n.shop_id && n.shop_id !== shopId) return false;
  return perms.has(n.audience) || n.recipient_user_id === userId;
}

const SEV = { critical: 0, warning: 1, info: 2 } as const;

export function buildViews(rows: NotificationRow[], states: StateRow[], perms: Set<string>, userId: string, shopId: string): NotificationView[] {
  const st = statesFor(states, userId);
  return rows.filter((n) => visibleTo(n, perms, userId, shopId)).map((n) => {
    const s = st.get(n.id);
    return { ...n, read: (s?.read_episode ?? 0) >= n.episode, dismissed: (s?.dismissed_episode ?? 0) >= n.episode,
      resolved: !!n.resolved_at, stateId: s?.id ?? null };
  }).sort((a, b) => Number(a.resolved) - Number(b.resolved) || SEV[a.severity] - SEV[b.severity] || b.raised_at.localeCompare(a.raised_at));
}

export type StatusFilter = "active" | "unread" | "dismissed" | "resolved" | "all";

export function filterViews(v: NotificationView[], f: { status: StatusFilter; kind?: string }) {
  return v.filter((n) => (!f.kind || n.kind === f.kind) && (
    f.status === "all" ? true
      : f.status === "active" ? !n.resolved && !n.dismissed
        : f.status === "unread" ? !n.resolved && !n.dismissed && !n.read
          : f.status === "dismissed" ? n.dismissed
            : n.resolved && !n.dismissed));
}

export const unreadCount = (v: NotificationView[]) => filterViews(v, { status: "unread" }).length;

/** The next state, computed as the server does (app.op_notification_mark). */
export function nextState(cur: { read_episode: number; dismissed_episode: number } | undefined, episode: number,
  change: { read?: boolean; dismissed?: boolean }) {
  let read = cur?.read_episode ?? 0, dismissed = cur?.dismissed_episode ?? 0;
  if (change.read !== undefined) read = change.read ? Math.max(read, episode) : 0;
  else if (change.dismissed) read = Math.max(read, episode);
  if (change.dismissed !== undefined) dismissed = change.dismissed ? Math.max(dismissed, episode) : 0;
  return { read_episode: read, dismissed_episode: dismissed };
}

/** Read / unread / dismiss / restore: the person's own state only. Never touches stock or money. */
export function markNotification(n: NotificationView, userId: string, current: StateRow | undefined, change: { read?: boolean; dismissed?: boolean }): CommitInput {
  if (change.read === undefined && change.dismissed === undefined) throw new Error("Nothing to change");
  const next = nextState(current, n.episode, change);
  const verb = change.dismissed === true ? "Dismiss" : change.dismissed === false ? "Restore" : change.read ? "Mark read" : "Mark unread";
  return {
    type: "notification.mark",
    payload: { notificationId: n.id, episode: n.episode, ...change },
    summary: `${verb}: ${n.title}`,
    // reuse an unsynced local row for the same notification, so the device never holds two states for one person
    rows: [{ entity: "notification_states", row: { id: current?._op ? current.id : uuidv7(), organization_id: n.organization_id,
      shop_id: n.shop_id, notification_id: n.id, user_id: userId, ...next, updated_at: new Date().toISOString() } }],
  };
}

/** Effective settings: the shop's row for shop kinds, the organization's row for organization kinds, else defaults. */
export function effectiveSettings(rows: SettingRow[], shopId: string) {
  const out = {} as Record<NotificationKind, { enabled: boolean; threshold: number | null; rowId: string | null; local: boolean }>;
  for (const [k, def] of Object.entries(KINDS) as [NotificationKind, (typeof KINDS)[NotificationKind]][]) {
    const want = def.scope === "shop" ? shopId : null;
    const mine = rows.filter((r) => r.kind === k && (r.shop_id ?? null) === want);
    const row = mine.find((r) => r._op) ?? mine[0];
    out[k] = { enabled: row ? row.enabled : true, threshold: row?.threshold ?? def.threshold?.default ?? null, rowId: row?.id ?? null, local: !!row?._op };
  }
  return out;
}

export function setNotificationSetting(kind: NotificationKind, shopId: string, current: { rowId: string | null; local: boolean },
  enabled: boolean, threshold: number | null): CommitInput {
  const def = KINDS[kind];
  if (threshold !== null && (!def.threshold || !Number.isInteger(threshold) || threshold < 0 || threshold > 3650)) {
    throw new Error("Threshold must be a whole number from 0 to 3650");
  }
  const scope = def.scope;
  return {
    type: "notification.settings_set",
    payload: { kind, scope, enabled, ...(def.threshold ? { threshold } : {}) },
    summary: `Notifications: ${def.label} ${enabled ? "on" : "off"}${def.threshold && threshold !== null ? `, ${threshold} ${def.threshold.unit}` : ""}`,
    rows: [{ entity: "notification_settings", row: { id: current.local && current.rowId ? current.rowId : uuidv7(),
      shop_id: scope === "shop" ? shopId : null, kind, enabled, threshold: def.threshold ? threshold : null } }],
  };
}
