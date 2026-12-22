"use client";
import { VaultUnlockInline } from "@/components/vault-unlock";
import { useMemo, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { Badge, Button, Card, ConfirmButton, Empty, Field, Input, Modal, Notice, PageHeader, Select, Stat, Table, Tabs, toast, useSubmitOnce } from "@/components/ui";
import { useCustomerDues, useRows } from "@/modules/data";
import { useCosts, usePendingCostOps, useVaultUnlocked } from "@/modules/costs";
import { costSupplierCredit, costSupplierPayment, expenseCreate, expenseReverse, upsertEntity } from "@/modules/ops";
import { todayIST } from "@/modules/alerts";
import { formatINR, fromUnits, parseMoney, toUnits } from "@/lib/money";
import { uuidv7 } from "@/lib/ids";
import { downloadText, toCsv } from "@/lib/csv";

const METHODS = ["cash", "upi", "card", "bank", "cheque"];
const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(iso));

export default function MoneyPage() {
  const can = useCan();
  const [tab, setTab] = useState<"today" | "expenses" | "dues" | "suppliers">("today");
  if (!can("finance.view") && !can("expense.create")) return <Notice tone="critical">You do not have access to money screens.</Notice>;
  return (
    <div>
      <PageHeader title="Money" subtitle="From data on this device, including work not yet synced. Official figures are the online reports." />
      <Tabs value={tab} onChange={setTab} items={[{ value: "today", label: "Day summary" }, { value: "expenses", label: "Expenses" },
        ...(can("finance.view") ? [{ value: "dues" as const, label: "Customer dues" }] : []), ...(can("cost.view") ? [{ value: "suppliers" as const, label: "Supplier bills" }] : [])]} />
      {tab === "today" && <DaySummary />}
      {tab === "expenses" && <Expenses />}
      {tab === "dues" && <Dues />}
      {tab === "suppliers" && <SupplierBills />}
    </div>
  );
}

function DaySummary() {
  const [day, setDay] = useState(todayIST());
  const salePays = useRows("sale_payments"), custPays = useRows("customer_payments"), expenses = useRows("expenses"), sales = useRows("sales");
  const s = useMemo(() => {
    const by = new Map<string, bigint>();
    const add = (m: string, v: bigint) => by.set(m, (by.get(m) ?? 0n) + v);
    // money received and paid back; "credit" is not money (a sale on credit, or a refund that reduces the customer's due)
    for (const p of salePays ?? []) if (p.method !== "credit" && p.occurred_at && dayOf(p.occurred_at as string) === day)
      add(p.method as string, (p.kind === "refund" ? -1n : 1n) * toUnits(String(p.amount)));
    for (const p of custPays ?? []) if (dayOf(p.occurred_at as string) === day) add(p.method as string, toUnits(String(p.amount)));
    let exp = 0n, expCash = 0n;
    for (const e of expenses ?? []) if (e.expense_date === day) { exp += toUnits(String(e.amount)); if (e.paid_via === "cash") expCash += toUnits(String(e.amount)); }
    const daySales = (sales ?? []).filter((x) => dayOf(x.occurred_at as string) === day);
    return { by, exp, expCash, bills: daySales.length, total: daySales.reduce((t, x) => t + toUnits(String(x.grand_total)), 0n) };
  }, [salePays, custPays, expenses, sales, day]);
  const cashIn = s.by.get("cash") ?? 0n;
  return (
    <div>
      <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} className="mb-3 w-44" aria-label="Day" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Sales" value={formatINR(fromUnits(s.total))} hint={`${s.bills} bill(s)`} />
        <Stat label="Cash received (net)" value={formatINR(fromUnits(cashIn))} />
        <Stat label="Expenses" value={formatINR(fromUnits(s.exp))} hint={`${formatINR(fromUnits(s.expCash))} in cash`} />
        <Stat label="Expected cash change" value={formatINR(fromUnits(cashIn - s.expCash))} hint="Cash in minus cash expenses" />
      </div>
      <Card className="mt-3" title="Received by method"><ul className="grid gap-1 sm:grid-cols-3">{[...s.by].map(([m, v]) => <li key={m} className="flex justify-between rounded bg-surface px-3 py-2"><span className="uppercase">{m}</span><span className="num">{formatINR(fromUnits(v))}</span></li>)}
        {!s.by.size && <li className="text-muted">Nothing received.</li>}</ul></Card>
    </div>
  );
}

function Expenses() {
  const can = useCan();
  const { device, commit } = useShop();
  const expenses = useRows("expenses"), cats = useRows("expense_categories");
  const [add, setAdd] = useState(false);
  const saving = useSubmitOnce();
  const [f, setF] = useState({ categoryId: "", amount: "", paidVia: "cash", expenseDate: todayIST(), payee: "", note: "" });
  // edits apply to the latest form: "Add" for a category may finish between a keystroke and the last render
  const patch = (p: Partial<typeof f>) => setF((cur) => ({ ...cur, ...p }));
  const [newCat, setNewCat] = useState("");
  const month = todayIST().slice(0, 7);
  const [m, setM] = useState(month);
  const list = (expenses ?? []).filter((e) => String(e.expense_date).startsWith(m)).sort((a, b) => String(b.expense_date).localeCompare(String(a.expense_date)));
  const reversed = new Set((expenses ?? []).filter((e) => e.reversal_of).map((e) => e.reversal_of));
  const catName = (id: unknown) => cats?.find((c) => c.id === id)?.name as string;
  const total = fromUnits(list.reduce((t, e) => t + toUnits(String(e.amount)), 0n));
  const err = !f.categoryId ? "Choose a category." : !parseMoney(f.amount, false) ? "Enter the amount." : null;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="month" value={m} onChange={(e) => setM(e.target.value)} className="w-44" aria-label="Month" />
        <span className="text-muted">Total {formatINR(total)}</span><div className="flex-1" />
        <button className="text-[13px] text-primary hover:underline" onClick={() => downloadText(`expenses-${m}.csv`, toCsv(["Date", "Category", "Amount", "Paid via", "Payee", "Note"],
          list.map((e) => [e.expense_date, catName(e.category_id), e.amount, e.paid_via, e.payee, e.note])))}>Export CSV</button>
        {can("expense.create") && <Button variant="primary" onClick={() => setAdd(true)}><Plus className="size-4" />Add expense</Button>}
      </div>
      <Card pad={false}><Table head={["Date", "Category", "Payee", "Paid via", "Amount", ""]} empty={!list.length && <Empty title="No expenses this month" />}>
        {list.map((e) => <tr key={e.id}><td>{e.expense_date as string}</td><td>{catName(e.category_id)}</td><td>{e.payee as string}<div className="text-[12px] text-muted">{e.note as string}</div></td>
          <td className="uppercase">{e.paid_via as string}</td><td className="num">{formatINR(e.amount as string)}</td>
          <td className="text-right">{e.reversal_of ? <Badge>reversal</Badge> : reversed.has(e.id) ? <Badge>reversed</Badge> : can("finance.view") &&
            <ConfirmButton needReason confirm="Reverse this expense? A negative entry is added; nothing is deleted." onConfirm={async (r) => { await commit(expenseReverse(e, r)); toast.ok("Saved on this device."); }}>Reverse</ConfirmButton>}</td></tr>)}
      </Table></Card>
      <Modal open={add} onClose={() => setAdd(false)} title="Add expense" footer={<><Button onClick={() => setAdd(false)}>Cancel</Button>
        <Button variant="primary" busy={saving.busy} disabled={!!err} onClick={() => saving.run(async () => {
          try {
            await commit(expenseCreate({ ...f, amount: parseMoney(f.amount, false)!, payee: f.payee.trim(), note: f.note.trim() }, device.shopId));
            toast.ok("Saved on this device."); setAdd(false); patch({ amount: "", payee: "", note: "" });
          } catch (e) { toast.error(String((e as Error).message ?? e)); } })}>Save</Button></>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Category">{(i) => <Select id={i} value={f.categoryId} onChange={(e) => patch({ categoryId: e.target.value })}><option value="">Choose</option>
            {(cats ?? []).filter((c) => !c.archived_at).map((c) => <option key={c.id} value={c.id}>{c.name as string}</option>)}</Select>}</Field>
          {can("finance.view") && <Field label="New category">{(i) => <div className="flex gap-1"><Input id={i} value={newCat} onChange={(e) => setNewCat(e.target.value)} />
            <Button disabled={!newCat.trim()} onClick={async () => { const id = uuidv7(); await commit(upsertEntity("expense_category.upsert", "expense_categories", null, id, { name: newCat.trim() }, `Add category ${newCat}`)!); patch({ categoryId: id }); setNewCat(""); }}>Add</Button></div>}</Field>}
          <Field label="Amount (₹)">{(i) => <Input id={i} value={f.amount} inputMode="decimal" onChange={(e) => patch({ amount: e.target.value })} />}</Field>
          <Field label="Paid via">{(i) => <Select id={i} value={f.paidVia} onChange={(e) => patch({ paidVia: e.target.value })}>{METHODS.map((x) => <option key={x}>{x}</option>)}</Select>}</Field>
          <Field label="Date">{(i) => <Input id={i} type="date" value={f.expenseDate} onChange={(e) => patch({ expenseDate: e.target.value })} />}</Field>
          <Field label="Paid to">{(i) => <Input id={i} value={f.payee} onChange={(e) => patch({ payee: e.target.value })} />}</Field>
          <Field label="Note" className="sm:col-span-2">{(i) => <Input id={i} value={f.note} onChange={(e) => patch({ note: e.target.value })} />}</Field>
        </div>
      </Modal>
    </div>
  );
}

function Dues() {
  const customers = useRows("customers");
  const dues = useCustomerDues();
  const list = (customers ?? []).map((c) => ({ c, due: dues.get(c.id) ?? "0.00" })).filter((x) => toUnits(x.due) !== 0n).sort((a, b) => Number(b.due) - Number(a.due));
  const total = fromUnits(list.reduce((t, x) => t + toUnits(x.due), 0n));
  return (
    <Card pad={false} title={`Total due ${formatINR(total)}`}>
      <Table head={["Customer", "Phone", "Due", "Limit"]} empty={!list.length && <Empty title="No customer dues" />}>
        {list.map(({ c, due }) => <tr key={c.id}><td><Link className="hover:underline" href={`/customers/view?id=${c.id}`}>{c.name as string}</Link></td><td>{c.phone as string}</td>
          <td className="num">{formatINR(due)}</td><td className="num">{formatINR(c.credit_limit as string)}{toUnits(due) > toUnits(String(c.credit_limit)) && <Badge tone="critical">over</Badge>}</td></tr>)}
      </Table>
    </Card>
  );
}

function SupplierBills() {
  const { commit } = useShop();
  const unlocked = useVaultUnlocked();
  const suppliers = useRows("suppliers");
  const invoices = useCosts<{ id: string; supplier_id: string; invoice_no: string; invoice_date: string; due_date: string | null; amount: string }>("purchase_invoices") ?? [];
  const payments = useCosts<{ id: string; supplier_id: string; amount: string; paid_at: string; method: string; reference: string }>("supplier_payments") ?? [];
  const returnCosts = useCosts<{ id: string; supplier_id: string; amount: string }>("purchase_return_costs") ?? [];
  const credits = useCosts<{ id: string; supplier_id: string; return_id: string; amount: string; credit_date: string }>("supplier_return_credits") ?? [];
  const pendingCredits = usePendingCostOps<{ returnId: string; amount: string }>("cost.supplier_credit");
  // saved here, not yet confirmed by the server: counted in "Owed" and marked, so a bill is not entered or paid twice (D63)
  const pendingInvoices = usePendingCostOps<{ id: string; supplierId: string; invoiceNo: string; invoiceDate: string; amount: string }>("cost.purchase_invoice")
    .filter((p) => !invoices.some((i) => i.id === p.id));
  const pendingPayments = usePendingCostOps<{ id: string; supplierId: string; amount: string }>("cost.supplier_payment").filter((p) => !payments.some((x) => x.id === p.id));
  const returns = useRows("purchase_returns");
  const returnLines = useRows("purchase_return_items");
  const [pay, setPay] = useState<{ supplierId: string; amount: string; method: string; reference: string } | null>(null);
  const [cr, setCr] = useState<{ returnId: string; supplierId: string; amount: string; creditDate: string; reference: string } | null>(null);
  const saving = useSubmitOnce();
  if (!unlocked) return <VaultUnlockInline what="supplier bill data" />;
  const name = (id: string) => suppliers?.find((s) => s.id === id)?.name as string;
  const owed = new Map<string, bigint>();
  for (const i of invoices) owed.set(i.supplier_id, (owed.get(i.supplier_id) ?? 0n) + toUnits(i.amount));
  for (const p of payments) owed.set(p.supplier_id, (owed.get(p.supplier_id) ?? 0n) - toUnits(p.amount));
  for (const r of returnCosts) owed.set(r.supplier_id, (owed.get(r.supplier_id) ?? 0n) - toUnits(r.amount));
  for (const x of credits) owed.set(x.supplier_id, (owed.get(x.supplier_id) ?? 0n) - toUnits(x.amount));
  for (const i of pendingInvoices) owed.set(i.supplierId, (owed.get(i.supplierId) ?? 0n) + toUnits(i.amount));
  for (const p of pendingPayments) owed.set(p.supplierId, (owed.get(p.supplierId) ?? 0n) - toUnits(p.amount));
  const waiting = new Set([...pendingInvoices, ...pendingPayments].map((x) => x.supplierId));
  const allInvoices = [...invoices.map((i) => ({ ...i, pending: false })), ...pendingInvoices.map((p) => ({ id: p.id, supplier_id: p.supplierId, invoice_no: p.invoiceNo,
    invoice_date: p.invoiceDate, amount: p.amount, pending: true }))].sort((a, b) => b.invoice_date.localeCompare(a.invoice_date));
  // returns of damaged customer returns: no automatic credit; the supplier's confirmed credits are recorded here (D51)
  const recovery = (returns ?? []).filter((r) => (returnLines ?? []).some((l) => l.return_id === r.id && l.recovery))
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const creditedFor = (rid: string) => credits.filter((x) => x.return_id === rid).reduce((t, x) => t + toUnits(x.amount), 0n);
  const pendingFor = (rid: string) => pendingCredits.filter((x) => x.returnId === rid).reduce((t, x) => t + toUnits(x.amount), 0n);
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card title="Owed to suppliers" pad={false}><Table head={["Supplier", "Owed", ""]} empty={!owed.size && <Empty title="No supplier bills recorded" />}>
        {[...owed].map(([sid, v]) => <tr key={sid}><td>{name(sid)}</td><td className="num">{formatINR(fromUnits(v))}{waiting.has(sid) && <> <Badge tone="low">includes entries waiting to sync</Badge></>}</td>
          <td className="text-right"><Button size="sm" onClick={() => setPay({ supplierId: sid, amount: v > 0n ? fromUnits(v) : "", method: "bank", reference: "" })}>Record payment</Button></td></tr>)}
      </Table></Card>
      {recovery.length > 0 && <Card className="lg:col-span-2" title="Returns of damaged customer returns: supplier credit" pad={false}>
        <p className="px-3 pt-2 text-[13px] text-muted">These went back at no value, so nothing was credited automatically. Record each credit the supplier confirms; it counts as inventory-loss recovery in profit on its credit date.</p>
        <Table head={["Supplier", "Returned", "Reason", "Credited", ""]}>
          {recovery.map((r) => <tr key={r.id}><td>{name(r.supplier_id as string)}</td><td>{dayOf(r.occurred_at as string)}</td><td>{r.reason as string}</td>
            <td className="num">{formatINR(fromUnits(creditedFor(r.id)))}{pendingFor(r.id) > 0n && <> <Badge tone="low">+{formatINR(fromUnits(pendingFor(r.id)))} waiting to sync</Badge></>}</td>
            <td className="text-right"><Button size="sm" onClick={() => setCr({ returnId: r.id, supplierId: r.supplier_id as string, amount: "", creditDate: todayIST(), reference: "" })}>Record credit</Button></td></tr>)}
        </Table></Card>}
      <Card title="Invoices" pad={false}><Table head={["Supplier", "Invoice", "Date", "Amount"]}>
        {allInvoices.map((i) => <tr key={i.id}><td>{name(i.supplier_id)}</td><td>{i.invoice_no}</td><td>{i.invoice_date}</td><td className="num">{formatINR(i.amount)}{i.pending && <> <Badge tone="low">waiting to sync</Badge></>}</td></tr>)}
      </Table></Card>
      {cr && <Modal open onClose={() => setCr(null)} title={`Credit from ${name(cr.supplierId)}`} footer={<><Button onClick={() => setCr(null)}>Cancel</Button>
        <Button variant="primary" busy={saving.busy} disabled={!parseMoney(cr.amount, false) || !cr.creditDate} onClick={() => saving.run(async () => {
          try {
            await commit(costSupplierCredit({ returnId: cr.returnId, amount: parseMoney(cr.amount, false)!, creditDate: cr.creditDate, reference: cr.reference }));
            toast.ok("Credit saved (encrypted) on this device."); setCr(null);
          } catch (e) { toast.error(String((e as Error).message ?? e)); } })}>Save credit</Button></>}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Credit amount (₹)" hint="As confirmed by the supplier; part of it is fine">{(i) => <Input id={i} value={cr.amount} inputMode="decimal" onChange={(e) => setCr({ ...cr, amount: e.target.value })} />}</Field>
          <Field label="Credit date">{(i) => <Input id={i} type="date" value={cr.creditDate} onChange={(e) => setCr({ ...cr, creditDate: e.target.value })} />}</Field>
          <Field label="Credit note no. (optional)">{(i) => <Input id={i} value={cr.reference} onChange={(e) => setCr({ ...cr, reference: e.target.value })} />}</Field>
        </div>
      </Modal>}
      {pay && <Modal open onClose={() => setPay(null)} title={`Pay ${name(pay.supplierId)}`} footer={<><Button onClick={() => setPay(null)}>Cancel</Button>
        <Button variant="primary" busy={saving.busy} disabled={!parseMoney(pay.amount, false)} onClick={() => saving.run(async () => {
          try {
            await commit(costSupplierPayment({ supplierId: pay.supplierId, amount: parseMoney(pay.amount, false)!, method: pay.method, reference: pay.reference, paidAt: todayIST(), allocations: [] }));
            toast.ok("Saved (encrypted) on this device."); setPay(null);
          } catch (e) { toast.error(String((e as Error).message ?? e)); } })}>Save</Button></>}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Amount (₹)">{(i) => <Input id={i} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} />}</Field>
          <Field label="Method">{(i) => <Select id={i} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>{METHODS.map((x) => <option key={x}>{x}</option>)}</Select>}</Field>
          <Field label="Reference">{(i) => <Input id={i} value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />}</Field>
        </div>
      </Modal>}
    </div>
  );
}
