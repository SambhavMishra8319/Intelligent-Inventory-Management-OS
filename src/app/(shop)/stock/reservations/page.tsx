"use client";
import { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import { Bookmark, Plus } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { LocationSelect, ProductPicker, ShelfChip } from "@/components/pickers";
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, Tabs, toast } from "@/components/ui";
import { useCatalog, useReservations, type CatalogItem } from "@/modules/data";
import { STATUS_TONE, displayStatus, fmtWhen, fromLocalInput, reservationCreate, toLocalInput, validateDraft } from "@/modules/reservations";
import { formatQty, parseQty, toUnits } from "@/lib/money";
import { SaveError } from "@/offline/commands";

export default function ReservationsPage() { return <Suspense><List /></Suspense>; }

type View = "active" | "short" | "expired" | "closed";

function List() {
  const params = useSearchParams();
  const variantFilter = params.get("variant");
  const can = useCan();
  const { db } = useShop();
  const cat = useCatalog();
  const resv = useReservations();
  const customers = useLiveQuery(() => db.entity("customers").toArray(), [db]) ?? [];
  const [view, setView] = useState<View>("active");
  const [creating, setCreating] = useState(params.get("new") === "1");
  const custName = (id: string | null) => (id ? (customers.find((c) => c.id === id)?.name as string) : null);

  const rows = useMemo(() => resv.list.filter((r) => !variantFilter || r.variant_id === variantFilter).map((r) => {
    const st = displayStatus(r, resv.now);
    const a = resv.at(r.variant_id, r.location_id);
    return { r, st, short: st === "active" && toUnits(a.short) > 0n, a };
  }).filter((x) => view === "active" ? x.st === "active" : view === "short" ? x.short : view === "expired" ? x.st === "expired"
    : ["fulfilled", "released", "cancelled"].includes(x.st))
    .sort((a, b) => view === "active" || view === "short" ? a.r.expires_at.localeCompare(b.r.expires_at) : String(b.r.occurred_at).localeCompare(String(a.r.occurred_at))),
  [resv, view, variantFilter]);
  const shortCount = resv.list.filter((r) => displayStatus(r, resv.now) === "active" && toUnits(resv.at(r.variant_id, r.location_id).short) > 0n).length;

  if (!can("stock.reserve")) return <Notice tone="critical">You do not have permission to reserve stock.</Notice>;
  if (resv.loading) return <Loading />;
  return (
    <div>
      <PageHeader title="Reservations" subtitle="Stock held for a customer or order. Reserved stock cannot be sold to anyone else until it is released, cancelled or expires."
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus className="size-4" />New reservation</Button>} />
      {variantFilter && <p className="mb-2 text-[13px]">Showing {cat.byVariant.get(variantFilter)?.label ?? "one product"} · <Link className="text-primary hover:underline" href="/stock/reservations">show all</Link></p>}
      {shortCount > 0 && <div className="mb-3"><Notice tone="critical" title="Short reservations">{shortCount} reservation(s) hold more than is physically on the shelf (stock was sold, counted lower or damaged). Check the shelf, then change or release them.</Notice></div>}
      <Card pad={false}>
        <div className="px-3 pt-2"><Tabs value={view} onChange={setView} items={[{ value: "active", label: "Active" }, { value: "short", label: `Short${shortCount ? ` (${shortCount})` : ""}` },
          { value: "expired", label: "Expired" }, { value: "closed", label: "Closed" }]} /></div>
        <Table head={["Product", "Location", "For", "Held", "Expires", "Status"]}
          empty={!rows.length && <Empty title="No reservations here" />}>
          {rows.map(({ r, st, short }) => (
            <tr key={r.id} data-testid="reservation-row">
              <td><Link className="font-medium hover:underline" href={`/stock/reservations/view?id=${r.id}`}>{cat.byVariant.get(r.variant_id)?.label ?? "Product"}</Link></td>
              <td><ShelfChip locationId={r.location_id} /></td>
              <td>{custName(r.customer_id) ?? ""}{r.reference && <span className="block text-[12px] text-muted">{r.reference}</span>}</td>
              <td className="num">{formatQty(String(r.qty))}</td>
              <td className="text-[13px]">{fmtWhen(r.expires_at)}</td>
              <td className="flex flex-wrap gap-1"><Badge tone={STATUS_TONE[st]}>{st}</Badge>{short && <Badge tone="critical">short</Badge>}{r._op && <Badge tone="info">pending</Badge>}</td>
            </tr>
          ))}
        </Table>
      </Card>
      <CreateReservation open={creating} onClose={() => setCreating(false)} customers={customers.filter((c) => !c.archived_at)} />
    </div>
  );
}

function CreateReservation({ open, onClose, customers }: { open: boolean; onClose: () => void; customers: { id: string; name?: unknown; phone?: unknown }[] }) {
  const { actor, commit } = useShop();
  const resv = useReservations();
  const [item, setItem] = useState<CatalogItem | null>(null);
  const [loc, setLoc] = useState("");
  const [qty, setQty] = useState("1");
  const [cust, setCust] = useState("");
  const [ref, setRef] = useState("");
  const [note, setNote] = useState("");
  const [exp, setExp] = useState(() => toLocalInput(new Date(Date.now() + 48 * 3600_000).toISOString()));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const a = item && loc ? resv.at(item.variant.id, loc) : null;
  // locations with free sellable stock of the chosen product
  const withStock = (id: string) => !!item && toUnits(resv.at(item.variant.id, id).available) > 0n;
  const reset = () => { setItem(null); setLoc(""); setQty("1"); setCust(""); setRef(""); setNote(""); setErr(null); };
  async function save() {
    setErr(null);
    if (!item || !loc) return setErr("Choose a product and a location.");
    const q = parseQty(qty);
    if (!q) return setErr("Enter a valid quantity.");
    const d = { variantId: item.variant.id, locationId: loc, qty: q, expiresAt: fromLocalInput(exp), customerId: cust || null, reference: ref || null, note: note || null };
    const bad = validateDraft(d, a?.available ?? "0");
    if (bad) return setErr(bad);
    setBusy(true);
    try {
      await commit(reservationCreate(actor!.userId, d, item.label).input);
      toast.ok("Reserved. Saved on this device.");
      reset(); onClose();
    } catch (e) { setErr(e instanceof SaveError ? e.message : String(e)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onClose={onClose} title="New reservation" wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={save}><Bookmark className="size-4" />Reserve</Button></>}>
      <div className="flex flex-col gap-3">
        {item ? <p className="flex items-center justify-between rounded-md border border-line px-3 py-2"><span className="font-medium">{item.label}</span>
          <Button size="sm" onClick={() => { setItem(null); setLoc(""); }}>Change</Button></p>
          : <ProductPicker onPick={(it) => { setItem(it); setLoc(""); }} placeholder="Product to reserve" />}
        <Field label="From location">{(id) => <LocationSelect id={id} value={loc} onChange={setLoc} filter={withStock} placeholder={item ? "Choose where it is" : "Choose a product first"} />}</Field>
        {a && <dl className="grid grid-cols-3 gap-2 rounded-md bg-surface p-2 text-center text-[13px]" data-testid="reserve-availability">
          <div><dt className="text-muted">On shelf</dt><dd className="num font-medium">{formatQty(a.physical)}</dd></div>
          <div><dt className="text-muted">Reserved</dt><dd className="num font-medium">{formatQty(a.reserved)}</dd></div>
          <div><dt className="text-muted">Free to reserve</dt><dd className="num font-medium">{formatQty(a.available)}</dd></div></dl>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Quantity">{(id) => <Input id={id} value={qty} inputMode="decimal" onChange={(e) => setQty(e.target.value)} />}</Field>
          <Field label="Hold until">{(id) => <Input id={id} type="datetime-local" value={exp} onChange={(e) => setExp(e.target.value)} />}</Field>
          <Field label="Customer">{(id) => <Select id={id} value={cust} onChange={(e) => setCust(e.target.value)}>
            <option value="">No customer record</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name as string}{c.phone ? ` · ${c.phone}` : ""}</option>)}</Select>}</Field>
          <Field label="Order reference" hint="Needed when no customer is chosen">{(id) => <Input id={id} value={ref} maxLength={120} onChange={(e) => setRef(e.target.value)} />}</Field>
        </div>
        <Field label="Note (optional)" error={err}>{(id) => <Input id={id} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />}</Field>
      </div>
    </Modal>
  );
}
