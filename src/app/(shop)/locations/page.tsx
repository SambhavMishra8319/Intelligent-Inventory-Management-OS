"use client";
import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Plus, Printer } from "lucide-react";
import { useCan } from "@/components/app";
import { Badge, Button, Card, Empty, Input, LinkButton, PageHeader, cx } from "@/components/ui";
import { useLocations, useStock, type Loc } from "@/modules/data";
import { formatQty, fromUnits, toUnits } from "@/lib/money";
import { LocationForm } from "./form";

export default function LocationsPage() {
  const can = useCan();
  const locs = useLocations();
  const stock = useStock();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [add, setAdd] = useState<{ parent: string | null } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const qty = (id: string) => fromUnits(locs.subtree(id).reduce((t, l) => t + (stock.byLocation.get(l) ?? []).reduce((s, c) => s + toUnits(c.shown), 0n), 0n), 3);
  const visible = (l: Loc) => showArchived || !l.archived_at;
  const s = q.trim().toLowerCase();
  const hits = s ? locs.list.filter((l) => visible(l) && (locs.info.get(l.id)!.label.toLowerCase().includes(s) || l.name.toLowerCase().includes(s))) : null;

  const Node = ({ l }: { l: Loc }) => {
    const kids = (locs.children.get(l.id) ?? []).filter(visible);
    const isOpen = open.has(l.id);
    const cap = l.capacity ? Number(qty(l.id)) / Number(l.capacity) : null;
    return (
      <li>
        <div className="flex items-center gap-1 rounded-md px-1 py-1 hover:bg-hover">
          <button className={cx("rounded p-0.5", !kids.length && "invisible")} aria-label={isOpen ? "Collapse" : "Expand"} aria-expanded={isOpen}
            onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(l.id)) n.delete(l.id); else n.add(l.id); return n; })}>
            {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</button>
          <Link href={`/locations/view?id=${l.id}`} className="flex flex-1 items-center gap-2">
            <span className="rounded border border-line bg-surface px-1.5 font-mono text-[12px]">{l.code}</span>
            <span className={cx(l.archived_at && "text-muted line-through")}>{l.name}</span>
            {l.kind !== "storage" && <Badge tone="info">{l.kind}</Badge>}
            {!l.holds_stock && <Badge>no stock</Badge>}
          </Link>
          <span className="num text-[12px] text-muted">{formatQty(qty(l.id))} units</span>
          {cap !== null && <Badge tone={cap > 1 ? "critical" : cap > 0.9 ? "low" : "neutral"}>{Math.round(cap * 100)}%</Badge>}
          {can("shop.manage") && l.kind === "storage" && !l.archived_at && <Button size="sm" variant="ghost" aria-label={`Add inside ${l.code}`} onClick={() => setAdd({ parent: l.id })}><Plus className="size-4" /></Button>}
        </div>
        {isOpen && kids.length > 0 && <ul className="ml-5 border-l border-line pl-2">{kids.map((k) => <Node key={k.id} l={k} />)}</ul>}
      </li>
    );
  };
  const roots = (locs.children.get(null) ?? []).filter(visible);
  return (
    <div>
      <PageHeader title="Locations" subtitle="Floors, rooms, racks, shelves and bins. Works offline."
        actions={<>{can("shop.manage") && <Button variant="primary" onClick={() => setAdd({ parent: null })}><Plus className="size-4" />Add location</Button>}
          <LinkButton href="/locations/labels"><Printer className="size-4" />QR labels</LinkButton></>} />
      <Card>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Input placeholder="Search code or name" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search locations" />
          <button className="text-[13px] text-primary hover:underline" onClick={() => setOpen(new Set(locs.list.map((l) => l.id)))}>Expand all</button>
          <button className="text-[13px] text-primary hover:underline" onClick={() => setOpen(new Set())}>Collapse all</button>
          <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />Show archived</label>
        </div>
        {locs.list.length === 0 ? <Empty title="No locations yet" action={can("shop.manage") && <Button variant="primary" onClick={() => setAdd({ parent: null })}>Add the first location</Button>}>
          Start with the top level (for example Ground Floor), then add racks and shelves inside.</Empty> :
          hits ? <ul>{hits.map((l) => <li key={l.id}><Link href={`/locations/view?id=${l.id}`} className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-hover">
            <span className="rounded border border-line bg-surface px-1.5 font-mono text-[12px]">{locs.info.get(l.id)!.label}</span>{locs.info.get(l.id)!.names.join(" › ")}</Link></li>)}
            {!hits.length && <Empty title="No location matches" />}</ul> :
          <ul>{roots.map((l) => <Node key={l.id} l={l} />)}</ul>}
      </Card>
      {add && <LocationForm open onClose={() => setAdd(null)} parentId={add.parent} />}
    </div>
  );
}
