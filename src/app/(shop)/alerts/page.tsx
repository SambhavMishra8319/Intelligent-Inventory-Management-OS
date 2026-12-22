"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp, useCan } from "@/components/app";
import { Badge, Card, Empty, LinkButton, Loading, PageHeader, Table, Tabs } from "@/components/ui";
import { useAlerts, useAlertsReady, useAvailable, todayIST } from "@/modules/alerts";
import { useCatalog, useRows } from "@/modules/data";
import { smartReorder } from "@/modules/domain";
import { formatQty } from "@/lib/money";
import { downloadText, toCsv } from "@/lib/csv";

export default function AlertsPage() {
  const can = useCan();
  const alerts = useAlerts();
  const ready = useAlertsReady();
  const cat = useCatalog();
  const [tab, setTab] = useState<"alerts" | "reorder">("alerts");
  return (
    <div>
      <PageHeader title="Alerts" subtitle="Worked out on this device, so they also work offline." actions={can("po.create") && <LinkButton href="/purchases/edit" variant="primary">New purchase order</LinkButton>} />
      <Tabs value={tab} onChange={setTab} items={[{ value: "alerts", label: `Alerts (${alerts.length})` }, { value: "reorder", label: "Reorder suggestions" }]} />
      {!ready ? <Loading /> : tab === "alerts" ? (
        <Card pad={false}>
          <Table head={["", "Alert", "Product", "Suggested order"]} empty={!alerts.length && <Empty title="Nothing needs attention">Set minimum stock on products to get low-stock alerts.</Empty>}>
            {alerts.map((a, i) => <tr key={i}><td><Badge tone={a.severity === "critical" ? "critical" : "low"}>{a.kind.replace(/_/g, " ")}</Badge></td><td>{a.message}</td>
              <td><Link className="text-primary hover:underline" href={a.kind === "discrepancy" ? "/stock/discrepancies" : `/products/view?id=${cat.byVariant.get(a.variantId)?.product.id}`}>Open</Link></td>
              <td className="num">{a.suggest ? formatQty(a.suggest) : ""}</td></tr>)}
          </Table>
        </Card>
      ) : <Reorder />}
    </div>
  );
}

/** ROADMAP 5c: velocity-based reorder from local sales history; falls back to the minimum-stock rule. */
function Reorder() {
  const { db, device } = useApp();
  const cat = useCatalog();
  const { available } = useAvailable();
  const settings = useRows("shop_variant_settings");
  const suppliers = useRows("suppliers");
  const data = useLiveQuery(async () => {
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const sales = (await db!.entity("sales").toArray());
    const firstSale = sales.reduce<string | null>((m, s) => (!m || (s.occurred_at as string) < m ? (s.occurred_at as string) : m), null);
    const recent = new Map(sales.filter((s) => (s.occurred_at as string) >= since).map((s) => [s.id, s.occurred_at as string]));
    const items = (await db!.entity("sale_items").toArray()).filter((i) => recent.has(i.sale_id as string));
    const pos = (await db!.entity("purchase_orders").toArray()).filter((p) => ["draft", "approved", "partially_received"].includes(p.status as string));
    const poItems = (await db!.entity("purchase_order_items").toArray()).filter((i) => pos.some((p) => p.id === i.po_id));
    return { items, recent, firstSale, poItems };
  }, [db]);
  const rows = useMemo(() => {
    if (!data) return [];
    const sold = new Map<string, number>(), days = new Map<string, Set<string>>();
    for (const i of data.items) {
      const v = i.variant_id as string;
      sold.set(v, (sold.get(v) ?? 0) + Number(i.qty) - Number(i.qty_returned ?? 0));
      const d = (data.recent.get(i.sale_id as string) ?? "").slice(0, 10);
      days.set(v, (days.get(v) ?? new Set()).add(d));
    }
    const onOrder = new Map<string, number>();
    for (const i of data.poItems) onOrder.set(i.variant_id as string, (onOrder.get(i.variant_id as string) ?? 0) + Number(i.qty_ordered) - Number(i.qty_received));
    const historyDays = data.firstSale ? Math.floor((Date.parse(todayIST()) - Date.parse(data.firstSale.slice(0, 10))) / 86400_000) : 0;
    const lead = Math.max(1, Math.round((suppliers ?? []).filter((s) => !s.archived_at).reduce((t, s) => t + Number(s.lead_time_days ?? 7), 0) / Math.max(1, (suppliers ?? []).filter((s) => !s.archived_at).length)) || 7);
    return cat.items.filter((i) => !i.product.archived_at && !i.variant.archived_at).map((i) => {
      const s = settings?.find((x) => x.variant_id === i.variant.id && x.shop_id === device?.shopId);
      const avail = Number(available.get(i.variant.id) ?? 0);
      // days in stock: whole window if there is stock now, otherwise only the days it sold (documented approximation)
      const inStock = avail > 0 ? 30 : days.get(i.variant.id)?.size ?? 0;
      const r = smartReorder({ available: avail, pendingOnOrder: onOrder.get(i.variant.id) ?? 0, minStock: Number(s?.min_stock ?? 0), reorderQty: Number(s?.reorder_qty ?? 0),
        leadTimeDays: lead, coverDays: 14, netSold30: sold.get(i.variant.id) ?? 0, daysInStock30: inStock, historyDays });
      return { i, r };
    }).filter((x) => x.r.suggest > 0).sort((a, b) => b.r.suggest - a.r.suggest);
  }, [data, cat.items, settings, available, suppliers, device?.shopId]);
  return (
    <Card pad={false} title="Suggested orders" actions={<button className="text-[13px] text-primary hover:underline" onClick={() => downloadText("reorder.csv",
      toCsv(["Product", "SKU", "Available+ordered", "Sold per day", "Reorder point", "Suggest", "Rule"], rows.map(({ i, r }) => [i.label, i.variant.sku, r.position, r.velocity, r.reorderPoint, r.suggest, r.rule])))}>Export CSV</button>}>
      <p className="px-3 pt-2 text-[12px] text-muted">Reorder point = max(minimum stock, daily sales × supplier lead time). Suggestion covers 14 more days. Under 14 days of history: minimum-stock rule.</p>
      <Table head={["Product", "Available + on order", "Sold / day", "Reorder point", "Suggested", "Rule"]} empty={!rows.length && <Empty title="No reorder needed" />}>
        {rows.map(({ i, r }) => <tr key={i.variant.id}><td>{i.label}</td><td className="num">{formatQty(String(r.position))}</td><td className="num">{r.velocity || ""}</td>
          <td className="num">{formatQty(String(r.reorderPoint))}</td><td className="num font-semibold">{formatQty(String(r.suggest))}</td>
          <td><Badge tone={r.rule === "velocity" ? "info" : "neutral"}>{r.rule === "velocity" ? "sales rate" : "minimum"}</Badge></td></tr>)}
      </Table>
    </Card>
  );
}
