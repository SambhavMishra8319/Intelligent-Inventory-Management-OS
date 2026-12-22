"use client";
import { businessDate } from "@/lib/dates";
import { STOCK_CONDITIONS } from "@/lib/conditions";
import { VaultUnlockInline } from "@/components/vault-unlock";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useNavigate } from "@/components/navigate";
import { Trash2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { BatchSelect, LocationSelect, ProductPicker } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Select, toast } from "@/components/ui";
import { useCatalog, useLocations, useRow, useRows, type CatalogItem } from "@/modules/data";
import { costAssign, costPurchaseInvoice, purchaseReceive, purchaseReturn } from "@/modules/ops";
import { batchOf, costPerProduct, newBatchProblems, resolveBatches, type NewBatch } from "@/modules/batches";
import { useVaultUnlocked } from "@/modules/costs";
import { cmp, formatQty, fromUnits, parseMoney, parseQty, toUnits } from "@/lib/money";

export default function ReceivePage() { return <Suspense><Receive /></Suspense>; }

interface RLine { key: string; item: CatalogItem; poItemId: string | null; remaining: string | null; qty: string; batchId: string; newBatch: string; expiry: string; condition: string; cost: string }

function Receive() {
  const sp = useSearchParams();
  const navigate = useNavigate();
  const can = useCan();
  const { db, actor, commit } = useShop();
  const isReturn = sp.get("return") === "1";
  const poId = sp.get("po");
  const po = useRow("purchase_orders", poId);
  const poItems = (useRows("purchase_order_items") ?? []).filter((i) => i.po_id === poId);
  const suppliers = (useRows("suppliers") ?? []).filter((s) => !s.archived_at);
  const cat = useCatalog();
  const batches = useRows("batches");
  const locs = useLocations();
  const unlocked = useVaultUnlocked();
  const receiving = locs.list.find((l) => l.kind === "receiving" && !l.archived_at);
  const [supplier, setSupplier] = useState("");
  const [loc, setLoc] = useState("");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [lines, setLines] = useState<RLine[]>([]);
  const [invoice, setInvoice] = useState({ no: "", date: businessDate(), amount: "", tax: "" });
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => { if (!loc && receiving && !isReturn) setLoc(receiving.id); }, [receiving, loc, isReturn]);
  useEffect(() => {
    if (loaded || !po || !poItems.length || cat.loading) return;
    setSupplier(po.supplier_id as string);
    setLines(poItems.filter((i) => toUnits(String(i.qty_received)) < toUnits(String(i.qty_ordered))).map((i) => {
      const rem = fromUnits(toUnits(String(i.qty_ordered)) - toUnits(String(i.qty_received)), 3);
      return { key: i.id, item: cat.byVariant.get(i.variant_id as string)!, poItemId: i.id, remaining: rem, qty: formatQty(rem), batchId: "", newBatch: "", expiry: "", condition: "sellable", cost: "" };
    }).filter((l) => l.item));
    setLoaded(true);
  }, [po, poItems, cat, loaded]);

  const add = (item: CatalogItem) => setLines((ls) => [...ls, { key: crypto.randomUUID(), item, poItemId: null, remaining: null, qty: "", batchId: "", newBatch: "", expiry: "", condition: "sellable", cost: "" }]);
  const upd = (k: string, p: Partial<RLine>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...p } : l)));
  const over = lines.filter((l) => l.remaining && parseQty(l.qty) && cmp(parseQty(l.qty)!, l.remaining) > 0);
  const isTyped = (l: RLine) => !isReturn && l.item.product.track_batch && !l.batchId && !!l.newBatch.trim();
  const typedBatch = (l: RLine): NewBatch => ({ variantId: l.item.variant.id, label: l.item.label, batchNo: l.newBatch, expiry: l.expiry, trackExpiry: l.item.product.track_expiry });
  const batchErr = newBatchProblems(lines.filter(isTyped).map(typedBatch), batches ?? [])[0] ?? null;
  // a half-filled invoice is never dropped without a word
  const invoiceStarted = !isReturn && unlocked && !!(invoice.no.trim() || invoice.amount.trim() || invoice.tax.trim());
  const invoiceErr = !invoiceStarted ? null : !invoice.no.trim() ? "Enter the supplier's invoice number." :
    !parseMoney(invoice.amount, false) ? "Enter the invoice amount, digits only (e.g. 1250.00)." : !invoice.date ? "Enter the invoice date." :
    parseMoney(invoice.tax || "0") === null ? "The invoice tax must be an amount." : null;
  const err = !supplier ? "Choose the supplier." : !loc ? "Choose the location." : !lines.length ? "Add products." :
    lines.some((l) => !parseQty(l.qty) || toUnits(parseQty(l.qty)!) <= 0n) ? "Enter quantities." :
    lines.some((l) => l.item.product.track_batch && !l.batchId && (isReturn || !l.newBatch.trim())) ? "Choose or enter a batch for batch-tracked products." :
    batchErr ? batchErr :
    isReturn && !reason.trim() ? "Give a reason for the return." :
    lines.some((l) => l.cost && parseMoney(l.cost) === null) ? "Costs must be amounts." : invoiceErr;

  async function save(approver: string | null) {
    setBusy(true);
    try {
      const typed = lines.filter(isTyped);
      const ids = await resolveBatches(db, commit, typed.map(typedBatch));
      const resolved = lines.map((l) => { const i = typed.indexOf(l); return i < 0 ? l : { ...l, batchId: ids[i] }; });
      if (isReturn) {
        await commit(purchaseReturn({ supplierId: supplier, receiptId: null, reason: reason.trim(), reference: reference.trim(),
          lines: resolved.map((l) => ({ variantId: l.item.variant.id, batchId: batchOf(l.batchId), locationId: loc, condition: l.condition, qty: parseQty(l.qty)! })) }));
        toast.ok("Return saved on this device.");
        navigate("/purchases");
        return;
      }
      const r = purchaseReceive({ po: po ?? null, poItems, supplierId: supplier, locationId: loc, reference: reference.trim(), acceptOverDelivery: over.length > 0, approver,
        lines: resolved.map((l) => ({ poItemId: l.poItemId, variantId: l.item.variant.id, batchId: batchOf(l.batchId), condition: l.condition, qty: parseQty(l.qty)! })) });
      await commit(r.input);
      if (unlocked) {
        const costs = costPerProduct(resolved.filter((l) => l.cost).map((l) => ({ variantId: l.item.variant.id, qty: parseQty(l.qty)!, cost: parseMoney(l.cost)! })));
        if (costs.length) await commit(costAssign(r.documentId, costs));
        if (invoiceStarted) await commit(costPurchaseInvoice({ supplierId: supplier, receiptId: r.receiptId, invoiceNo: invoice.no.trim(),
          invoiceDate: invoice.date, dueDate: null, amount: parseMoney(invoice.amount, false)!, taxAmount: parseMoney(invoice.tax || "0") ?? "0.00" }));
      }
      toast.ok("Goods received. Saved on this device.");
      navigate(po ? `/purchases/view?id=${po.id}` : "/purchases");
    } catch (e) { toast.error(String((e as Error).message ?? e)); } finally { setBusy(false); }
  }

  if (!can("po.create")) return <Notice tone="critical">You do not have permission to receive goods.</Notice>;
  return (
    <div>
      <PageHeader title={isReturn ? "Return to supplier" : po ? `Receive against ${po.po_no}` : "Receive goods"} />
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <Card><div className="flex flex-col gap-3">
          <Field label="Supplier">{(i) => <Select id={i} value={supplier} disabled={!!po} onChange={(e) => setSupplier(e.target.value)}><option value="">Choose</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name as string}</option>)}</Select>}</Field>
          <Field label={isReturn ? "Take from location" : "Into location"} hint={isReturn ? undefined : "Receiving area by default; move to shelves later"}>{(i) => <LocationSelect id={i} value={loc} onChange={setLoc} />}</Field>
          <Field label={isReturn ? "Reference (optional)" : "Supplier delivery note / bill no."}>{(i) => <Input id={i} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field>
          {isReturn && <Field label="Reason">{(i) => <Input id={i} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged, wrong item, expired…" />}</Field>}
          {!isReturn && can("cost.view") && !unlocked && <VaultUnlockInline what="cost and invoice entry" />}
          {!isReturn && can("cost.view") && unlocked && <details className="rounded-md border border-line p-2"><summary className="cursor-pointer text-[13px] font-medium">Supplier invoice (optional, encrypted)</summary>
            <div className="mt-2 grid gap-2">
              <Input aria-label="Invoice number" placeholder="Invoice no." value={invoice.no} onChange={(e) => setInvoice({ ...invoice, no: e.target.value })} />
              <Input aria-label="Invoice date" type="date" value={invoice.date} onChange={(e) => setInvoice({ ...invoice, date: e.target.value })} />
              <Input aria-label="Invoice amount" placeholder="Amount ₹ (incl. tax)" value={invoice.amount} onChange={(e) => setInvoice({ ...invoice, amount: e.target.value })} />
              <Input aria-label="Tax amount" placeholder="Tax ₹" value={invoice.tax} onChange={(e) => setInvoice({ ...invoice, tax: e.target.value })} />
            </div></details>}
        </div></Card>
        <Card>
          {!po && <ProductPicker onPick={add} autoFocus />}
          {!lines.length ? <Empty title={po ? "Everything on this order has been received" : "Add products"} /> : <ul className="mt-3 divide-y divide-line">{lines.map((l) => (
            <li key={l.key} className="flex flex-wrap items-end gap-2 py-2.5">
              <div className="min-w-48 flex-1"><p className="font-medium">{l.item.label}</p>{l.remaining && <p className="text-[12px] text-muted">{formatQty(l.remaining)} still expected</p>}</div>
              {l.item.product.track_batch && (isReturn ? <BatchSelect variantId={l.item.variant.id} value={l.batchId} onChange={(v) => upd(l.key, { batchId: v })} locationId={loc} condition={l.condition} /> : <>
                <BatchSelect variantId={l.item.variant.id} value={l.batchId} onChange={(v) => upd(l.key, { batchId: v })} />
                {!l.batchId && <Input aria-label="New batch" placeholder="New batch no." className="w-32" value={l.newBatch} onChange={(e) => upd(l.key, { newBatch: e.target.value })} />}
                {!l.batchId && l.item.product.track_expiry && <Input aria-label="Expiry" type="date" className="w-40" value={l.expiry} onChange={(e) => upd(l.key, { expiry: e.target.value })} />}</>)}
              <Select aria-label="Condition" className="w-32" value={l.condition} onChange={(e) => upd(l.key, { condition: e.target.value })}>
                {STOCK_CONDITIONS.map((c) => <option key={c}>{c}</option>)}</Select>
              <Input aria-label="Quantity" className="w-24 text-right num" placeholder="Qty" value={l.qty} onChange={(e) => upd(l.key, { qty: e.target.value })} />
              {!isReturn && can("cost.view") && unlocked && <Input aria-label="Unit cost" className="w-28 text-right num" placeholder="Cost ₹" value={l.cost} onChange={(e) => upd(l.key, { cost: e.target.value })} />}
              <Button variant="ghost" aria-label="Remove" onClick={() => setLines(lines.filter((x) => x.key !== l.key))}><Trash2 className="size-4" /></Button>
              {over.includes(l) && <Badge tone="low">more than ordered</Badge>}
            </li>))}</ul>}
          {over.length > 0 && <div className="mt-3"><Notice tone="low">More than ordered. {can("po.approve") ? "It will be accepted as over-delivery." : "A manager must accept the over-delivery."}</Notice></div>}
          <div className="mt-3 flex items-center justify-end gap-3">{err && lines.length > 0 && <span className="text-[13px] text-critical">{err}</span>}
            <Button variant="primary" busy={busy} disabled={!!err} onClick={() => (over.length && !can("po.approve") ? setAsk(true) : save(null))}>{isReturn ? "Save return" : "Save receipt"}</Button></div>
        </Card>
      </div>
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="po.approve" reason="Accepting more than ordered needs a manager." onApproved={(u) => { setAsk(false); void save(u); }} />
      {actor && null}
    </div>
  );
}
