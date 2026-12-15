"use client";
import { useState } from "react";
import Link from "next/link";
import { useCan, useShop } from "@/components/app";
import { LocationSelect, ShelfChip } from "@/components/pickers";
import { ApproverPrompt } from "@/components/approve";
import { Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select, Table, toast, useSubmitOnce } from "@/components/ui";
import { useCatalog, useDiscrepancies, useRows } from "@/modules/data";
import { discrepancyResolve } from "@/modules/ops";
import { formatQty, fromUnits, parseQty, toUnits, cmp } from "@/lib/money";
import type { Row } from "@/offline/db";

/** Sales recorded with less stock than sold (D14). Resolution is explicit, never automatic. */
export default function DiscrepanciesPage() {
  const disc = useDiscrepancies();
  const cat = useCatalog();
  const sales = useRows("sales");
  const [sel, setSel] = useState<Row | null>(null);
  const saleNo = (id: unknown) => sales?.find((s) => s.id === id)?.document_no as string | undefined;
  return (
    <div>
      <PageHeader title="Stock discrepancies" subtitle="Each sale was kept. The stock record was short; decide what happened." />
      <Card pad={false}>
        <Table head={["Detected", "Product", "Location", "Short", "Sale", ""]} empty={!disc.length && <Empty title="No open discrepancies" />}>
          {disc.map((d) => (
            <tr key={d.id}>
              <td>{new Date(d.detected_at as string).toLocaleDateString("en-IN")}</td>
              <td>{cat.byVariant.get(d.variant_id as string)?.label}</td>
              <td><ShelfChip locationId={d.location_id as string} /></td>
              <td className="num">{formatQty(fromUnits(toUnits(String(d.qty_short)) - toUnits(String(d.qty_resolved)), 3))}</td>
              <td>{saleNo(d.sale_id) ? <Link className="text-primary hover:underline" href={`/sales/view?id=${d.sale_id}`}>{saleNo(d.sale_id)}</Link> : "—"}</td>
              <td className="text-right"><Button size="sm" onClick={() => setSel(d)}>Resolve</Button></td>
            </tr>
          ))}
        </Table>
      </Card>
      {sel && <Resolve d={sel} onClose={() => setSel(null)} />}
    </div>
  );
}

function Resolve({ d, onClose }: { d: Row; onClose: () => void }) {
  const { commit } = useShop();
  const can = useCan();
  const open = fromUnits(toUnits(String(d.qty_short)) - toUnits(String(d.qty_resolved)), 3);
  const [method, setMethod] = useState<"found_stock" | "missed_delivery" | "unexplained">("found_stock");
  const [qty, setQty] = useState(formatQty(open));
  const [loc, setLoc] = useState((d.location_id as string) ?? "");
  const [note, setNote] = useState("");
  const [ask, setAsk] = useState(false);
  const saving = useSubmitOnce();
  const q = parseQty(qty);
  const err = !note.trim() ? "Add a note." : method !== "unexplained" && (!q || toUnits(q) <= 0n || cmp(q, open) > 0) ? `Quantity must be between 0 and ${formatQty(open)}.` :
    method !== "unexplained" && !loc ? "Choose the location." : null;
  const save = (approver: string | null) => saving.run(async () => {
    try {
      await commit(discrepancyResolve(d, method, method === "unexplained" ? null : q, method === "unexplained" ? null : loc, note.trim(), approver));
      toast.ok("Saved on this device."); onClose();
    } catch (e) { toast.error(String((e as Error).message ?? e)); }
  });
  return (
    <Modal open onClose={onClose} title="Resolve discrepancy" footer={<><Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" busy={saving.busy} disabled={!!err} onClick={() => (can("stock.adjust") ? void save(null) : setAsk(true))}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="What happened?">{(id) => <Select id={id} value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
          <option value="found_stock">Stock was there but not recorded (found stock)</option>
          <option value="missed_delivery">A delivery was not recorded</option>
          <option value="unexplained">Cannot explain — close with a reason (Manager)</option></Select>}</Field>
        {method !== "unexplained" && <>
          <Field label={`Quantity (open: ${formatQty(open)})`}>{(id) => <Input id={id} value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" />}</Field>
          <Field label="Location">{(id) => <LocationSelect id={id} value={loc} onChange={setLoc} />}</Field>
          <Notice tone="info">This records the late arrival and the sale out of it, so the ledger stays complete.</Notice>
        </>}
        <Field label="Note" error={err && note ? err : null}>{(id) => <Input id={id} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="stock.adjust" reason="Resolving discrepancies needs a manager." onApproved={(u) => { setAsk(false); void save(u); }} />
    </Modal>
  );
}
