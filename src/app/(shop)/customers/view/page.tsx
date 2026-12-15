"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Pencil, Wallet } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { PartyForm } from "@/components/party";
import { Button, Card, Empty, Field, Input, Loading, Modal, Notice, PageHeader, Select, Stat, Table, toast, useSubmitOnce } from "@/components/ui";
import { useCustomerDues, useRow, useRows } from "@/modules/data";
import { customerPayment } from "@/modules/ops";
import { formatINR, parseMoney, toUnits } from "@/lib/money";

export default function CustomerView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const { commit } = useShop();
  const c = useRow("customers", id);
  const dues = useCustomerDues();
  const sales = (useRows("sales") ?? []).filter((s) => s.customer_id === id).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const pays = (useRows("customer_payments") ?? []).filter((p) => p.customer_id === id).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const [edit, setEdit] = useState(false);
  const [pay, setPay] = useState(false);
  const saving = useSubmitOnce();
  const [amount, setAmount] = useState(""); const [method, setMethod] = useState("cash"); const [ref, setRef] = useState("");
  if (c === undefined) return <Loading />;
  if (!c) return <Notice tone="critical" title="Customer not found" />;
  const due = dues.get(id) ?? "0.00";
  return (
    <div>
      <PageHeader title={c.name as string} subtitle={[c.phone, c.email, c.gstin && `GSTIN ${c.gstin}`].filter(Boolean).join(" · ")}
        actions={<>{can("customer.edit") && <Button onClick={() => setEdit(true)}><Pencil className="size-4" />Edit</Button>}
          {can("sale.create") && <Button variant="primary" onClick={() => setPay(true)}><Wallet className="size-4" />Receive payment</Button>}</>} />
      <div className="mb-3 grid gap-3 sm:grid-cols-3">
        <Stat label="Due" value={formatINR(due)} tone={toUnits(due) > 0n ? "low" : "ok"} hint="Includes work not yet synced" />
        <Stat label="Credit limit" value={formatINR(c.credit_limit as string)} />
        <Stat label="Bills" value={sales.length} />
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <Card title="Bills" pad={false}><Table head={["Bill", "Date", "Total", "On credit"]} empty={!sales.length && <Empty title="No bills" />}>
          {sales.map((s) => <tr key={s.id}><td><Link className="hover:underline" href={`/sales/view?id=${s.id}`}>{s.document_no as string}</Link></td>
            <td>{new Date(s.occurred_at as string).toLocaleDateString("en-IN")}</td><td className="num">{formatINR(s.grand_total as string)}</td>
            <td className="num">{toUnits(String(s.credit_total ?? 0)) > 0n ? formatINR(s.credit_total as string) : ""}</td></tr>)}</Table></Card>
        <Card title="Payments received" pad={false}><Table head={["Date", "Method", "Amount", "Reference"]} empty={!pays.length && <Empty title="No payments" />}>
          {pays.map((p) => <tr key={p.id}><td>{new Date(p.occurred_at as string).toLocaleDateString("en-IN")}</td><td className="uppercase">{p.method as string}</td>
            <td className="num">{formatINR(p.amount as string)}</td><td>{p.reference as string}</td></tr>)}</Table></Card>
      </div>
      {edit && <PartyForm kind="customer" current={c} open onClose={() => setEdit(false)} />}
      <Modal open={pay} onClose={() => setPay(false)} title="Receive payment" footer={<><Button onClick={() => setPay(false)}>Cancel</Button>
        <Button variant="primary" busy={saving.busy} disabled={!parseMoney(amount, false)} onClick={() => saving.run(async () => {
          try { await commit(customerPayment(id, parseMoney(amount, false)!, method, ref.trim())); toast.ok("Saved on this device."); setPay(false); setAmount(""); setRef(""); }
          catch (e) { toast.error(String((e as Error).message ?? e)); } })}>Save</Button></>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Amount (₹)">{(i) => <Input id={i} value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} autoFocus />}</Field>
          <Field label="Method">{(i) => <Select id={i} value={method} onChange={(e) => setMethod(e.target.value)}><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank">Bank transfer</option></Select>}</Field>
          <Field label="Reference" className="sm:col-span-2">{(i) => <Input id={i} value={ref} onChange={(e) => setRef(e.target.value)} />}</Field>
        </div>
      </Modal>
    </div>
  );
}
