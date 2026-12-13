"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Archive, ArrowLeftRight, ClipboardCheck, Pencil, PackagePlus, Plus, Printer, RotateCcw } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { ShelfChip } from "@/components/pickers";
import { Badge, Button, Card, ConfirmButton, Empty, LinkButton, Loading, Notice, PageHeader, Table, toast } from "@/components/ui";
import { useCatalog, useLocations, useStock } from "@/modules/data";
import { locationArchive, locationRestore } from "@/modules/ops";
import { formatQty, fromUnits, toUnits } from "@/lib/money";
import { LocationForm } from "../form";

export default function LocationView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const { commit } = useShop();
  const locs = useLocations();
  const stock = useStock();
  const cat = useCatalog();
  const [edit, setEdit] = useState(false);
  const [add, setAdd] = useState(false);
  if (locs.loading) return <Loading />;
  const i = locs.info.get(id);
  if (!i) return <Notice tone="critical" title="Location not found">It may belong to another shop or not be synced yet.</Notice>;
  const l = i.loc;
  const kids = (locs.children.get(id) ?? []).filter((k) => !k.archived_at);
  const here = (stock.byLocation.get(id) ?? []).filter((c) => toUnits(c.shown) !== 0n);
  const below = locs.subtree(id).slice(1).flatMap((x) => stock.byLocation.get(x) ?? []).filter((c) => toUnits(c.shown) !== 0n);
  const total = fromUnits([...here, ...below].reduce((t, c) => t + toUnits(c.shown), 0n), 3);
  return (
    <div>
      <nav aria-label="Breadcrumb" className="mb-2 flex flex-wrap items-center gap-1 text-[13px] text-muted">
        <Link href="/locations" className="hover:underline">Locations</Link>
        {(() => { const chain: typeof l[] = []; let cur = l.parent_id ? locs.byId.get(l.parent_id) : undefined;
          while (cur && chain.length < 20) { chain.unshift(cur); cur = cur.parent_id ? locs.byId.get(cur.parent_id) : undefined; }
          return chain.map((a) => <span key={a.id}>› <Link className="hover:underline" href={`/locations/view?id=${a.id}`}>{a.code}</Link></span>); })()}
        <span>› {l.code}</span>
      </nav>
      <PageHeader title={l.name} subtitle={<span className="flex items-center gap-2"><ShelfChip locationId={id} />{l.kind !== "storage" && <Badge tone="info">{l.kind}</Badge>}
        {l.archived_at && <Badge tone="critical">archived</Badge>}{l.capacity && <span>{formatQty(total)} of {formatQty(String(l.capacity))} capacity</span>}</span>}
        actions={<>
          {can("stock.move") && !l.archived_at && l.holds_stock && <>
            <LinkButton href={`/stock/move?mode=in&location=${id}&back=/locations/view?id=${id}`}><PackagePlus className="size-4" />Stock in</LinkButton>
            <LinkButton href={`/stock/move?mode=transfer&from=${id}`}><ArrowLeftRight className="size-4" />Move out</LinkButton>
            <LinkButton href={`/stock/count?location=${id}`}><ClipboardCheck className="size-4" />Count</LinkButton></>}
          <LinkButton href={`/locations/labels?ids=${id}`}><Printer className="size-4" />Label</LinkButton>
          {can("shop.manage") && l.kind === "storage" && <>
            {!l.archived_at && <Button onClick={() => setEdit(true)}><Pencil className="size-4" />Edit</Button>}
            {!l.archived_at && <Button onClick={() => setAdd(true)}><Plus className="size-4" />Add inside</Button>}
            {l.archived_at ? <Button onClick={async () => { await commit(locationRestore(l)); toast.ok("Saved on this device."); }}><RotateCcw className="size-4" />Restore</Button> :
              <ConfirmButton confirm={kids.length ? "Archive or move the locations inside it first." : toUnits(total) > 0n ? `It still holds ${formatQty(total)} units. Move them first.` : `Archive ${l.code}? It is kept in history.`}
                onConfirm={async () => { if (kids.length || toUnits(total) > 0n) return; await commit(locationArchive(l)); toast.ok("Saved on this device."); }}>
                <Archive className="size-4" />Archive</ConfirmButton>}
          </>}
        </>} />
      {kids.length > 0 && <Card className="mb-3" title="Inside">
        <div className="flex flex-wrap gap-2">{kids.map((k) => <Link key={k.id} href={`/locations/view?id=${k.id}`} className="rounded-md border border-line px-3 py-2 hover:border-primary/50">
          <span className="font-mono text-[12px]">{k.code}</span> <span>{k.name}</span></Link>)}</div></Card>}
      <Card title="Stock here" pad={false}>
        <Table head={["Product", "SKU", "Condition", "Quantity"]} empty={!here.length && <Empty title="Nothing recorded at this exact location" />}>
          {here.map((c) => { const it = cat.byVariant.get(c.variantId); return (
            <tr key={c.key}><td><Link className="hover:underline" href={`/products/view?id=${it?.product.id}`}>{it?.label}</Link></td><td className="text-muted">{it?.variant.sku}</td>
              <td>{c.condition === "sellable" ? "Sellable" : <Badge tone="low">{c.condition}</Badge>}</td>
              <td className="num">{formatQty(c.shown)} {toUnits(c.pending) !== 0n && <Badge tone="info">pending</Badge>}</td></tr>); })}
        </Table>
      </Card>
      {below.length > 0 && <p className="mt-2 text-[13px] text-muted">{formatQty(fromUnits(below.reduce((t, c) => t + toUnits(c.shown), 0n), 3))} more units in locations inside.</p>}
      {edit && <LocationForm open current={l} onClose={() => setEdit(false)} />}
      {add && <LocationForm open parentId={id} onClose={() => setAdd(false)} />}
    </div>
  );
}
