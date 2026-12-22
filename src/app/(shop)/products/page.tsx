"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import { FileUp, Plus } from "lucide-react";
import { useCan } from "@/components/app";
import { Badge, Card, Empty, Input, LinkButton, PageHeader, Select, Table } from "@/components/ui";
import { useCatalog, useRows } from "@/modules/data";
import { useAvailable } from "@/modules/alerts";
import { formatINR, formatQty } from "@/lib/money";

export default function ProductsPage() {
  const can = useCan();
  const cat = useCatalog();
  const { available } = useAvailable();
  const categories = useRows("categories");
  const [q, setQ] = useState("");
  const [catId, setCatId] = useState("");
  const [archived, setArchived] = useState(false);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const products = [...cat.products.values()].filter((p) => (archived ? !!p.archived_at : !p.archived_at) && (!catId || p.category_id === catId));
  const byProduct = useMemo(() => {
    const m = new Map<string, typeof cat.items>();
    for (const i of cat.items) { const l = m.get(i.product.id); if (l) l.push(i); else m.set(i.product.id, [i]); }
    return m;
  }, [cat]);
  const rows = products.map((p) => ({ p, vs: byProduct.get(p.id) ?? [] }))
    .filter((r) => words.every((w) => r.p.name.toLowerCase().includes(w) || r.vs.some((v) => v.variant.sku.toLowerCase().includes(w) || v.barcodes.some((b) => b.includes(w)))))
    .sort((a, b) => a.p.name.localeCompare(b.p.name));
  return (
    <div>
      <PageHeader title="Products" subtitle={`${products.length} product(s)`} actions={can("catalogue.edit") && <>
        <LinkButton href="/products/edit" variant="primary"><Plus className="size-4" />Add product</LinkButton>
        <LinkButton href="/products/import"><FileUp className="size-4" />Import CSV</LinkButton></>} />
      <Card pad={false}>
        <div className="flex flex-wrap gap-2 border-b border-line p-3">
          <Input placeholder="Search name, SKU or barcode" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search products" />
          <Select value={catId} onChange={(e) => setCatId(e.target.value)} className="max-w-xs" aria-label="Category">
            <option value="">All categories</option>{(categories ?? []).map((c) => <option key={c.id} value={c.id}>{c.name as string}</option>)}</Select>
          <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />Archived</label>
        </div>
        <Table head={["Product", "SKU", "Price", "Available", ""]} empty={!rows.length && <Empty title={cat.items.length ? "Nothing matches" : "No products yet"} />}>
          {rows.map(({ p, vs }) => {
            const def = vs.find((v) => v.variant.is_default) ?? vs[0];
            const avail = vs.reduce((t, v) => t + Number(available.get(v.variant.id) ?? 0), 0);
            return (
              <tr key={p.id}>
                <td><Link href={`/products/view?id=${p.id}`} className="font-medium hover:underline">{p.name}</Link>
                  {vs.length > 1 && <span className="ml-2 text-[12px] text-muted">{vs.length} variants</span>}</td>
                <td className="text-muted">{def?.variant.sku}</td>
                <td className="num">{def ? formatINR(def.variant.selling_price as string) : ""}</td>
                <td className="num">{formatQty(String(avail))}</td>
                <td>{p.track_batch && <Badge>batches</Badge>}</td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </div>
  );
}
