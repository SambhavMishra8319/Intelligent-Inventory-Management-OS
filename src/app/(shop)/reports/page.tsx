"use client";
import { useEffect, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { ProductPicker, ShelfChip } from "@/components/pickers";
import { Badge, Button, Card, Empty, Input, Loading, Notice, PageHeader, Stat, Table, Tabs } from "@/components/ui";
import { useCatalog } from "@/modules/data";
import { todayIST } from "@/modules/alerts";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";
import { formatINR, formatQty } from "@/lib/money";
import { downloadText, toCsv } from "@/lib/csv";

type Tab = "sales" | "top" | "profit" | "cash" | "valuation" | "dues" | "staff" | "item";

export default function ReportsPage() {
  const can = useCan();
  const [tab, setTab] = useState<Tab>("sales");
  const first = todayIST().slice(0, 8) + "01";
  const [from, setFrom] = useState(first); const [to, setTo] = useState(todayIST());
  if (!can("report.view")) return <Notice tone="critical">You do not have permission to view reports.</Notice>;
  const tabs: { value: Tab; label: string }[] = [{ value: "sales", label: "Sales by day" }, { value: "top", label: "Top products" }, { value: "item", label: "Item history" },
    ...(can("cost.view") && can("finance.view") ? [{ value: "profit" as const, label: "Profit" }] : []),
    ...(can("finance.view") ? [{ value: "cash" as const, label: "Cash flow" }, { value: "dues" as const, label: "Dues" }] : []),
    ...(can("cost.view") ? [{ value: "valuation" as const, label: "Stock value" }] : []), ...(can("audit.view") ? [{ value: "staff" as const, label: "Staff activity" }] : [])];
  return (
    <div>
      <PageHeader title="Reports" subtitle="Calculated on the server from synced data. Work not yet synced from any device is not included." />
      <OnlineGate purpose="Reports">{(s) => <>
        <Tabs value={tab} onChange={setTab} items={tabs} />
        {!["valuation", "dues", "item"].includes(tab) && <div className="mb-3 flex gap-2">
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-44" aria-label="From" />
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-44" aria-label="To" /></div>}
        <Report key={tab + from + to} tab={tab} s={s} from={from} to={to} />
      </>}</OnlineGate>
    </div>
  );
}

function useRpc<T>(s: UserSession, fn: string, args: Record<string, unknown> | null) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const key = JSON.stringify(args);
  useEffect(() => {
    if (!args || !fn) return;
    let live = true;
    void s.client.rpc(fn, args).then(({ data: d, error }) => { if (!live) return; if (error) setErr(friendlyError(error)); else setData(d as T); });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s, fn, key]);
  return { data, err };
}

type Csv = (name: string, head: string[], rows: unknown[][]) => React.ReactNode;

function Report({ tab, s, from, to }: { tab: Tab; s: UserSession; from: string; to: string }) {
  const { device } = useShop();
  const shop = device.shopId;
  const fn = { sales: "report_sales_daily", top: "report_top_products", profit: "report_profit", cash: "report_cash_flow", valuation: "report_stock_valuation",
    dues: "report_dues", staff: "report_staff_activity", item: "" }[tab];
  const args = tab === "valuation" ? { p_shop: shop } : tab === "dues" ? { p_org: device.organizationId } : tab === "item" ? null : { p_shop: shop, p_from: from, p_to: to };
  const { data, err } = useRpc<unknown>(s, fn, args);
  if (tab === "item") return <ItemHistory s={s} />;
  if (err) return <Notice tone="critical">{err}</Notice>;
  if (!data) return <Loading />;
  const csv: Csv = (name, head, rows) => <Button size="sm" onClick={() => downloadText(`${name}-${from}-${to}.csv`, toCsv(head, rows))}>Export CSV</Button>;
  if (tab === "sales") {
    const rows = data as { day: string; bills: number; gross_sales: string; revenue: string; tax: string; refunds: string; discounts: string }[];
    return <Card pad={false} title="Sales by day" actions={csv("sales-daily", ["Day", "Bills", "Gross", "Revenue (excl. tax)", "Tax", "Refunds", "Discounts"], rows.map((r) => [r.day, r.bills, r.gross_sales, r.revenue, r.tax, r.refunds, r.discounts]))}>
      <Table head={["Day", "Bills", "Gross sales", "Revenue (excl. tax)", "Tax", "Refunds", "Discounts"]}>{rows.map((r) => <tr key={r.day}><td>{r.day}</td><td className="num">{r.bills}</td>
        <td className="num">{formatINR(r.gross_sales)}</td><td className="num">{formatINR(r.revenue)}</td><td className="num">{formatINR(r.tax)}</td>
        <td className="num">{formatINR(r.refunds)}</td><td className="num">{formatINR(r.discounts)}</td></tr>)}</Table></Card>;
  }
  if (tab === "top") {
    // period-based (D48): sold in the period, less returned in the period, each on its own date
    const rows = (data as { name: string; sold_qty: string; returned_qty: string; qty: string; revenue: string }[]) ?? [];
    return <Card pad={false} title="Top products by revenue" actions={csv("top-products", ["Product", "Sold", "Returned", "Net qty", "Net revenue"],
      rows.map((r) => [r.name, r.sold_qty, r.returned_qty, r.qty, r.revenue]))}>
      <p className="px-4 pt-3 text-[12px] text-muted">Sales made in the period, less returns made in the period (each on the day it happened). Revenue excludes tax.</p>
      <Table head={["Product", "Sold", "Returned", "Net qty", "Net revenue (excl. tax)"]} empty={!rows.length && <Empty title="No sales" />}>
        {rows.map((r, i) => <tr key={i}><td>{r.name}</td><td className="num">{formatQty(r.sold_qty)}</td><td className="num">{formatQty(r.returned_qty)}</td>
          <td className="num">{formatQty(r.qty)}</td><td className="num">{formatINR(r.revenue)}</td></tr>)}</Table></Card>;
  }
  if (tab === "profit") {
    const p = data as { revenue: string; cogs: string; grossProfit: string; provisionalCostLines: number; damagedReturns?: string; inventoryRecovery?: string | null; expenses: string | null; writeOffs: string | null; estimatedNetProfit: string | null };
    return <div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Revenue (excl. tax)" value={formatINR(p.revenue)} /><Stat label="Cost of goods sold" value={formatINR(p.cogs)} /><Stat label="Gross profit" value={formatINR(p.grossProfit)} />
        {p.estimatedNetProfit !== null && <><Stat label="Expenses" value={formatINR(p.expenses)} /><Stat label="Write-offs" value={formatINR(p.writeOffs)} />
          {p.inventoryRecovery != null && <Stat label="Inventory-loss recovery" value={formatINR(p.inventoryRecovery)} />}
          <Stat label="Estimated net profit" value={formatINR(p.estimatedNetProfit)} /></>}
      </div>
      {Number(p.damagedReturns ?? 0) !== 0 && <p className="mt-3 text-[13px] text-muted" data-testid="damaged-returns">Cost of goods includes {formatINR(p.damagedReturns!)} for damaged customer returns. Their cost is not put back, so writing them off later costs nothing.</p>}
      {p.provisionalCostLines > 0 && <div className="mt-3"><Notice tone="low">{p.provisionalCostLines} sale line(s) use a provisional cost (cost missing or sold beyond recorded stock). Profit is an estimate.</Notice></div>}
      <p className="mt-2 text-[12px] text-muted">Estimated figures for management, not accounting statements.</p>
    </div>;
  }
  if (tab === "cash") {
    const c = data as Record<string, string | null>;
    return <div className="grid gap-3 sm:grid-cols-3">{[["Sales received", "salesReceived"], ["Refunds paid", "refundsPaid"], ["Dues received", "customerDuesReceived"],
      ["Expenses paid", "expensesPaid"], ["Supplier payments", "supplierPayments"], ["Net", "net"]].filter(([, k]) => c[k] !== null)
      .map(([l, k]) => <Stat key={k} label={l} value={formatINR(c[k])} />)}</div>;
  }
  if (tab === "valuation") return <Valuation rows={data as never} csv={csv} />;
  if (tab === "dues") {
    const d = data as { customers: { name: string; phone: string; due: string; credit_limit: string }[]; suppliers: { name: string; due: string }[] | null };
    return <div className="grid gap-3 lg:grid-cols-2">
      <Card pad={false} title="Customers owe"><Table head={["Customer", "Phone", "Due", "Limit"]} empty={!d.customers.length && <Empty title="None" />}>
        {d.customers.map((c, i) => <tr key={i}><td>{c.name}</td><td>{c.phone}</td><td className="num">{formatINR(c.due)}</td><td className="num">{formatINR(c.credit_limit)}</td></tr>)}</Table></Card>
      {d.suppliers && <Card pad={false} title="Owed to suppliers"><Table head={["Supplier", "Due"]} empty={!d.suppliers.length && <Empty title="None" />}>
        {d.suppliers.map((c, i) => <tr key={i}><td>{c.name}</td><td className="num">{formatINR(c.due)}</td></tr>)}</Table></Card>}
    </div>;
  }
  const rows = data as { full_name: string; type: string; status: string; n: number }[];
  return <Card pad={false} title="Staff activity (synced operations)" actions={csv("staff-activity", ["Person", "Operation", "Status", "Count"], rows.map((r) => [r.full_name, r.type, r.status, r.n]))}>
    <Table head={["Person", "Operation", "Status", "Count"]} empty={!rows.length && <Empty title="No activity" />}>{rows.map((r, i) => <tr key={i}><td>{r.full_name}</td><td>{r.type}</td>
      <td><Badge tone={r.status.startsWith("applied") ? "ok" : "low"}>{r.status}</Badge></td><td className="num">{r.n}</td></tr>)}</Table></Card>;
}

function Valuation({ rows, csv }: { rows: { variant_id: string; condition: string; qty: string; avg_cost: string; value: string; has_cost?: boolean; pooled_qty?: string | null }[]; csv: Csv }) {
  const cat = useCatalog();
  const total = rows.reduce((t, r) => t + Number(r.value), 0);
  return <Card pad={false} title={`Stock value ${formatINR(total.toFixed(2))} (at average cost)`}
    actions={csv("stock-value", ["Product", "Condition", "Qty", "Avg cost", "Value"], rows.map((r) => [cat.byVariant.get(r.variant_id)?.label, r.condition, r.qty, r.avg_cost, r.value]))}>
    <Table head={["Product", "Condition", "Qty", "Average cost", "Value"]}>{rows.map((r, i) => <tr key={i}><td>{cat.byVariant.get(r.variant_id)?.label}</td><td>{r.condition}{Number(r.pooled_qty ?? 0) > 0 && <span className="text-[12px] text-muted"> (includes damaged customer returns, valued at their pool cost)</span>}</td>
      <td className="num">{formatQty(r.qty)}</td><td className="num">{r.has_cost === false || (r.has_cost === undefined && !Number(r.avg_cost)) ? <Badge tone="low">no cost</Badge> : formatINR(r.avg_cost)}</td>
      <td className="num">{formatINR(r.value)}</td></tr>)}</Table></Card>;
}

const MOVE: Record<string, string> = { opening: "Opening stock", stock_in: "Stock in", stock_out: "Stock out", receipt: "Goods receipt",
  purchase_return: "Return to supplier", transfer: "Move", condition: "Condition change", adjust_out: "Adjustment", count_loss: "Count: missing",
  found_stock: "Found stock", sale: "Sale", sale_shortfall: "Sale (short)", sale_return: "Customer return", write_off: "Write-off" };
const LATE_MS = 15 * 60_000;

interface HistRow { entry_no: number; occurred_at: string; created_at: string; txn_type: string; qty: string;
  from_location_id: string | null; from_condition: string | null; to_location_id: string | null; to_condition: string | null;
  reference: string | null; reason: string | null; user_name: string | null;
  total_before: string; total_after: string; from_before: string | null; from_after: string | null; to_before: string | null; to_after: string | null }

/** D60: newest business event first (when it happened on the device, then the server's order), with before → after quantities. */
function ItemHistory({ s }: { s: UserSession }) {
  const { device } = useShop();
  const [variant, setVariant] = useState<{ id: string; label: string } | null>(null);
  const { data, err } = useRpc<HistRow[]>(s, "report_item_history", variant ? { p_shop: device.shopId, p_variant: variant.id, p_limit: 500 } : null);
  const when = (t: string) => new Date(t).toLocaleString("en-IN");
  const ba = (b: string | null, a: string | null) => b === null || a === null ? "" : `${formatQty(b)} → ${formatQty(a)}`;
  const place = (loc: string | null, cond: string | null, b: string | null, a: string | null) => loc &&
    <><ShelfChip locationId={loc} /> {cond !== "sellable" && cond} <span className="num text-[12px] text-muted" data-testid="place-qty">{ba(b, a)}</span></>;
  return <div>
    <div className="mb-3 max-w-md"><ProductPicker onPick={(i) => setVariant({ id: i.variant.id, label: i.label })} placeholder="Choose a product…" /></div>
    {variant && (err ? <Notice tone="critical">{err}</Notice> : !data ? <Loading /> :
      <Card pad={false} title={`Ledger: ${variant.label}`}
        actions={<Button size="sm" onClick={() => downloadText(`item-history-${variant.label}.csv`, toCsv(
          ["When", "Recorded on server", "Movement", "Qty", "From", "From condition", "From before", "From after", "To", "To condition", "To before", "To after",
           "Shop before", "Shop after", "Reference", "By"],
          data.map((r) => [r.occurred_at, r.created_at, MOVE[r.txn_type] ?? r.txn_type, r.qty, r.from_location_id, r.from_condition, r.from_before, r.from_after,
            r.to_location_id, r.to_condition, r.to_before, r.to_after, r.total_before, r.total_after, r.reference ?? r.reason, r.user_name])))}>Export CSV</Button>}>
        <p className="px-3 pt-2 text-[12px] text-muted">In the order things happened. Quantities are this product&apos;s stock before → after each movement: the whole shop, and each shelf and condition.</p>
        <Table head={["When", "Movement", "Qty", "Shop stock", "From", "To", "Reference", "By"]} empty={!data.length && <Empty title="No movements" />}>
          {data.map((r) => { const late = Date.parse(r.created_at) - Date.parse(r.occurred_at) > LATE_MS; return (
            <tr key={r.entry_no} data-testid="history-row">
              <td>{when(r.occurred_at)}{late && <div className="text-[12px] text-muted">recorded {when(r.created_at)}</div>}</td>
              <td>{MOVE[r.txn_type] ?? r.txn_type.replace(/_/g, " ")}</td><td className="num">{formatQty(r.qty)}</td>
              <td className="num" data-testid="shop-qty">{ba(r.total_before, r.total_after)}{Number(r.total_before) < 0 && <div className="text-[12px] text-muted">recorded late</div>}</td>
              <td>{place(r.from_location_id, r.from_condition, r.from_before, r.from_after)}</td>
              <td>{place(r.to_location_id, r.to_condition, r.to_before, r.to_after)}</td>
              <td>{r.reference ?? r.reason ?? ""}</td><td>{r.user_name}</td></tr>); })}</Table></Card>)}
  </div>;
}
