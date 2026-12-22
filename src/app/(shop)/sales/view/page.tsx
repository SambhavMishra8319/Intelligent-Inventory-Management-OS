"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Printer, Undo2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { BatchSelect, LocationSelect } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Receipt, printReceipt } from "@/components/receipt";
import { Badge, Button, Card, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, toast, useSubmitOnce } from "@/components/ui";
import { useCatalog, useRow, useRows, useShopInfo } from "@/modules/data";
import { saleReturn } from "@/modules/ops";
import { cmp, formatINR, formatQty, fromUnits, parseQty, toUnits } from "@/lib/money";
import type { Row } from "@/offline/db";

const ISSUE: Record<string, string> = { stock_shortfall: "Sold more than recorded stock (discrepancy opened)", tax_rate_mismatch: "Tax rate differs from the server's",
  discount_over_limit: "Discount above the limit", payment_mismatch: "Payments do not add up", credit_limit_exceeded: "Credit limit exceeded",
  duplicate_document_number: "Duplicate bill number (renumbered)", archived_product: "Product was archived", unknown_location: "Location unknown",
  line_arithmetic_mismatch: "Line arithmetic differs", total_mismatch: "Total differs", credit_without_customer: "Credit without customer", unknown_customer: "Customer not found",
  document_number_format: "Bill number format", discount_exceeds_line: "Discount larger than line" };

export default function SaleView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const sale = useRow("sales", id);
  const items = (useRows("sale_items") ?? []).filter((i) => i.sale_id === id).sort((a, b) => Number(a.line_no) - Number(b.line_no));
  const pays = (useRows("sale_payments") ?? []).filter((p) => p.sale_id === id);
  const returns = (useRows("sales_returns") ?? []).filter((r) => r.sale_id === id);
  const customer = useRow("customers", sale?.customer_id as string);
  const [ret, setRet] = useState(false);
  const info = useShopInfo();
  if (sale === undefined) return <Loading />;
  if (!sale) return <Notice tone="critical" title="Sale not found" />;
  const issues = (Array.isArray(sale.issues) ? sale.issues : []) as { code: string }[];
  return (
    <div>
      <PageHeader title={`Bill ${sale.document_no}`} subtitle={`${new Date(sale.occurred_at as string).toLocaleString("en-IN")}${customer ? ` · ${customer.name}` : ""}`}
        actions={<><Button onClick={printReceipt}><Printer className="size-4" />Print receipt</Button>
          {can("sale.create") && items.some((i) => cmp(String(i.qty_returned ?? 0), String(i.qty)) < 0) && <Button onClick={() => setRet(true)}><Undo2 className="size-4" />Return items</Button>}</>} />
      {issues.length > 0 && <div className="mb-3"><Notice tone="low" title="Recorded with issues for review">
        <ul className="list-disc pl-4">{issues.map((x, i) => <li key={i}>{ISSUE[x.code] ?? x.code}</li>)}</ul>
        {issues.some((x) => x.code === "stock_shortfall") && <Link href="/stock/discrepancies" className="text-primary underline">Review discrepancies</Link>}</Notice></div>}
      <Card pad={false}>
        <Table all head={["#", "Item", "Qty", "Price", "Discount", "Tax", "Total"]}>
          {items.map((i) => <tr key={i.id}><td>{String(i.line_no)}</td><td>{i.name as string}<div className="text-[12px] text-muted">{i.sku as string}</div></td>
            <td className="num">{formatQty(String(i.qty))}{toUnits(String(i.qty_returned ?? 0)) > 0n && <Badge tone="low">{formatQty(String(i.qty_returned))} returned</Badge>}</td>
            <td className="num">{formatINR(i.unit_price as string)}</td><td className="num">{toUnits(String(i.discount)) ? formatINR(i.discount as string) : ""}</td>
            <td className="num">{toUnits(String(i.tax_amount)) ? `${formatINR(i.tax_amount as string)} (${i.tax_rate}%)` : ""}</td><td className="num">{formatINR(i.line_total as string)}</td></tr>)}
        </Table>
        <div className="flex flex-wrap justify-end gap-6 border-t border-line px-3 py-2">
          {pays.map((p) => <span key={p.id} className="text-[13px]"><span className="uppercase text-muted">{p.kind === "refund" ? "refund " : ""}{p.method as string}</span> {formatINR(p.amount as string)}</span>)}
          <span className="font-semibold">Total {formatINR(sale.grand_total as string)}</span>
        </div>
      </Card>
      <Card className="mt-3 print:hidden" title="Receipt"><Receipt d={{ shopName: (info?.shop?.name as string) ?? "", documentNo: String(sale.document_no),
        at: String(sale.occurred_at), customer: (customer?.name as string) ?? null, reprint: true,
        lines: items.map((i) => ({ name: String(i.name), qty: String(i.qty), unitPrice: String(i.unit_price), discount: String(i.discount ?? "0"),
          taxRate: String(i.tax_rate ?? "0"), tax: String(i.tax_amount ?? "0"), total: String(i.line_total) })),
        discountTotal: fromUnits(items.reduce((t, i) => t + toUnits(String(i.discount ?? "0")), 0n)),
        taxTotal: fromUnits(items.reduce((t, i) => t + toUnits(String(i.tax_amount ?? "0")), 0n)), total: String(sale.grand_total),
        payments: pays.filter((p) => p.kind !== "refund").map((p) => ({ method: String(p.method), amount: String(p.amount) })),
        refunds: returns.map((r) => ({ documentNo: String(r.document_no), amount: String(r.refund_total) })) }} /></Card>
      {returns.length > 0 && <Card className="mt-3" title="Returns"><ul>{returns.map((r) => <li key={r.id}>{r.document_no as string} · {formatINR(r.refund_total as string)} · {r.reason as string}</li>)}</ul></Card>}
      {ret && <ReturnDialog sale={sale} items={items} onClose={() => setRet(false)} />}
    </div>
  );
}

function ReturnDialog({ sale, items, onClose }: { sale: Row; items: Row[]; onClose: () => void }) {
  const can = useCan();
  const { device, commit } = useShop();
  const [qty, setQty] = useState<Record<string, string>>({});
  const [restock, setRestock] = useState<Record<string, "sellable" | "damaged" | "none">>({});
  const cat = useCatalog();
  const [batch, setBatch] = useState<Record<string, string>>({});
  /** restocked goods of a batch-tracked product: ask for the batch printed on the pack, so its expiry date stays right (D65) */
  const asksBatch = (i: Row) => !i.batch_id && !!cat.byVariant.get(i.variant_id as string)?.product.track_batch && (restock[i.id] ?? "sellable") !== "none";
  const [loc, setLoc] = useState((items[0]?.location_id as string) ?? "");
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState("cash");
  const [ask, setAsk] = useState(false);
  const saving = useSubmitOnce();
  const lines = items.map((i) => ({ item: i, left: fromUnits(toUnits(String(i.qty)) - toUnits(String(i.qty_returned ?? 0)), 3), q: parseQty(qty[i.id] ?? "") }))
    .filter((l) => l.q && toUnits(l.q) > 0n);
  const err = !lines.length ? "Enter quantities to return." : lines.some((l) => cmp(l.q!, l.left) > 0) ? "More than was sold." : !reason.trim() ? "Give a reason." :
    lines.some((l) => (restock[l.item.id] ?? "sellable") !== "none") && !loc ? "Choose where returned goods go." : method === "credit" && !sale.customer_id ? "Credit refund needs a customer." :
    lines.some((l) => asksBatch(l.item) && !batch[l.item.id]) ? "Choose the batch printed on the returned pack." : null;
  const save = (approver: string | null) => saving.run(async () => {
    const r = saleReturn({ seriesCode: device.seriesCode, sale, reason: reason.trim(), refundMethod: method, approver,
      lines: lines.map((l) => ({ item: l.item, qty: l.q!, restock: restock[l.item.id] ?? "sellable", locationId: (restock[l.item.id] ?? "sellable") === "none" ? null : loc,
        batchId: asksBatch(l.item) && batch[l.item.id] !== "unknown" ? batch[l.item.id] : null })) });
    try {
      await commit(r.input);
      toast.ok(`Return saved. Refund ${formatINR(r.refundTotal)}.`);
      onClose();
    } catch (e) { toast.error(String((e as Error).message ?? e)); }
  });
  return (
    <Modal open onClose={onClose} wide title={`Return on ${sale.document_no}`} footer={<><Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" busy={saving.busy} disabled={!!err} onClick={() => (can("sale.return") ? void save(null) : setAsk(true))}>Save return</Button></>}>
      <Table all head={["Item", "Can return", "Return qty", "Goes back as"]}>
        {items.map((i) => { const left = fromUnits(toUnits(String(i.qty)) - toUnits(String(i.qty_returned ?? 0)), 3); return (
          <tr key={i.id}><td>{i.name as string}</td><td className="num">{formatQty(left)}</td>
            <td><Input aria-label={`Return quantity ${i.name}`} className="w-20 text-right" value={qty[i.id] ?? ""} disabled={toUnits(left) <= 0n} onChange={(e) => setQty({ ...qty, [i.id]: e.target.value })} /></td>
            <td><Select aria-label="Restock" value={restock[i.id] ?? "sellable"} onChange={(e) => setRestock({ ...restock, [i.id]: e.target.value as "sellable" })}>
              <option value="sellable">Sellable stock</option><option value="damaged">Damaged stock</option><option value="none">Not restocked</option></Select>
              {asksBatch(i) && <div className="mt-1"><BatchSelect label={`Batch of returned ${i.name}`} variantId={i.variant_id as string} value={batch[i.id] ?? ""} onChange={(v) => setBatch({ ...batch, [i.id]: v })}
                extra={<option value="unknown">Cannot be read: use the batch sold</option>} /></div>}</td></tr>); })}
      </Table>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <Field label="Restock location">{(i) => <LocationSelect id={i} value={loc} onChange={setLoc} />}</Field>
        <Field label="Refund by">{(i) => <Select id={i} value={method} onChange={(e) => setMethod(e.target.value)}><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="credit">Reduce customer due</option></Select>}</Field>
        <Field label="Reason">{(i) => <Input id={i} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
      {Object.values(restock).includes("damaged") && <p className="mt-2 text-[13px] text-muted">Damaged items go to damaged stock at zero value; their cost stays a loss in profit. The refund is not affected.</p>}
      {err && lines.length > 0 && <p className="mt-2 text-[13px] text-critical">{err}</p>}
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="sale.return" reason="Returns need a manager." onApproved={(u) => { setAsk(false); void save(u); }} />
    </Modal>
  );
}
