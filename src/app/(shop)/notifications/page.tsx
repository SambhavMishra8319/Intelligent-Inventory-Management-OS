"use client";
import { useState } from "react";
import Link from "next/link";
import { useCan, useShop } from "@/components/app";
import { Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Select, Tabs, toast } from "@/components/ui";
import { useNotifications, useNotificationSettings } from "@/modules/notifications";
import { KINDS, filterViews, markNotification, setNotificationSetting, unreadCount, type NotificationKind, type NotificationView,
  type StatusFilter } from "@/modules/notify";
import { useVaultUnlocked } from "@/modules/costs";

/** In-app notifications (D57): derived by the server from the records, kept on this device, filtered for you. */
export default function NotificationsPage() {
  const can = useCan();
  const [tab, setTab] = useState<"list" | "settings">("list");
  const { views } = useNotifications();
  return (
    <div>
      <PageHeader title="Notifications" subtitle="Brought up to date at each sync; readable offline. Opening one never changes a record." />
      {can("shop.manage") && <Tabs value={tab} onChange={setTab} items={[{ value: "list", label: `Notifications (${unreadCount(views)} unread)` },
        { value: "settings", label: "Settings" }]} />}
      {tab === "list" ? <List views={views} /> : <Settings />}
    </div>
  );
}

const tone = (s: NotificationView["severity"]) => (s === "critical" ? "critical" : s === "warning" ? "low" : "neutral");

function List({ views }: { views: NotificationView[] }) {
  const { commit, actor } = useShop();
  const { states } = useNotifications();
  const can = useCan();
  const unlocked = useVaultUnlocked();
  const [status, setStatus] = useState<StatusFilter>("active");
  const [kind, setKind] = useState("");
  const shown = filterViews(views, { status, kind: kind || undefined });
  const mark = async (n: NotificationView, change: { read?: boolean; dismissed?: boolean }) => {
    try {
      await commit(markNotification(n, actor!.userId, states.get(n.id), change));
    } catch (e) { toast.error(String((e as Error).message ?? e)); }
  };
  const present = [...new Set(views.map((v) => v.kind))];
  return (
    <>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <Field label="Show">{(fid) => (
          <Select id={fid} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
            <option value="active">Active</option><option value="unread">Unread</option><option value="resolved">Resolved</option>
            <option value="dismissed">Dismissed</option><option value="all">All</option>
          </Select>)}</Field>
        <Field label="Type">{(fid) => (
          <Select id={fid} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All types</option>
            {(Object.keys(KINDS) as NotificationKind[]).filter((k) => present.includes(k)).map((k) => <option key={k} value={k}>{KINDS[k].label}</option>)}
          </Select>)}</Field>
      </div>
      {can("cost.view") && !unlocked && <div className="mb-3"><Notice tone="info">Supplier payment notifications are cost data: unlock costs to see them.</Notice></div>}
      <Card pad={false}>
        {!shown.length ? <Empty title="Nothing here">Notifications appear after the next sync.</Empty> : (
          <ul className="divide-y divide-line" aria-label="Notifications">
            {shown.map((n) => (
              <li key={n.id} className="flex flex-wrap items-start gap-3 p-3" data-testid="notification" data-kind={n.kind} data-read={n.read ? "yes" : "no"}>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {!n.read && !n.resolved && <span className="size-2 rounded-full bg-primary" aria-label="Unread" />}
                    <p className={n.read ? "font-medium" : "font-semibold"}>{n.title}</p>
                    <Badge tone={tone(n.severity)}>{KINDS[n.kind]?.label ?? n.kind}</Badge>
                    {n.resolved && <Badge tone="ok">Resolved</Badge>}
                  </div>
                  <p className="text-[13px] text-muted">{n.body}</p>
                  <p className="text-[12px] text-muted">{new Date(n.raised_at).toLocaleString("en-IN")}{n.episode > 1 ? ` · raised ${n.episode} times` : ""}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Link href={n.link} className="rounded-md border border-line px-2.5 py-1 text-[13px] font-medium hover:bg-hover"
                    onClick={() => { if (!n.read) void mark(n, { read: true }); }}>Open</Link>
                  <Button size="sm" onClick={() => void mark(n, { read: !n.read })}>{n.read ? "Mark unread" : "Mark read"}</Button>
                  <Button size="sm" onClick={() => void mark(n, { dismissed: !n.dismissed })}>{n.dismissed ? "Restore" : "Dismiss"}</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function Settings() {
  const { commit, device } = useShop();
  const settings = useNotificationSettings();
  const [draft, setDraft] = useState<Record<string, string>>({});
  if (!settings) return null;
  const save = async (k: NotificationKind, enabled: boolean, thresholdText?: string) => {
    const def = KINDS[k];
    let threshold: number | null = settings[k].threshold;
    if (def.threshold && thresholdText !== undefined) {
      if (!/^\d{1,4}$/.test(thresholdText.trim())) { toast.error(`${def.label}: enter a whole number of ${def.threshold.unit}`); return; }
      threshold = Number(thresholdText.trim());
    }
    try {
      await commit(setNotificationSetting(k, device.shopId, settings[k], enabled, def.threshold ? threshold : null));
      toast.ok("Saved on this device.");
    } catch (e) { toast.error(String((e as Error).message ?? e)); }
  };
  return (
    <Card pad={false}>
      <p className="border-b border-line p-3 text-[13px] text-muted">Who receives each kind follows roles (the permission shown). Customer and supplier
        reminders apply to the whole business; the rest to this shop.</p>
      <ul className="divide-y divide-line">
        {(Object.keys(KINDS) as NotificationKind[]).map((k) => {
          const def = KINDS[k], cur = settings[k];
          return (
            <li key={k} className="flex flex-wrap items-end gap-3 p-3" data-testid="notification-setting" data-kind={k}>
              <label className="flex min-w-[16rem] flex-1 items-center gap-2">
                <input type="checkbox" checked={cur.enabled} onChange={(e) => void save(k, e.target.checked)} aria-label={`${def.label} on`} />
                <span><span className="font-medium">{def.label}</span>
                  <span className="block text-[12px] text-muted">{def.scope === "organization" ? "Whole business" : "This shop"} · for {def.audience}</span></span>
              </label>
              {def.threshold && (
                <div className="flex items-end gap-2">
                  <Field label={def.threshold.help}>{(fid) => (
                    <Input id={fid} className="w-24" inputMode="numeric" value={draft[k] ?? String(cur.threshold ?? def.threshold!.default)}
                      onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />)}</Field>
                  <Button size="sm" onClick={() => void save(k, cur.enabled, draft[k] ?? String(cur.threshold ?? def.threshold!.default))}>Save</Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
