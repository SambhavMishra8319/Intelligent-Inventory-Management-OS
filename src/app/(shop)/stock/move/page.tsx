"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useNavigate } from "@/components/navigate";
import { Trash2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { BatchSelect, LocationSelect, ProductPicker } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Button, Card, Empty, Field, Input, Notice, PageHeader, Select, Tabs, toast } from "@/components/ui";
import { useLocations, useRows, useReservations, useStock, type CatalogItem } from "@/modules/data";
import { stockAdjust, stockCondition, stockIn, stockOut, stockTransfer } from "@/modules/ops";
import { batchOf, newBatchProblems, resolveBatches, type NewBatch } from "@/modules/batches";
import { cmp, formatQty, fromUnits, parseQty, toUnits } from "@/lib/money";
import { SaveError } from "@/offline/commands";
import { STOCK_CONDITIONS } from "@/lib/conditions";

type Mode = "in" | "out" | "transfer" | "adjust" | "condition";
const CONDITIONS = STOCK_CONDITIONS;
interface Line { key: string; item: CatalogItem; qty: string; batchId: string; newBatch?: { no: string; expiry: string }; fromCondition: string; toCondition: string; dir: "+" | "-" }

export default function MovePage() { return <Suspense><Move /></Suspense>; }

function Move() {
  const sp = useSearchParams();
  const navigate = useNavigate();
  const can = useCan();
  const { db, actor, commit } = useShop();
  const stock = useStock();
  const resv = useReservations();
  const { info } = useLocations();
  const batches = useRows("batches");
  const [mode, setMode] = useState<Mode>((sp.get("mode") as Mode) || "in");
  const [from, setFrom] = useState(sp.get("from") ?? sp.get("location") ?? "");
  const [to, setTo] = useState(sp.get("to") ?? (sp.get("mode") === "in" ? sp.get("location") ?? "" : ""));
  const [lines, setLines] = useState<Line[]>([]);
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const [opening, setOpening] = useState(false);
  useEffect(() => { setLines([]); }, [mode]);

  const needsApproval = (mode === "out" || mode === "adjust" || mode === "condition") && !can("stock.adjust");
  const fromLoc = mode === "in" ? null : from;
  const have = (l: Line) => fromLoc ? stock.qty(l.item.variant.id, fromLoc, mode === "condition" ? l.fromCondition : "sellable", l.batchId || null) : null;

  const add = (it: CatalogItem) => setLines((ls) => ls.some((l) => l.item.variant.id === it.variant.id && !it.product.track_batch) ? ls :
    [...ls, { key: crypto.randomUUID(), item: it, qty: "", batchId: "", fromCondition: mode === "condition" ? "sellable" : "sellable", toCondition: "damaged", dir: "-" }]);
  const upd = (k: string, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...p } : l)));

  const problems: string[] = [];
  if (mode !== "in" && !from) problems.push("Choose the location the stock comes from.");
  if ((mode === "in" || mode === "transfer") && !to) problems.push("Choose the destination location.");
  if (mode === "transfer" && from && from === to) problems.push("Source and destination are the same.");
  if ((mode === "out" || mode === "adjust" || mode === "condition") && !reason.trim()) problems.push("Give a reason.");
  for (const l of lines) {
    const q = parseQty(l.qty);
    if (!q || toUnits(q) <= 0n) { problems.push(`Enter a quantity for ${l.item.label}.`); continue; }
    if (l.item.product.track_batch && !l.batchId && !(mode === "in" && l.newBatch?.no.trim())) problems.push(`Choose a batch for ${l.item.label}.`);
    const h = have(l);
    if (h !== null && (mode !== "adjust" || l.dir === "-") && cmp(q, h) > 0)
      problems.push(`${l.item.label}: only ${formatQty(h)} recorded at ${info.get(fromLoc!)?.label}. It may still be saved; the server decides when it syncs.`);
  }
  // transfers and write-offs may not take stock reserved for customers (the server refuses them too, D35)
  if ((mode === "transfer" || mode === "out") && fromLoc) {
    for (const vid of new Set(lines.map((l) => l.item.variant.id))) {
      const held = resv.reservedAt(vid, fromLoc);
      if (held <= 0n) continue;
      const moving = lines.filter((l) => l.item.variant.id === vid).reduce((t, l) => t + toUnits(parseQty(l.qty) ?? "0"), 0n);
      const movable = toUnits(stock.qty(vid, fromLoc)) - held;
      if (moving > movable) problems.push(`${lines.find((l) => l.item.variant.id === vid)!.item.label}: ${formatQty(fromUnits(held, 3))} here is reserved for customers; only ${formatQty(fromUnits(movable < 0n ? 0n : movable, 3))} can be moved. Release or change the reservation first.`);
    }
  }
  const isTyped = (l: Line) => mode === "in" && l.item.product.track_batch && !l.batchId && !!l.newBatch?.no.trim();
  const typedBatch = (l: Line): NewBatch => ({ variantId: l.item.variant.id, label: l.item.label, batchNo: l.newBatch!.no, expiry: l.newBatch!.expiry, trackExpiry: l.item.product.track_expiry });
  problems.push(...newBatchProblems(lines.filter(isTyped).map(typedBatch), batches ?? []));
  const blocking = problems.filter((p) => !p.includes("may still be saved"));

  async function save(approver: string | null) {
    setBusy(true);
    try {
      const actorId = actor!.userId;
      // new batches are created first (their own operation; the stock operation depends on it)
      const typed = lines.filter(isTyped);
      const ids = await resolveBatches(db, commit, typed.map(typedBatch));
      const resolved = lines.map((l) => { const i = typed.indexOf(l); return i < 0 ? l : { ...l, batchId: ids[i] }; });
      const base = resolved.map((l) => ({ variantId: l.item.variant.id, batchId: batchOf(l.batchId), qty: parseQty(l.qty)!, label: l.item.label }));
      if (mode === "in") await commit(stockIn(actorId, base.map((b) => ({ ...b, locationId: to })), reference, reason, opening ? "opening" : undefined));
      else if (mode === "out") await commit(stockOut(actorId, base.map((b) => ({ ...b, locationId: from })), reason, approver));
      else if (mode === "transfer") await commit(stockTransfer(actorId, base.map((b) => ({ ...b, locationId: from, toLocationId: to })), reference));
      else if (mode === "adjust") await commit(stockAdjust(actorId, resolved.map((l, i) => ({ ...base[i], locationId: from,
        delta: l.dir === "-" ? fromUnits(-toUnits(base[i].qty), 3) : base[i].qty })), reason, approver));
      else await commit(stockCondition(actorId, resolved.map((l, i) => ({ ...base[i], locationId: from, toLocationId: to || null,
        fromCondition: l.fromCondition, toCondition: l.toCondition })), reason, approver));
      toast.ok("Saved on this device. It will sync automatically.");
      setLines([]); setReason(""); setReference("");
      if (sp.get("back")) navigate(sp.get("back")!);
    } catch (e) {
      toast.error(e instanceof SaveError ? e.message : String((e as Error).message ?? e));
    } finally { setBusy(false); }
  }

  if (!can("stock.move")) return <Notice tone="critical">You do not have permission to move stock.</Notice>;
  return (
    <div>
      <PageHeader title="Stock movement" />
      <Tabs value={mode} onChange={setMode} items={[{ value: "in", label: "Stock in" }, { value: "transfer", label: "Move" }, { value: "out", label: "Stock out" },
        { value: "adjust", label: "Adjust" }, { value: "condition", label: "Damaged / expired" }]} />
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <Card>
          <div className="flex flex-col gap-3">
            {mode !== "in" && <Field label={mode === "transfer" ? "From" : "Location"}>{(id) => <LocationSelect id={id} value={from} onChange={setFrom} />}</Field>}
            {(mode === "in" || mode === "transfer") && <Field label={mode === "in" ? "Into location" : "To"}>{(id) => <LocationSelect id={id} value={to} onChange={setTo} />}</Field>}
            {mode === "condition" && <Field label="Move to another location (optional)" hint="For example a damaged-goods shelf">{(id) => <LocationSelect id={id} value={to} onChange={setTo} placeholder="Same location" />}</Field>}
            {(mode === "in" || mode === "transfer") && <Field label="Reference (optional)" hint="Delivery note or slip number">{(id) => <Input id={id} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field>}
            <Field label={mode === "in" || mode === "transfer" ? "Note (optional)" : "Reason"}>{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)}
              placeholder={mode === "out" ? "Write-off, own use, sample…" : mode === "adjust" ? "Correction after recount…" : ""} />}</Field>
            {mode === "in" && <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={opening} onChange={(e) => setOpening(e.target.checked)} />Opening stock (first-time entry)</label>}
            {needsApproval && <Notice tone="info">This needs a manager. They approve with their PIN, or it waits for review after sync.</Notice>}
          </div>
        </Card>
        <Card>
          <ProductPicker onPick={add} autoFocus />
          {lines.length === 0 ? <Empty title="Scan or search to add products" /> : (
            <ul className="mt-3 divide-y divide-line">
              {lines.map((l) => {
                const h = have(l);
                return (
                  <li key={l.key} className="flex flex-wrap items-end gap-2 py-2.5">
                    <div className="min-w-48 flex-1"><p className="font-medium">{l.item.label}</p>
                      <p className="text-[12px] text-muted">{l.item.variant.sku}{h !== null && ` · ${formatQty(h)} at source`}</p></div>
                    {mode === "adjust" && <Select aria-label="Direction" className="w-28" value={l.dir} onChange={(e) => upd(l.key, { dir: e.target.value as "+" | "-" })}>
                      <option value="-">Remove</option><option value="+">Add</option></Select>}
                    {mode === "condition" && <>
                      <Select aria-label="From condition" className="w-32" value={l.fromCondition} onChange={(e) => upd(l.key, { fromCondition: e.target.value })}>{CONDITIONS.map((c) => <option key={c}>{c}</option>)}</Select>
                      <span className="pb-2">→</span>
                      <Select aria-label="To condition" className="w-32" value={l.toCondition} onChange={(e) => upd(l.key, { toCondition: e.target.value })}>{CONDITIONS.map((c) => <option key={c}>{c}</option>)}</Select>
                    </>}
                    {l.item.product.track_batch && (mode === "in" ? (
                      <div className="flex gap-1">
                        <BatchSelect variantId={l.item.variant.id} value={l.batchId} onChange={(v) => upd(l.key, { batchId: v })} />
                        {!l.batchId && <><Input aria-label="New batch number" placeholder="New batch no." className="w-32" value={l.newBatch?.no ?? ""} onChange={(e) => upd(l.key, { newBatch: { no: e.target.value, expiry: l.newBatch?.expiry ?? "" } })} />
                          {l.item.product.track_expiry && <Input aria-label="Expiry date" type="date" className="w-40" value={l.newBatch?.expiry ?? ""} onChange={(e) => upd(l.key, { newBatch: { no: l.newBatch?.no ?? "", expiry: e.target.value } })} />}</>}
                      </div>) : <BatchSelect variantId={l.item.variant.id} value={l.batchId} onChange={(v) => upd(l.key, { batchId: v })} locationId={from} condition={mode === "condition" ? l.fromCondition : "sellable"} />)}
                    <Input aria-label={`Quantity of ${l.item.label}`} className="w-24 text-right num" inputMode="decimal" placeholder="Qty" value={l.qty} onChange={(e) => upd(l.key, { qty: e.target.value })} />
                    <Button variant="ghost" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 className="size-4" /></Button>
                  </li>
                );
              })}
            </ul>
          )}
          {lines.length > 0 && problems.length > 0 && <div className="mt-3"><Notice tone={blocking.length ? "critical" : "low"}>
            <ul className="list-disc pl-4">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></Notice></div>}
          <div className="mt-3 flex justify-end">
            <Button variant="primary" busy={busy} disabled={!lines.length || blocking.length > 0} data-testid="save-movement"
              onClick={() => (needsApproval ? setAsk(true) : save(null))}>Save</Button>
          </div>
        </Card>
      </div>
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="stock.adjust" canSkip reason="Stock removal and corrections need a manager."
        onApproved={(u) => { setAsk(false); void save(u); }} />
      {needsApproval && ask === false && lines.length > 0 && blocking.length === 0 && (
        <p className="mt-2 text-right text-[12px] text-muted">No manager here? <button className="text-primary hover:underline" onClick={() => save(null)}>Save for review</button></p>)}
    </div>
  );
}
