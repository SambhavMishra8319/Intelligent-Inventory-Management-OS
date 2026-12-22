"use client";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Trash2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { BatchSelect, LocationSelect, ProductPicker } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Button, Card, Empty, Field, Input, Notice, PageHeader, Select, toast, useSubmitOnce } from "@/components/ui";
import { useLocations, useStock, type CatalogItem } from "@/modules/data";
import { stockWriteOff } from "@/modules/ops";
import { batchOf } from "@/modules/batches";
import { formatQty, parseQty, toUnits } from "@/lib/money";
import { WRITE_OFF_CONDITIONS, WRITE_OFF_REASONS, type WriteOffReason } from "@/lib/conditions";
import { SaveError } from "@/offline/commands";

type Cond = (typeof WRITE_OFF_CONDITIONS)[number];
interface Line { key: string; item: CatalogItem; batchId: string; condition: Cond; qty: string }

export default function WriteOffPage() { return <Suspense><WriteOff /></Suspense>; }

/**
 * Dedicated write-off of damaged or expired stock (D47). Sellable stock is never taken here (Stock out does that).
 * Saved on this device first and synced like every other stock operation; the server re-checks the quantity.
 */
function WriteOff() {
  const sp = useSearchParams();
  const can = useCan();
  const { actor, commit } = useShop();
  const stock = useStock();
  const { info } = useLocations();
  const [loc, setLoc] = useState(sp.get("location") ?? "");
  const [lines, setLines] = useState<Line[]>([]);
  const [reason, setReason] = useState<WriteOffReason | "">("");
  const [note, setNote] = useState("");
  const [ask, setAsk] = useState(false);
  const saving = useSubmitOnce();

  const needsApproval = !can("stock.adjust");
  const qtyOf = (l: { item: CatalogItem; batchId: string }, c: string) => loc ? stock.qty(l.item.variant.id, loc, c, l.batchId || null) : "0.000";
  const add = (it: CatalogItem) => setLines((ls) => {
    if (ls.some((l) => l.item.variant.id === it.variant.id && !it.product.track_batch)) return ls;
    const condition: Cond = loc && toUnits(stock.qty(it.variant.id, loc, "damaged")) <= 0n && toUnits(stock.qty(it.variant.id, loc, "expired")) > 0n ? "expired" : "damaged";
    return [...ls, { key: crypto.randomUUID(), item: it, batchId: "", condition, qty: "" }];
  });
  const upd = (k: string, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...p } : l)));

  const problems: string[] = [];
  if (!loc) problems.push("Choose the location.");
  if (!reason) problems.push("Choose a reason.");
  // the same stock cell on two lines counts once against what is there
  const wanted = new Map<string, bigint>();
  for (const l of lines) {
    const q = parseQty(l.qty);
    if (!q || toUnits(q) <= 0n) { problems.push(`Enter a quantity for ${l.item.label}.`); continue; }
    if (l.item.product.track_batch && !l.batchId) { problems.push(`Choose a batch for ${l.item.label}.`); continue; }
    const k = `${l.item.variant.id}|${l.batchId}|${l.condition}`;
    wanted.set(k, (wanted.get(k) ?? 0n) + toUnits(q));
    const have = qtyOf(l, l.condition);
    if (loc && wanted.get(k)! > toUnits(have))
      problems.push(`${l.item.label}: only ${formatQty(have)} ${l.condition} at ${info.get(loc)?.label ?? "this location"}. You cannot write off more than that.`);
  }

  const save = (approver: string | null) => saving.run(async () => {
    try {
      await commit(stockWriteOff(actor!.userId, lines.map((l) => ({ variantId: l.item.variant.id, batchId: batchOf(l.batchId), locationId: loc,
        condition: l.condition, qty: parseQty(l.qty)!, label: l.item.label })), reason as WriteOffReason, note, approver));
      toast.ok("Write-off saved on this device. It will sync automatically.");
      setLines([]); setNote(""); setReason("");
    } catch (e) {
      toast.error(e instanceof SaveError ? e.message : String((e as Error).message ?? e));
    }
  });

  if (!can("stock.move")) return <Notice tone="critical">You do not have permission to move stock.</Notice>;
  return (
    <div>
      <PageHeader title="Write off damaged or expired stock" subtitle="Removes stock that cannot be sold. Sellable stock is not taken here; use Stock out for that." />
      <div className="flex flex-col gap-3">
        <Card>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Location">{(id) => <LocationSelect id={id} value={loc} onChange={(v) => { setLoc(v); setLines([]); }} />}</Field>
            <Field label="Reason">{(id) => <Select id={id} value={reason} onChange={(e) => setReason(e.target.value as WriteOffReason)}>
              <option value="">Choose reason</option>{WRITE_OFF_REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}</Select>}</Field>
            <Field label="Notes (optional)">{(id) => <Input id={id} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="What happened" />}</Field>
          </div>
          {needsApproval && <div className="mt-3"><Notice tone="info">A write-off needs a manager. They approve with their PIN, or it waits for review after sync.</Notice></div>}
        </Card>
        <Card>
          {loc ? <ProductPicker onPick={add} autoFocus /> : <p className="text-[13px] text-muted">Choose the location first.</p>}
          {lines.length === 0 ? <Empty title="Scan or search to add products" /> : (
            <ul className="mt-3 divide-y divide-line">
              {lines.map((l) => (
                <li key={l.key} className="flex flex-wrap items-end gap-2 py-2.5" data-testid="write-off-line">
                  <div className="min-w-48 flex-1"><p className="font-medium">{l.item.label}</p>
                    <p className="text-[12px] text-muted" data-testid="write-off-quantities">
                      Sellable {formatQty(qtyOf(l, "sellable"))} · Damaged {formatQty(qtyOf(l, "damaged"))} · Expired {formatQty(qtyOf(l, "expired"))}</p></div>
                  {l.item.product.track_batch && <BatchSelect variantId={l.item.variant.id} value={l.batchId} onChange={(v) => upd(l.key, { batchId: v })} locationId={loc} condition={l.condition} />}
                  <Select aria-label={`Condition of ${l.item.label}`} className="w-32" value={l.condition} onChange={(e) => upd(l.key, { condition: e.target.value as Cond })}>
                    {WRITE_OFF_CONDITIONS.map((c) => <option key={c} value={c}>{c}</option>)}</Select>
                  <Input aria-label={`Quantity of ${l.item.label}`} className="w-24 text-right num" inputMode="decimal" placeholder="Qty" value={l.qty}
                    onChange={(e) => upd(l.key, { qty: e.target.value })} />
                  <Button variant="ghost" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 className="size-4" /></Button>
                </li>))}
            </ul>)}
          {lines.length > 0 && problems.length > 0 && <div className="mt-3"><Notice tone="critical">
            <ul className="list-disc pl-4">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></Notice></div>}
          <div className="mt-3 flex justify-end">
            <Button variant="primary" busy={saving.busy} disabled={!lines.length || problems.length > 0} data-testid="save-write-off"
              onClick={() => (needsApproval ? setAsk(true) : void save(null))}>Write off</Button>
          </div>
          {needsApproval && lines.length > 0 && problems.length === 0 && (
            <p className="mt-2 text-right text-[12px] text-muted">No manager here? <button className="text-primary hover:underline" onClick={() => void save(null)}>Save for review</button></p>)}
        </Card>
      </div>
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="stock.adjust" canSkip reason="Write-offs need a manager."
        onApproved={(u) => { setAsk(false); void save(u); }} />
    </div>
  );
}
