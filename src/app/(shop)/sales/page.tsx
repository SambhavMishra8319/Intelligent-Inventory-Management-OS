"use client";
import { businessDate } from "@/lib/dates";
import { useState } from "react";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { Plus } from "lucide-react";
import { useApp, useCan } from "@/components/app";
import { Badge, Card, Empty, Input, LinkButton, PageHeader, Table } from "@/components/ui";
import { useRows } from "@/modules/data";
import { formatINR, fromUnits, toUnits } from "@/lib/money";
import { downloadText, toCsv } from "@/lib/csv";

export default function SalesPage() {
  const { db } = useApp();
  const can = useCan();
  const sales = useRows("sales");
  const customers = useRows("customers");
  const pendingIds = useLiveQuery(async () => new Set((await db!.outbox.where("type").equals("sale.complete").toArray())
    .filter((o) => o.status !== "synced").map((o) => (o.envelope?.payload as { saleId?: string })?.saleId)), [db]) ?? new Set();
  const today = businessDate();
  const [from, setFrom] = useState(today); const [to, setTo] = useState(today); const [q, setQ] = useState("");
  const name = (id: unknown) => customers?.find((c) => c.id === id)?.name as string | undefined;
  const list = (sales ?? []).filter((s) => { const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(s.occurred_at as string)); return d >= from && d <= to; })
    .filter((s) => !q || String(s.document_no).toLowerCase().includes(q.toLowerCase()) || (name(s.customer_id) ?? "").toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const total = fromUnits(list.reduce((t, s) => t + toUnits(String(s.grand_total)), 0n));
  return (
    <div>
      <PageHeader title="Sales" subtitle={`${list.length} bill(s) · ${formatINR(total)}`} actions={can("sale.create") && <LinkButton href="/sell" variant="primary"><Plus className="size-4" />New bill</LinkButton>} />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" aria-label="From" />
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" aria-label="To" />
          <Input placeholder="Bill no. or customer" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search sales" />
          <div className="flex-1" />
          <button className="text-[13px] text-primary hover:underline" onClick={() => downloadText(`sales-${from}-${to}.csv`, toCsv(["Bill", "Date", "Customer", "Taxable", "Tax", "Total", "Paid", "Credit"],
            list.map((s) => [s.document_no, s.occurred_at, name(s.customer_id) ?? "", s.taxable_total, s.tax_total, s.grand_total, s.paid_total, s.credit_total])))}>Export CSV</button>
        </div>
        <Table head={["Bill", "Time", "Customer", "Total", ""]} empty={!list.length && <Empty title="No bills in this period" />}>
          {list.map((s) => (
            <tr key={s.id}>
              <td><Link className="font-medium hover:underline" href={`/sales/view?id=${s.id}`}>{s.document_no as string}</Link></td>
              <td>{new Date(s.occurred_at as string).toLocaleString("en-IN", { dateStyle: "short", timeStyle: "short" })}</td>
              <td>{name(s.customer_id) ?? <span className="text-muted">Walk-in</span>}</td>
              <td className="num">{formatINR(s.grand_total as string)}</td>
              <td>{pendingIds.has(s.id) && <Badge tone="info">not synced</Badge>}{Array.isArray(s.issues) && s.issues.length > 0 && <Badge tone="low">{s.issues.length} issue(s)</Badge>}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}
