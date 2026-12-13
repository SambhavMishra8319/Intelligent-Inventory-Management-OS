"use client";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { Boxes, ShoppingCart, Truck, PackagePlus, ScanLine } from "lucide-react";
import { useApp, useCan, useSyncCounts } from "@/components/app";
import { Badge, Card, Empty, LinkButton, PageHeader, Stat } from "@/components/ui";
import { useAlerts, todayIST } from "@/modules/alerts";
import { useCatalog, useDiscrepancies } from "@/modules/data";
import { formatINR, fromUnits, toUnits } from "@/lib/money";

export default function Dashboard() {
  const { db, actor } = useApp();
  const can = useCan();
  const cat = useCatalog();
  const alerts = useAlerts();
  const disc = useDiscrepancies();
  const { pending, failed } = useSyncCounts();
  const today = todayIST();
  const sales = useLiveQuery(async () => {
    if (!db) return null;
    const all = await db.entity("sales").toArray();
    const local = (await db.outbox.where("type").equals("sale.complete").toArray()).filter((o) => o.status !== "synced" && o.envelope);
    const todays = all.filter((s) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(s.occurred_at as string)) === today);
    const synced = new Set(all.map((s) => s.id));
    let total = todays.reduce((t, s) => t + toUnits(String(s.grand_total)), 0n);
    let bills = todays.length;
    for (const o of local) {
      const p = o.envelope!.payload as { saleId: string; totals?: { grandTotal: string } };
      if (synced.has(p.saleId)) continue;
      if (o.createdAt.slice(0, 10) >= today.slice(0, 10)) { total += toUnits(p.totals?.grandTotal ?? "0"); bills++; }
    }
    return { total: fromUnits(total), bills, any: all.length + local.length > 0 };
  }, [db, today]);
  const out = alerts.filter((a) => a.kind === "out_of_stock").length;
  const low = alerts.filter((a) => a.kind === "low_stock").length;
  const exp = alerts.filter((a) => a.kind === "expiring" || a.kind === "expired").length;
  const oldestDisc = disc.reduce<string | null>((m, d) => (!m || (d.detected_at as string) < m ? (d.detected_at as string) : m), null);

  return (
    <div>
      <PageHeader title={`Hello, ${actor?.name?.split(" ")[0] ?? ""}`} subtitle={new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}
        actions={<>
          {can("sale.create") && <LinkButton href="/sell" variant="primary"><ShoppingCart className="size-4" />New bill</LinkButton>}
          {can("stock.move") && <LinkButton href="/stock/move?mode=in"><PackagePlus className="size-4" />Stock in</LinkButton>}
          <LinkButton href="/scan"><ScanLine className="size-4" />Scan</LinkButton>
        </>} />
      {cat.items.length === 0 && !cat.loading ? (
        <Card><Empty title="Welcome! Start by setting up your shop" action={<div className="flex gap-2">
          <LinkButton href="/locations" variant="primary">Add locations</LinkButton><LinkButton href="/products/edit">Add a product</LinkButton>
          <LinkButton href="/products/import">Import products (CSV)</LinkButton></div>}>
          Add your shelves and racks, then your products. Everything works offline once this device has synced.
        </Empty></Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Stat label="Products" value={cat.items.filter((i) => !i.product.archived_at).length} href="/products" />
          <Stat label="Out of stock" value={out} tone={out ? "critical" : "ok"} href="/alerts" />
          <Stat label="Low stock" value={low} tone={low ? "low" : "ok"} href="/alerts" />
          {exp > 0 && <Stat label="Expiring / expired" value={exp} tone="low" href="/alerts" />}
          {disc.length > 0 && <Stat label="Unreconciled sales" value={disc.length} tone="critical" href="/stock/discrepancies"
            hint={oldestDisc ? `Oldest ${Math.round((Date.now() - Date.parse(oldestDisc)) / 86400_000)} day(s)` : undefined} />}
          {sales?.any && can("sale.create") && <Stat label="Sales today (estimate)" value={formatINR(sales.total)} hint={`${sales.bills} bill(s)`} href="/sales" />}
          {(pending > 0 || failed > 0) && <Stat label="Not yet synced" value={pending + failed} tone={failed ? "critical" : "low"} href="/sync"
            hint={failed ? `${failed} need attention` : "Saved on this device"} />}
        </div>
      )}
      {alerts.length > 0 && (
        <Card className="mt-4" title="Needs attention" actions={<Link href="/alerts" className="text-[13px] text-primary hover:underline">All alerts</Link>}>
          <ul className="divide-y divide-line">
            {alerts.slice(0, 8).map((a, i) => (
              <li key={i} className="flex items-center justify-between gap-2 py-2">
                <span>{a.message}</span>
                <Badge tone={a.severity === "critical" ? "critical" : "low"}>{a.kind.replace(/_/g, " ")}</Badge>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <div className="mt-4 grid gap-3 md:grid-cols-3">
        <QuickLink href="/stock" icon={<Boxes className="size-5" />} title="Stock" text="Where everything is, by location and condition" />
        {can("po.create") && <QuickLink href="/purchases" icon={<Truck className="size-5" />} title="Purchases" text="Orders, receiving and supplier returns" />}
        <QuickLink href="/sync" icon={<ScanLine className="size-5" />} title="Sync Centre" text="Pending work, conflicts and recovery export" />
      </div>
    </div>
  );
}

function QuickLink({ href, icon, title, text }: { href: string; icon: React.ReactNode; title: string; text: string }) {
  return (
    <Link href={href} className="flex items-start gap-3 rounded-lg border border-line bg-panel p-4 hover:border-primary/50">
      <span className="text-primary">{icon}</span><span><span className="block font-medium">{title}</span><span className="text-[13px] text-muted">{text}</span></span>
    </Link>
  );
}
