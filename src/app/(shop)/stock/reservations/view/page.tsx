"use client";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import { useCan, useShop } from "@/components/app";
import { LocationSelect, ShelfChip } from "@/components/pickers";
import { Badge, Button, Card, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, toast } from "@/components/ui";
import { useCatalog, useProfiles, useReservations, useRows } from "@/modules/data";
import { STATUS_TONE, displayStatus, fmtWhen, fromLocalInput, reservationCancel, reservationRelease, reservationUpdate, toLocalInput,
  type Reservation } from "@/modules/reservations";
import { formatQty, fromUnits, parseQty, toUnits } from "@/lib/money";
import { SaveError, type CommitInput } from "@/offline/commands";

export default function ReservationView() { return <Suspense><View /></Suspense>; }

const EVENT_TEXT: Record<string, string> = { created: "Reserved", updated: "Changed", released: "Released", cancelled: "Cancelled",
  fulfilled: "Sold to the customer", expired: "Expired" };

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const { db, commit } = useShop();
  const cat = useCatalog();
  const resv = useReservations();
  const people = useProfiles();
  const customers = useLiveQuery(() => db.entity("customers").toArray(), [db]) ?? [];
  const events = useRows("stock_reservation_events")?.filter((e) => e.reservation_id === id)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))) ?? [];
  const pending = useLiveQuery(async () => (await db.outbox.where("status").anyOf("pending", "syncing", "failed").toArray())
    .filter((o) => o.type.startsWith("reservation.") && (o.envelope?.payload as { reservationId?: string })?.reservationId === id), [db, id]) ?? [];
  const [dialog, setDialog] = useState<null | "edit" | "release" | "cancel">(null);
  const r = resv.list.find((x) => x.id === id);
  if (resv.loading) return <Loading />;
  if (!can("stock.reserve")) return <Notice tone="critical">You do not have permission to reserve stock.</Notice>;
  if (!r) return <Notice tone="critical" title="Reservation not found" />;
  const st = displayStatus(r, resv.now);
  const a = resv.at(r.variant_id, r.location_id);
  const label = cat.byVariant.get(r.variant_id)?.label ?? "Product";
  const cust = customers.find((c) => c.id === r.customer_id);
  const save = async (input: CommitInput | null, msg: string) => {
    if (!input) { setDialog(null); return; }
    try { await commit(input); toast.ok(msg); setDialog(null); }
    catch (e) { toast.error(e instanceof SaveError ? e.message : String(e)); }
  };
  return (
    <div>
      <PageHeader title={`Reservation: ${label}`} subtitle={<span className="flex flex-wrap items-center gap-2"><Badge tone={STATUS_TONE[st]}>{st}</Badge>
        {st === "active" && toUnits(a.short) > 0n && <Badge tone="critical">short by {formatQty(a.short)}</Badge>}
        {pending.length > 0 && <Badge tone="info">{pending.length} change(s) waiting to sync</Badge>}</span>}
        actions={st === "active" && <>
          <Button onClick={() => setDialog("edit")}>Change</Button>
          <Button onClick={() => setDialog("release")}>Release</Button>
          <Button variant="danger" onClick={() => setDialog("cancel")}>Cancel reservation</Button>
        </>} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Details">
          <dl className="grid grid-cols-[150px_1fr] gap-y-1.5 text-[13px]">
            <dt className="text-muted">Product</dt><dd>{label}</dd>
            <dt className="text-muted">Location</dt><dd><ShelfChip locationId={r.location_id} /></dd>
            <dt className="text-muted">Customer</dt><dd>{(cust?.name as string) ?? "—"}{cust?.phone ? ` · ${cust.phone}` : ""}</dd>
            <dt className="text-muted">Order reference</dt><dd>{r.reference ?? "—"}</dd>
            <dt className="text-muted">Held now</dt><dd className="num" data-testid="held-qty">{formatQty(String(r.qty))}</dd>
            <dt className="text-muted">Reserved at first</dt><dd className="num">{formatQty(String(r.original_qty))}</dd>
            <dt className="text-muted">Sold / released</dt><dd className="num">{formatQty(String(r.fulfilled_qty))} / {formatQty(String(r.released_qty))}</dd>
            <dt className="text-muted">Expires</dt><dd>{fmtWhen(r.expires_at)}</dd>
            <dt className="text-muted">Made by</dt><dd>{people.get(r.created_by ?? "") ?? "—"} · {fmtWhen(String(r.occurred_at))}</dd>
            {r.note && <><dt className="text-muted">Note</dt><dd>{r.note}</dd></>}
            {r.close_reason && <><dt className="text-muted">Reason</dt><dd>{r.close_reason}</dd></>}
          </dl>
        </Card>
        <Card title="Stock at this location">
          <dl className="grid grid-cols-3 gap-2 text-center" data-testid="stock-split">
            <div><dt className="text-[12px] text-muted">Physical (sellable)</dt><dd className="num text-[20px] font-semibold">{formatQty(a.physical)}</dd></div>
            <div><dt className="text-[12px] text-muted">Reserved (all)</dt><dd className="num text-[20px] font-semibold">{formatQty(a.reserved)}</dd></div>
            <div><dt className="text-[12px] text-muted">Available to sell</dt><dd className="num text-[20px] font-semibold">{formatQty(a.available)}</dd></div>
          </dl>
          {st === "active" && <p className="mt-3 text-[13px] text-muted">To sell it to this customer: New bill → Reserved orders.</p>}
        </Card>
        <Card title="History" className="lg:col-span-2" pad={false}>
          <Table head={["When", "What", "Quantity", "By", "Note"]}>
            {events.map((e) => (
              <tr key={e.id}><td className="text-[13px]">{fmtWhen(String(e.created_at))}</td><td>{EVENT_TEXT[String(e.event)] ?? String(e.event)}</td>
                <td className="num">{e.qty !== null ? formatQty(String(e.qty)) : ""}</td><td>{people.get(String(e.user_id ?? "")) ?? (e.event === "expired" ? "automatic" : "—")}</td>
                <td className="text-[13px]">{(e.note as string) ?? ""}</td></tr>))}
            {pending.map((o) => (
              <tr key={o.opId}><td className="text-[13px]">{fmtWhen(o.createdAt)}</td><td>{o.summary}</td><td /><td>{people.get(o.actorUserId) ?? ""}</td>
                <td><Badge tone={o.status === "failed" ? "critical" : "info"}>{o.status === "failed" ? "needs attention in Sync Centre" : "waiting to sync"}</Badge></td></tr>))}
          </Table>
        </Card>
      </div>
      {dialog === "edit" && <EditDialog r={r} onClose={() => setDialog(null)} onSave={(i) => save(i, "Changed. Saved on this device.")} customers={customers} />}
      {dialog === "release" && <ReleaseDialog r={r} onClose={() => setDialog(null)} onSave={(i) => save(i, "Released. Saved on this device.")} />}
      {dialog === "cancel" && <CancelDialog r={r} onClose={() => setDialog(null)} onSave={(i) => save(i, "Cancelled. Saved on this device.")} />}
    </div>
  );
}

function EditDialog({ r, onClose, onSave, customers }: { r: Reservation; onClose: () => void; onSave: (i: CommitInput | null) => void; customers: { id: string; name?: unknown }[] }) {
  const resv = useReservations();
  const [qty, setQty] = useState(formatQty(String(r.qty)));
  const [loc, setLoc] = useState(r.location_id);
  const [exp, setExp] = useState(toLocalInput(r.expires_at));
  const [cust, setCust] = useState(r.customer_id ?? "");
  const [ref, setRef] = useState(r.reference ?? "");
  const [note, setNote] = useState(r.note ?? "");
  const [err, setErr] = useState<string | null>(null);
  // free stock here, counting this reservation's own quantity as free when it stays at the same location
  const a = resv.at(r.variant_id, loc);
  const own = loc === r.location_id ? toUnits(String(r.qty)) : 0n;
  const free = fromUnits(toUnits(a.available) + own, 3);
  function submit() {
    const q = parseQty(qty);
    if (!q || toUnits(q) <= 0n) return setErr("Enter a quantity above zero.");
    if (toUnits(q) > toUnits(free)) return setErr(`Only ${formatQty(free)} can be held here.`);
    if (!cust && !ref.trim()) return setErr("Choose a customer or type an order reference.");
    const e = Date.parse(fromLocalInput(exp));
    if (!Number.isFinite(e) || e <= Date.now()) return setErr("The expiry must be in the future.");
    if (e > Date.now() + 90 * 86400_000) return setErr("A reservation can last at most 90 days.");
    onSave(reservationUpdate(r, { qty: q, locationId: loc, expiresAt: fromLocalInput(exp), customerId: cust || null, reference: ref, note }));
  }
  return (
    <Modal open onClose={onClose} title="Change reservation" footer={<><Button onClick={onClose}>Close</Button><Button variant="primary" onClick={submit}>Save change</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Quantity held" hint={`Up to ${formatQty(free)}`}>{(id) => <Input id={id} value={qty} inputMode="decimal" onChange={(e) => setQty(e.target.value)} />}</Field>
        <Field label="Hold until">{(id) => <Input id={id} type="datetime-local" value={exp} onChange={(e) => setExp(e.target.value)} />}</Field>
        <Field label="Location">{(id) => <LocationSelect id={id} value={loc} onChange={setLoc} />}</Field>
        <Field label="Customer">{(id) => <Select id={id} value={cust} onChange={(e) => setCust(e.target.value)}><option value="">No customer record</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.name as string}</option>)}</Select>}</Field>
        <Field label="Order reference">{(id) => <Input id={id} value={ref} maxLength={120} onChange={(e) => setRef(e.target.value)} />}</Field>
        <Field label="Note" error={err}>{(id) => <Input id={id} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
    </Modal>
  );
}

function ReleaseDialog({ r, onClose, onSave }: { r: Reservation; onClose: () => void; onSave: (i: CommitInput) => void }) {
  const [qty, setQty] = useState(formatQty(String(r.qty)));
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  function submit() {
    const q = parseQty(qty);
    if (!q || toUnits(q) <= 0n) return setErr("Enter a quantity above zero.");
    if (toUnits(q) > toUnits(String(r.qty))) return setErr(`Only ${formatQty(String(r.qty))} is held.`);
    onSave(reservationRelease(r, toUnits(q) === toUnits(String(r.qty)) ? null : q, reason));
  }
  return (
    <Modal open onClose={onClose} title="Release reserved stock" footer={<><Button onClick={onClose}>Close</Button><Button variant="primary" onClick={submit}>Release</Button></>}>
      <p className="mb-3 text-[13px]">Released stock becomes available to sell again.</p>
      <div className="grid gap-3">
        <Field label="Quantity to release">{(id) => <Input id={id} value={qty} inputMode="decimal" onChange={(e) => setQty(e.target.value)} />}</Field>
        <Field label="Reason (optional)" error={err}>{(id) => <Input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}</Field>
      </div>
    </Modal>
  );
}

function CancelDialog({ r, onClose, onSave }: { r: Reservation; onClose: () => void; onSave: (i: CommitInput) => void }) {
  const [reason, setReason] = useState("");
  return (
    <Modal open onClose={onClose} title="Cancel reservation" footer={<><Button onClick={onClose}>Keep it</Button>
      <Button variant="danger" disabled={!reason.trim()} onClick={() => onSave(reservationCancel(r, reason))}>Cancel reservation</Button></>}>
      <p className="mb-3 text-[13px]">The customer or order was cancelled. All {formatQty(String(r.qty))} held becomes available to sell.</p>
      <Field label="Reason">{(id) => <Input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} autoFocus />}</Field>
    </Modal>
  );
}
