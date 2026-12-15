"use client";
import { businessDate } from "@/lib/dates";
import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeftRight, ClipboardCheck, PackageMinus, PackagePlus, SlidersHorizontal, AlertTriangle, History, Bookmark, PackageX } from "lucide-react";
import { useCan } from "@/components/app";
import { ShelfChip } from "@/components/pickers";
import { Badge, Card, Empty, Input, LinkButton, PageHeader, Select, Table, Tabs } from "@/components/ui";
import { useCatalog, useDiscrepancies, useLocations, useStock } from "@/modules/data";
import { useAvailable } from "@/modules/alerts";
import { formatQty, toUnits } from "@/lib/money";
import { downloadText, toCsv } from "@/lib/csv";

export default function StockPage() {
  const can = useCan();
  const cat = useCatalog();
  const stock = useStock();
  const { available, physical, reserved } = useAvailable();
  const locs = useLocations();
  const disc = useDiscrepancies();
  const [q, setQ] = useState("");
  const [loc, setLoc] = useState("");
  const [view, setView] = useState<"products" | "cells">("products");
  const inLoc = useMemo(() => (loc ? new Set(locs.subtree(loc)) : null), [loc, locs]);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const match = (label: string, sku: string) => words.every((w) => label.toLowerCase().includes(w) || sku.toLowerCase().includes(w));

  const rows = cat.items.filter((i) => !i.product.archived_at && match(i.label, i.variant.sku)).map((i) => {
    const cells = (stock.byVariant.get(i.variant.id) ?? []).filter((c) => !inLoc || inLoc.has(c.locationId));
    const total = stock.sum(cells);
    const pending = cells.some((c) => toUnits(c.pending) !== 0n);
    return { i, cells, total, pending, avail: available.get(i.variant.id) ?? "0", phys: physical.get(i.variant.id) ?? "0", res: reserved.get(i.variant.id) ?? null };
  }).filter((r) => !inLoc || toUnits(r.total) > 0n).sort((a, b) => a.i.label.localeCompare(b.i.label));

  const cellRows = stock.list.filter((c) => toUnits(c.shown) !== 0n && (!inLoc || inLoc.has(c.locationId)))
    .map((c) => ({ c, item: cat.byVariant.get(c.variantId) })).filter((r) => r.item && match(r.item.label, r.item.variant.sku))
    .sort((a, b) => (locs.info.get(a.c.locationId)?.label ?? "").localeCompare(locs.info.get(b.c.locationId)?.label ?? ""));

  return (
    <div>
      <PageHeader title="Stock" subtitle="Quantities include work saved on this device and not yet synced (marked pending)."
        actions={<>
          {can("stock.move") && <>
            <LinkButton href="/stock/move?mode=in" variant="primary"><PackagePlus className="size-4" />Stock in</LinkButton>
            <LinkButton href="/stock/move?mode=transfer"><ArrowLeftRight className="size-4" />Move</LinkButton>
            <LinkButton href="/stock/move?mode=out"><PackageMinus className="size-4" />Stock out</LinkButton>
            <LinkButton href="/stock/move?mode=adjust"><SlidersHorizontal className="size-4" />Adjust</LinkButton>
            <LinkButton href="/stock/write-off"><PackageX className="size-4" />Write off damaged / expired</LinkButton>
            <LinkButton href="/stock/count"><ClipboardCheck className="size-4" />Count</LinkButton>
          </>}
          {can("stock.reserve") && <LinkButton href="/stock/reservations"><Bookmark className="size-4" />Reservations</LinkButton>}
          <LinkButton href="/stock/history"><History className="size-4" />History</LinkButton>
        </>} />
      {disc.length > 0 && (
        <Link href="/stock/discrepancies" className="mb-3 flex items-center gap-2 rounded-md border border-critical/30 bg-critical-soft px-3 py-2 text-critical">
          <AlertTriangle className="size-4" />{disc.length} sale(s) recorded more than the stock on record. Review discrepancies.
        </Link>
      )}
      <Card pad={false}>
        <div className="flex flex-wrap gap-2 border-b border-line p-3">
          <Input placeholder="Search product or SKU" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search stock" />
          <Select value={loc} onChange={(e) => setLoc(e.target.value)} className="max-w-xs" aria-label="Location filter">
            <option value="">All locations</option>
            {locs.list.filter((l) => !l.archived_at).sort((a, b) => (locs.info.get(a.id)!.label).localeCompare(locs.info.get(b.id)!.label))
              .map((l) => <option key={l.id} value={l.id}>{locs.info.get(l.id)!.label} — {l.name}</option>)}
          </Select>
          <div className="flex-1" />
          <button className="text-[13px] text-primary hover:underline" onClick={() => downloadText(`stock-${businessDate()}.csv`,
            toCsv(["Location", "Product", "SKU", "Condition", "Quantity", "Pending"], cellRows.map((r) => [locs.info.get(r.c.locationId)?.label ?? "",
              r.item!.label, r.item!.variant.sku, r.c.condition, r.c.shown, r.c.pending])), "text/csv")}>Export CSV</button>
        </div>
        <div className="px-3 pt-2"><Tabs value={view} onChange={setView} items={[{ value: "products", label: "By product" }, { value: "cells", label: "By location" }]} /></div>
        {view === "products" ? (
          <Table head={["Product", "SKU", "On shelves", "Reserved", "Available to sell", "Total", "Where"]}
            empty={!rows.length && <Empty title={cat.items.length ? "Nothing matches" : "No products yet"} />}>
            {rows.map((r) => (
              <tr key={r.i.variant.id}>
                <td><Link className="font-medium hover:underline" href={`/products/view?id=${r.i.product.id}`}>{r.i.label}</Link></td>
                <td className="text-muted">{r.i.variant.sku}</td>
                <td className="num">{formatQty(r.phys)}</td>
                <td className="num">{r.res ? <Link className="text-primary hover:underline" href={`/stock/reservations?variant=${r.i.variant.id}`}>{formatQty(r.res)}</Link> : <span className="text-muted">—</span>}</td>
                <td className="num font-medium">{formatQty(r.avail)}</td>
                <td className="num">{formatQty(r.total)} {r.pending && <Badge tone="info">pending</Badge>}</td>
                <td><div className="flex flex-wrap gap-1">{r.cells.filter((c) => toUnits(c.shown) > 0n).slice(0, 4).map((c) => (
                  <span key={c.key} className="inline-flex items-center gap-1"><ShelfChip locationId={c.locationId} /><span className="num text-[12px]">{formatQty(c.shown)}</span>
                    {c.condition !== "sellable" && <Badge tone="low">{c.condition}</Badge>}</span>))}</div></td>
              </tr>
            ))}
          </Table>
        ) : (
          <Table head={["Location", "Product", "Condition", "Quantity"]} empty={!cellRows.length && <Empty title="No stock recorded here" />}>
            {cellRows.map(({ c, item }) => (
              <tr key={c.key}>
                <td><Link href={`/locations/view?id=${c.locationId}`}><ShelfChip locationId={c.locationId} /></Link></td>
                <td>{item!.label}</td>
                <td>{c.condition === "sellable" ? "Sellable" : <Badge tone="low">{c.condition}</Badge>}</td>
                <td className="num">{formatQty(c.shown)} {toUnits(c.pending) !== 0n && <Badge tone="info">{formatQty(c.pending)} pending</Badge>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
