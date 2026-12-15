"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Pencil, Plus } from "lucide-react";
import { useCan } from "@/components/app";
import { PartyForm } from "@/components/party";
import { Badge, Button, Card, Empty, LinkButton, Loading, Notice, PageHeader, Table } from "@/components/ui";
import { useRow, useRows } from "@/modules/data";
import { useCosts } from "@/modules/costs";
import { formatINR, fromUnits, toUnits } from "@/lib/money";

export default function SupplierView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const s = useRow("suppliers", id);
  const pos = (useRows("purchase_orders") ?? []).filter((p) => p.supplier_id === id).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const invoices = (useCosts<{ id: string; supplier_id: string; invoice_no: string; invoice_date: string; due_date: string | null; amount: string }>("purchase_invoices") ?? []).filter((i) => i.supplier_id === id);
  const payments = (useCosts<{ supplier_id: string; amount: string }>("supplier_payments") ?? []).filter((p) => p.supplier_id === id);
  const returns = (useCosts<{ supplier_id: string; amount: string }>("purchase_return_costs") ?? []).filter((p) => p.supplier_id === id);
  const credits = (useCosts<{ supplier_id: string; amount: string }>("supplier_return_credits") ?? []).filter((p) => p.supplier_id === id);
  const [edit, setEdit] = useState(false);
  if (s === undefined) return <Loading />;
  if (!s) return <Notice tone="critical" title="Supplier not found" />;
  const owed = fromUnits(invoices.reduce((t, i) => t + toUnits(i.amount), 0n) - payments.reduce((t, p) => t + toUnits(p.amount), 0n) - returns.reduce((t, r) => t + toUnits(r.amount), 0n) - credits.reduce((t, r) => t + toUnits(r.amount), 0n));
  return (
    <div>
      <PageHeader title={s.name as string} subtitle={[s.contact_name, s.phone, s.email, s.gstin && `GSTIN ${s.gstin}`].filter(Boolean).join(" · ")}
        actions={<>{can("supplier.edit") && <Button onClick={() => setEdit(true)}><Pencil className="size-4" />Edit</Button>}
          {can("po.create") && <LinkButton href={`/purchases/edit?supplier=${id}`} variant="primary"><Plus className="size-4" />New order</LinkButton>}</>} />
      {can("cost.view") && invoices.length > 0 && <Card className="mb-3" title="Amount owed (from encrypted cost data)"><p className="num text-[22px] font-semibold">{formatINR(owed)}</p>
        <p className="text-[13px] text-muted">Invoices minus payments, returns and confirmed credits. Record invoices and payments under Money.</p></Card>}
      <Card title="Purchase orders" pad={false}>
        <Table head={["Order", "Date", "Status"]} empty={!pos.length && <Empty title="No orders yet" />}>
          {pos.map((p) => <tr key={p.id}><td><Link className="hover:underline" href={`/purchases/view?id=${p.id}`}>{p.po_no as string}</Link></td>
            <td>{new Date(p.occurred_at as string).toLocaleDateString("en-IN")}</td><td><Badge>{String(p.status).replace("_", " ")}</Badge></td></tr>)}
        </Table>
      </Card>
      {edit && <PartyForm kind="supplier" current={s} open onClose={() => setEdit(false)} />}
    </div>
  );
}
