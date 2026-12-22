"use client";
import { VaultUnlockInline } from "@/components/vault-unlock";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useNavigate } from "@/components/navigate";
import { Trash2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { ProductPicker } from "@/components/pickers";
import { Button, Card, Empty, Field, Input, Notice, PageHeader, Select, toast } from "@/components/ui";
import { nextLocalNumber, useRows, type CatalogItem } from "@/modules/data";
import { useAlerts } from "@/modules/alerts";
import { costPoPrices, poCreate } from "@/modules/ops";
import { useVaultUnlocked } from "@/modules/costs";
import { financialYear } from "@/lib/tax";
import { formatQty, parseMoney, parseQty } from "@/lib/money";

export default function NewOrderPage() { return <Suspense><NewOrder /></Suspense>; }

function NewOrder() {
  const sp = useSearchParams();
  const navigate = useNavigate();
  const can = useCan();
  const { db, device, commit } = useShop();
  const suppliers = (useRows("suppliers") ?? []).filter((s) => !s.archived_at);
  const alerts = useAlerts();
  const unlocked = useVaultUnlocked();
  const [supplier, setSupplier] = useState(sp.get("supplier") ?? "");
  const [expected, setExpected] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<{ item: CatalogItem; qty: string; cost: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const reorder = alerts.filter((a) => (a.kind === "low_stock" || a.kind === "out_of_stock") && a.suggest);
  const add = (item: CatalogItem, qty = "") => setLines((ls) => ls.some((l) => l.item.variant.id === item.variant.id) ? ls : [...ls, { item, qty, cost: "" }]);
  const err = !supplier ? "Choose a supplier." : !lines.length ? "Add products." : lines.some((l) => !parseQty(l.qty) || Number(parseQty(l.qty)) <= 0) ? "Enter quantities." :
    lines.some((l) => l.cost && parseMoney(l.cost) === null) ? "Prices must be amounts." : null;
  async function save() {
    setBusy(true);
    try {
      const fy = financialYear();
      const n = await nextLocalNumber(db, `docno:po:${fy}`);
      const poNo = `PO-${device.seriesCode}/${fy}/${String(n).padStart(4, "0")}`;
      const r = poCreate({ poNo, supplierId: supplier, expectedDate: expected || null, notes: notes.trim(), items: lines.map((l) => ({ variantId: l.item.variant.id, qty: parseQty(l.qty)! })) });
      await commit(r.input);
      const priced = lines.map((l, i) => ({ poItemId: r.items[i].id, unitCost: l.cost ? parseMoney(l.cost)! : null })).filter((x) => x.unitCost) as { poItemId: string; unitCost: string }[];
      if (priced.length && unlocked) await commit(costPoPrices(r.id, priced));
      toast.ok(`Order ${poNo} saved on this device.`);
      navigate(`/purchases/view?id=${r.id}`);
    } catch (e) { toast.error(String((e as Error).message ?? e)); } finally { setBusy(false); }
  }
  if (!can("po.create")) return <Notice tone="critical">You do not have permission to create orders.</Notice>;
  return (
    <div>
      <PageHeader title="New purchase order" />
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <Card><div className="flex flex-col gap-3">
          <Field label="Supplier">{(i) => <Select id={i} value={supplier} onChange={(e) => setSupplier(e.target.value)}><option value="">Choose</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name as string}</option>)}</Select>}</Field>
          <Field label="Expected delivery">{(i) => <Input id={i} type="date" value={expected} onChange={(e) => setExpected(e.target.value)} />}</Field>
          <Field label="Notes">{(i) => <Input id={i} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
          {reorder.length > 0 && <div><p className="mb-1 text-[13px] font-medium">Suggested from alerts</p>
            <ul className="text-[13px]">{reorder.slice(0, 20).map((a) => <li key={a.variantId} className="flex justify-between gap-2 py-0.5"><span className="truncate">{a.message}</span>
              <SuggestButton variantId={a.variantId} qty={a.suggest!} onAdd={add} /></li>)}</ul></div>}
        </div></Card>
        <Card>
          <ProductPicker onPick={(it) => add(it)} autoFocus />
          {!lines.length ? <Empty title="Add products to order" /> : <ul className="mt-3 divide-y divide-line">{lines.map((l, i) => (
            <li key={l.item.variant.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className="min-w-48 flex-1">{l.item.label}</span>
              <Input aria-label="Quantity" className="w-24 text-right num" placeholder="Qty" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} />
              {can("cost.view") && unlocked && <Input aria-label="Unit price" className="w-28 text-right num" placeholder="Price ₹" value={l.cost} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, cost: e.target.value } : x))} />}
              <Button variant="ghost" aria-label="Remove" onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 className="size-4" /></Button>
            </li>))}</ul>}
          {can("cost.view") && !unlocked && <div className="mt-2"><VaultUnlockInline what="order price entry" /></div>}
          <div className="mt-3 flex items-center justify-end gap-3">{err && lines.length > 0 && <span className="text-[13px] text-critical">{err}</span>}
            <Button variant="primary" busy={busy} disabled={!!err} onClick={save}>Save order</Button></div>
        </Card>
      </div>
    </div>
  );
}

function SuggestButton({ variantId, qty, onAdd }: { variantId: string; qty: string; onAdd: (i: CatalogItem, q: string) => void }) {
  const { db } = useShop();
  return <button className="shrink-0 text-primary hover:underline" onClick={async () => {
    const v = await db.entity("product_variants").get(variantId); const p = v ? await db.entity("products").get(v.product_id as string) : undefined;
    if (v && p) onAdd({ variant: v as never, product: p as never, label: String(p.name) + (v.is_default ? "" : ` — ${v.name}`), barcodes: [] }, formatQty(qty));
  }}>+ {formatQty(qty)}</button>;
}
