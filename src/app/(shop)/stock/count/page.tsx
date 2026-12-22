"use client";
import { Suspense, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useCan, useShop } from "@/components/app";
import { BatchSelect, LocationSelect, ProductPicker, ShelfChip } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Table, toast } from "@/components/ui";
import { useCatalog, useRows, useStock } from "@/modules/data";
import { stockCount } from "@/modules/ops";
import { formatQty, fromUnits, parseQty, toUnits } from "@/lib/money";
import { SaveError } from "@/offline/commands";

export default function CountPage() { return <Suspense><Count /></Suspense>; }

interface CLine { key: string; variantId: string; batchId: string | null; condition: string; expected: string; counted: string; added?: boolean }

function Count() {
  const sp = useSearchParams();
  const can = useCan();
  const { actor, commit } = useShop();
  const cat = useCatalog();
  const stock = useStock();
  const batches = useRows("batches");
  const batchNo = (b: string | null) => (b ? String((batches ?? []).find((x) => x.id === b)?.batch_no ?? "") : null);
  const tracked = (v: string) => !!cat.byVariant.get(v)?.product.track_batch;
  const [loc, setLoc] = useState(sp.get("location") ?? "");
  const [extra, setExtra] = useState<CLine[]>([]);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("Stock count");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  // the expected quantities are frozen when the count starts (the server compares them with its own)
  const [snapshot, setSnapshot] = useState<{ loc: string; lines: CLine[] } | null>(null);
  const lines = useMemo((): CLine[] => {
    if (!loc) return [];
    const base = snapshot?.loc === loc ? snapshot.lines : (stock.byLocation.get(loc) ?? []).filter((c) => toUnits(c.shown) > 0n)
      .map((c) => ({ key: c.key, variantId: c.variantId, batchId: c.batchId, condition: c.condition, expected: c.shown, counted: "" }));
    return [...base, ...extra.filter((e) => !base.some((b) => b.key === e.key))];
  }, [loc, stock.byLocation, snapshot, extra]);

  const start = (l: string) => {
    setLoc(l); setCounted({}); setExtra([]);
    setSnapshot(l ? { loc: l, lines: (stock.byLocation.get(l) ?? []).filter((c) => toUnits(c.shown) > 0n)
      .map((c) => ({ key: c.key, variantId: c.variantId, batchId: c.batchId, condition: c.condition, expected: c.shown, counted: "" })) } : null);
  };
  const filled = lines.filter((l) => counted[l.key] !== undefined && counted[l.key] !== "");
  const invalid = filled.some((l) => parseQty(counted[l.key]) === null);
  // a product found here that has batches: which batch it is must be known, and not be listed twice (D65)
  const batchProblem = (l: CLine) => !l.added || !tracked(l.variantId) ? null : !l.batchId ? "Choose the batch."
    : lines.some((x) => x.key !== l.key && x.variantId === l.variantId && x.batchId === l.batchId && x.condition === l.condition) ? "This batch is already in the list." : null;
  const batchMissing = filled.some((l) => batchProblem(l));
  const variances = filled.filter((l) => toUnits(parseQty(counted[l.key]) ?? "0") !== toUnits(l.expected));
  const needsApproval = variances.length > 0 && !can("stock.adjust");

  async function save(approver: string | null) {
    setBusy(true);
    try {
      await commit(stockCount(actor!.userId, loc, filled.map((l) => ({ variantId: l.variantId, batchId: l.batchId, condition: l.condition,
        expected: fromUnits(toUnits(l.expected), 3), counted: parseQty(counted[l.key])! })), reason, approver));
      toast.ok("Count saved on this device.");
      start(loc);
    } catch (e) { toast.error(e instanceof SaveError ? e.message : String(e)); } finally { setBusy(false); }
  }

  if (!can("stock.move")) return <Notice tone="critical">You do not have permission to count stock.</Notice>;
  return (
    <div>
      <PageHeader title="Stock count" subtitle="Count one location at a time. Lines you leave empty are not changed." />
      <Card>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Location">{(id) => <LocationSelect id={id} value={loc} onChange={start} />}</Field>
          <Field label="Reason">{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
        </div>
      </Card>
      {loc && <Card className="mt-3" title={<span className="flex items-center gap-2">Counting <ShelfChip locationId={loc} /></span>}>
        <div className="mb-3 max-w-md"><ProductPicker placeholder="Add a product found here…" onPick={(it) => {
          const batched = it.product.track_batch;
          if (batched || !lines.some((l) => l.variantId === it.variant.id && l.condition === "sellable"))
            setExtra((x) => [...x, { key: `extra:${it.variant.id}${batched ? `:${crypto.randomUUID()}` : ""}`, variantId: it.variant.id, batchId: null, condition: "sellable", expected: "0", counted: "", added: true }]);
        }} /></div>
        <Table all head={["Product", "Condition", "Expected", "Counted", "Difference"]} empty={!lines.length && <Empty title="Nothing recorded here. Add products you find." />}>
          {lines.map((l) => {
            const item = cat.byVariant.get(l.variantId);
            const c = parseQty(counted[l.key] ?? "");
            const diff = c !== null && counted[l.key] ? fromUnits(toUnits(c) - toUnits(l.expected), 3) : null;
            return (
              <tr key={l.key}>
                <td>{item?.label ?? "Unknown"}{l.added && tracked(l.variantId) ? <div className="mt-1 max-w-56">
                    <BatchSelect label={`Batch of ${item?.label}`} variantId={l.variantId} value={l.batchId ?? ""} onChange={(v) => setExtra((xs) => xs.map((x) => (x.key === l.key ? { ...x, batchId: v || null } : x)))} />
                    {batchProblem(l) && <p className="text-[12px] text-critical">{batchProblem(l)}</p>}</div>
                  : batchNo(l.batchId) ? <span className="text-muted"> · batch {batchNo(l.batchId)}</span> : tracked(l.variantId) && <span className="text-muted"> · no batch recorded</span>}</td>
                <td>{l.condition === "sellable" ? "Sellable" : <Badge tone="low">{l.condition}</Badge>}</td>
                <td className="num">{formatQty(l.expected)}</td>
                <td><Input aria-label={`Counted ${item?.label}${batchNo(l.batchId) ? ` batch ${batchNo(l.batchId)}` : ""}${l.condition === "sellable" ? "" : ` (${l.condition})`}`} className="w-24 text-right num" inputMode="decimal" value={counted[l.key] ?? ""}
                  onChange={(e) => setCounted({ ...counted, [l.key]: e.target.value })} /></td>
                <td className="num">{diff === null ? "" : toUnits(diff) === 0n ? <Badge tone="ok">matches</Badge> : <Badge tone={toUnits(diff) < 0n ? "critical" : "low"}>{toUnits(diff) > 0n ? "+" : ""}{formatQty(diff)}</Badge>}</td>
              </tr>
            );
          })}
        </Table>
        <div className="mt-3 flex items-center justify-end gap-3">
          {needsApproval && <span className="text-[13px] text-muted">Differences need a manager.</span>}
          {needsApproval && <Button disabled={busy || !filled.length || invalid || batchMissing} onClick={() => save(null)}>Save for review</Button>}
          <Button variant="primary" busy={busy} disabled={!filled.length || invalid || batchMissing} onClick={() => (needsApproval ? setAsk(true) : save(null))}>
            Save count ({filled.length} line{filled.length === 1 ? "" : "s"}, {variances.length} difference{variances.length === 1 ? "" : "s"})</Button>
        </div>
      </Card>}
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="stock.adjust" canSkip reason="Count differences change stock and need a manager."
        onApproved={(u) => { setAsk(false); void save(u); }} />
    </div>
  );
}
