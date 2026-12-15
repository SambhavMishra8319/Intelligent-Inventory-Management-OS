"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { BarChart3, Bell, BellRing, Boxes, CloudOff, Home, Lock, MapPin, Menu, MoreHorizontal, Package, RefreshCw, ScanLine, Settings,
  ShoppingCart, Truck, Users, Wallet, AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { useApp, useCan, useMeta, useSyncCounts } from "./app";
import { cx, Toaster } from "./ui";
import { useNotifications } from "@/modules/notifications";
import { unreadCount } from "@/modules/notify";

const NAV = [
  { href: "/", label: "Home", icon: Home },
  { href: "/sell", label: "Sell", icon: ShoppingCart, perm: "sale.create" },
  { href: "/stock", label: "Stock", icon: Boxes },
  { href: "/locations", label: "Locations", icon: MapPin },
  { href: "/products", label: "Products", icon: Package },
  { href: "/purchases", label: "Purchases", icon: Truck, perm: "po.create" },
  { href: "/customers", label: "People", icon: Users },
  { href: "/money", label: "Money", icon: Wallet, perm: "finance.view" },
  { href: "/reports", label: "Reports", icon: BarChart3, perm: "report.view" },
  { href: "/alerts", label: "Alerts", icon: Bell },
  { href: "/notifications", label: "Notifications", icon: BellRing },
  { href: "/settings", label: "Settings", icon: Settings },
];

export function relTime(iso: string | null | undefined) {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Sync indicator on every screen: state, pending and failed counts, last sync, Sync now (criterion 12). */
export function SyncIndicator() {
  const { sync, runSync } = useApp();
  const { pending, failed, openConflicts } = useSyncCounts();
  const lastSyncAt = useMeta<string | null>("lastSyncAt", null);
  const [, tick] = useState(0);
  useEffect(() => { const i = setInterval(() => tick((x) => x + 1), 30_000); return () => clearInterval(i); }, []);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const up = () => setOnline(navigator.onLine);
    up();
    window.addEventListener("online", up); window.addEventListener("offline", up);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", up); };
  }, []);
  const offline = !online || (!sync.running && sync.lastReport?.offline);
  const attention = failed > 0 || openConflicts > 0;
  const state = sync.running ? "Syncing" : attention ? "Needs attention" : offline ? "Offline" : pending > 0 ? "Pending" : "Synced";
  const Icon = sync.running ? Loader2 : attention ? AlertTriangle : offline ? CloudOff : pending > 0 ? RefreshCw : CheckCircle2;
  return (
    <div className="flex items-center gap-2" data-testid="sync-indicator" data-state={state}>
      <Link href="/sync" className={cx("flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium",
        attention ? "bg-critical-soft text-critical" : offline ? "bg-low-soft text-low" : pending ? "bg-primary-soft text-primary" : "bg-ok-soft text-ok")}
        title={`Last successful sync: ${lastSyncAt ? new Date(lastSyncAt).toLocaleString("en-IN") : "never"}`}>
        <Icon className={cx("size-4", sync.running && "animate-spin")} aria-hidden />
        <span>{state}</span>
        <span className="num hidden sm:inline" data-testid="pending-count">· {pending} pending</span>
        {failed > 0 && <span className="num">· {failed} failed</span>}
      </Link>
      <span className="hidden text-[12px] text-muted lg:inline" data-testid="last-sync">Synced {relTime(lastSyncAt)}</span>
      <button onClick={() => void runSync("manual")} disabled={sync.running} className="rounded-md p-1.5 hover:bg-hover disabled:opacity-50"
        aria-label="Sync now" title="Sync now"><RefreshCw className="size-4" /></button>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const can = useCan();
  const { actor, lock, db, device } = useApp();
  const [open, setOpen] = useState(false);
  const shop = useLiveQuery(async () => (db && device ? db.entity("shops").get(device.shopId) : undefined), [db, device?.shopId]);
  const nav = NAV.filter((n) => !n.perm || can(n.perm));
  const unread = unreadCount(useNotifications().views);
  const active = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));
  const { oldestPending } = useSyncCounts();
  const lastSyncAt = useMeta<string | null>("lastSyncAt", null);
  const persisted = useMeta<boolean | null>("persisted", null);
  const skew = useMeta<number | null>("clockSkewMs", null);
  const badClock = skew !== null && Math.abs(skew) > 10 * 60_000;   // records keep their order either way; times shown would be wrong
  const stale = oldestPending && Date.now() - Date.parse(oldestPending) > 24 * 3600_000;
  const longOffline = lastSyncAt && Date.now() - Date.parse(lastSyncAt) > 7 * 86400_000;

  return (
    <div className="flex min-h-screen">
      <aside className={cx("fixed inset-y-0 left-0 z-40 w-56 shrink-0 border-r border-line bg-panel transition-transform md:sticky md:top-0 md:h-screen md:translate-x-0",
        open ? "translate-x-0" : "-translate-x-full")}>
        <div className="flex h-14 items-center gap-2 border-b border-line px-4">
          <div className="grid size-7 place-items-center rounded bg-primary text-primary-ink"><ShoppingCart className="size-4" /></div>
          <div className="min-w-0">
            <p className="truncate font-semibold leading-tight">{(shop?.name as string) ?? "Smart Shop"}</p>
            <p className="text-[11px] text-muted">Device {device?.seriesCode}</p>
          </div>
        </div>
        <nav className="flex flex-col gap-0.5 p-2" aria-label="Main">
          {nav.map((n) => (
            <Link key={n.href} href={n.href} onClick={() => setOpen(false)}
              className={cx("flex items-center gap-2.5 rounded-md px-3 py-2 font-medium", active(n.href) ? "bg-primary-soft text-primary" : "text-ink hover:bg-hover")}
              aria-current={active(n.href) ? "page" : undefined}>
              <n.icon className="size-4" aria-hidden />{n.label}
              {n.href === "/notifications" && unread > 0 && (
                <span className="num ml-auto rounded-full bg-primary px-1.5 text-[11px] text-primary-ink" data-testid="unread-count"
                  aria-label={`${unread} unread`}>{unread}</span>)}
            </Link>
          ))}
        </nav>
      </aside>
      {open && <div className="fixed inset-0 z-30 bg-black/30 md:hidden" onClick={() => setOpen(false)} />}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-line bg-panel/95 px-3 backdrop-blur md:px-5">
          <button className="rounded p-1.5 hover:bg-hover md:hidden" onClick={() => setOpen(true)} aria-label="Open menu"><Menu className="size-5" /></button>
          <div className="flex-1" />
          <SyncIndicator />
          <div className="ml-2 hidden text-right sm:block">
            <p className="text-[13px] font-medium leading-tight">{actor?.name}</p>
          </div>
          <button onClick={lock} className="rounded-md p-1.5 hover:bg-hover" aria-label="Lock" title="Lock / switch user"><Lock className="size-4" /></button>
        </header>
        {(stale || longOffline || persisted === false || badClock) && (
          <div className="border-b border-low/30 bg-low-soft px-4 py-1.5 text-[13px] text-low" role="status">
            {stale && "Some work has not reached the server for over 24 hours. Connect to the internet or export a recovery file. "}
            {longOffline && "This device has not synced for over 7 days. "}
            {persisted === false && "The browser has not granted persistent storage: install the app and keep site data. "}
            {badClock && <span data-testid="clock-warning">This computer&apos;s clock is {Math.round(Math.abs(skew!) / 60_000)} minutes {skew! < 0 ? "ahead" : "behind"}. Correct the date and time in Windows settings. </span>}
            <Link href="/sync" className="underline">Open Sync Centre</Link>
          </div>
        )}
        <UpdateBanner />
        <main className="mx-auto w-full max-w-[1400px] flex-1 p-3 pb-24 md:p-6">{children}</main>
        <nav className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-line bg-panel md:hidden" aria-label="Quick">
          {[{ href: "/", label: "Home", icon: Home }, { href: "/scan", label: "Scan", icon: ScanLine }, { href: "/stock", label: "Stock", icon: Boxes },
            { href: "/sell", label: "Sell", icon: ShoppingCart }].map((n) => (
            <Link key={n.href} href={n.href} className={cx("flex flex-col items-center py-2 text-[11px]", active(n.href) ? "text-primary" : "text-muted")}>
              <n.icon className="size-5" />{n.label}
            </Link>
          ))}
          <button onClick={() => setOpen(true)} className="flex flex-col items-center py-2 text-[11px] text-muted"><MoreHorizontal className="size-5" />More</button>
        </nav>
      </div>
      <Toaster />
    </div>
  );
}

/**
 * A new app version installs in the background and waits (it never takes over mid-task). The user applies it when
 * ready. Saved work is in IndexedDB, not in the app files, so pending operations survive the update.
 */
function UpdateBanner() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let reg: ServiceWorkerRegistration | undefined;
    const check = () => { if (reg?.waiting && navigator.serviceWorker.controller) setWaiting(reg.waiting); };
    const onFound = () => reg?.installing?.addEventListener("statechange", check);
    void navigator.serviceWorker.getRegistration("/").then((r) => { reg = r; check(); r?.addEventListener("updatefound", onFound); void r?.update().catch(() => {}); });
    return () => reg?.removeEventListener("updatefound", onFound);
  }, []);
  if (!waiting) return null;
  return (
    <div className="flex items-center gap-3 border-b border-line bg-primary-soft px-4 py-1.5 text-[13px]" role="status" data-testid="update-ready">
      A new version of the app is ready. Your saved work is kept.
      <button className="font-medium text-primary underline" onClick={() => {
        navigator.serviceWorker.addEventListener("controllerchange", () => window.location.reload(), { once: true });
        waiting.postMessage({ type: "SKIP_WAITING" });
      }}>Update now</button>
    </div>
  );
}
