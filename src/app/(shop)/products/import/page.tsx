"use client";
import { useState } from "react";
import { Download, Upload } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { Badge, Button, Card, Notice, PageHeader, Table, toast } from "@/components/ui";
import { useCatalog, useLocations, useRows } from "@/modules/data";
import { productCreate, stockIn, upsertEntity } from "@/modules/ops";
import { downloadText, parseCsv, toCsv } from "@/lib/csv";
import { parseMoney, parseQtyOrZero, toUnits } from "@/lib/money";
import { shortCode, uuidv7 } from "@/lib/ids";

const COLUMNS = ["name", "sku", "barcode", "price", "mrp", "category", "brand", "unit", "hsn", "min_stock", "reorder_qty", "opening_qty", "location"];
interface Parsed { line: number; data: Record<string, string>; errors: string[] }

/** CSV import: every row is validated first; nothing is saved until the preview is accepted. Formula-looking cells are safe (CSV-1). */
export default function ImportPage() {
  const can = useCan();
  const { actor, commit, device } = useShop();
  const cat = useCatalog();
  const locs = useLocations();
  const categories = useRows("categories"), brands = useRows("brands"), units = useRows("units");
  const [rows, setRows] = useState<Parsed[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const locByLabel = new Map(locs.list.filter((l) => !l.archived_at).map((l) => [locs.info.get(l.id)!.codes.join("/").toLowerCase(), l.id]));

  function parse(text: string) {
    const grid = parseCsv(text.replace(/^﻿/, ""));
    if (!grid.length) return setRows([]);
    const head = grid[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
    const skus = new Set(cat.items.map((i) => i.variant.sku.toLowerCase()));
    const codes = new Set(cat.barcodes.map((b) => String(b.barcode).toLowerCase()));
    const seenSku = new Set<string>(), seenCode = new Set<string>();
    const out: Parsed[] = [];
    grid.slice(1).forEach((cells, n) => {
      if (cells.every((c) => !c.trim())) return;
      const d: Record<string, string> = {};
      head.forEach((h, i) => { d[h] = (cells[i] ?? "").trim(); });
      const e: string[] = [];
      if (!d.name) e.push("name missing");
      if (d.name && d.name.length > 160) e.push("name too long");
      if (d.sku) { if (skus.has(d.sku.toLowerCase()) || seenSku.has(d.sku.toLowerCase())) e.push("SKU already used"); seenSku.add(d.sku.toLowerCase()); }
      for (const b of (d.barcode ?? "").split(/[\s;|]+/).filter(Boolean)) {
        if (!/^[A-Za-z0-9-]{3,48}$/.test(b)) e.push(`barcode ${b} invalid`);
        else if (codes.has(b.toLowerCase()) || seenCode.has(b.toLowerCase())) e.push(`barcode ${b} already used`);
        seenCode.add(b.toLowerCase());
      }
      for (const k of ["price", "mrp"]) if (d[k] && parseMoney(d[k]) === null) e.push(`${k} is not a number`);
      for (const k of ["min_stock", "reorder_qty", "opening_qty"]) if (d[k] && parseQtyOrZero(d[k]) === null) e.push(`${k} is not a number`);   // 0 = none
      if (d.opening_qty && toUnits(parseQtyOrZero(d.opening_qty) ?? "0") > 0n && !locByLabel.get((d.location ?? "").toLowerCase())) e.push("opening stock needs a known location path (e.g. GF/A/A1)");
      if (d.unit && !(units ?? []).some((u) => String(u.name).toLowerCase() === d.unit.toLowerCase())) e.push(`unit ${d.unit} unknown`);
      out.push({ line: n + 2, data: d, errors: e });
    });
    setRows(out);
  }

  async function run() {
    if (!rows) return;
    setBusy(true); setProgress(0);
    const catIds = new Map((categories ?? []).map((c) => [String(c.name).toLowerCase(), c.id]));
    const brandIds = new Map((brands ?? []).map((c) => [String(c.name).toLowerCase(), c.id]));
    const unitIds = new Map((units ?? []).map((c) => [String(c.name).toLowerCase(), c.id]));
    const ensure = async (map: Map<string, string>, entity: "categories" | "brands", name: string) => {
      if (!name) return null;
      const k = name.toLowerCase();
      if (!map.has(k)) {
        const nid = uuidv7();
        await commit(upsertEntity(entity === "categories" ? "category.upsert" : "brand.upsert", entity, null, nid, { name, ...(entity === "categories" ? { parent_id: null } : {}) }, `Add ${name}`)!);
        map.set(k, nid);
      }
      return map.get(k)!;
    };
    const opening: { variantId: string; locationId: string; qty: string }[] = [];
    let done = 0;
    try {
      for (const r of rows.filter((x) => !x.errors.length)) {
        const d = r.data;
        const pid = uuidv7(), vid = uuidv7();
        const fields = { name: d.name, category_id: await ensure(catIds, "categories", d.category), brand_id: await ensure(brandIds, "brands", d.brand),
          unit_id: d.unit ? unitIds.get(d.unit.toLowerCase()) ?? null : null, hsn_code: d.hsn || null, tax_category_id: null, description: null, track_batch: false, track_expiry: false };
        const settings = d.min_stock || d.reorder_qty ? { min_stock: parseQtyOrZero(d.min_stock || "0")!, reorder_qty: parseQtyOrZero(d.reorder_qty || "0")! } : undefined;
        await commit(productCreate(pid, fields, [{ id: vid, is_default: true, name: null, sku: d.sku || `P-${shortCode(6)}`,
          selling_price: can("catalogue.prices") ? parseMoney(d.price || "0")! : "0.00", mrp: can("catalogue.prices") && d.mrp ? parseMoney(d.mrp) : null,
          price_includes_tax: true, attributes: {}, barcodes: (d.barcode ?? "").split(/[\s;|]+/).filter(Boolean) }], settings, device?.shopId));
        if (d.opening_qty && toUnits(parseQtyOrZero(d.opening_qty)!) > 0n) opening.push({ variantId: vid, locationId: locByLabel.get(d.location.toLowerCase())!, qty: parseQtyOrZero(d.opening_qty)! });
        setProgress(++done);
      }
      if (opening.length && can("stock.move")) await commit(stockIn(actor!.userId, opening, "CSV import", "Opening stock", "opening"));
      toast.ok(`${done} product(s) saved on this device.`);
      setRows(null);
    } catch (e) {
      toast.error(`Stopped after ${done} product(s): ${String((e as Error).message ?? e)}`);
    } finally { setBusy(false); }
  }

  if (!can("catalogue.edit")) return <Notice tone="critical">You do not have permission to import products.</Notice>;
  const ok = rows?.filter((r) => !r.errors.length).length ?? 0;
  return (
    <div>
      <PageHeader title="Import products" subtitle="From a CSV file (Excel: Save as → CSV UTF-8)."
        actions={<Button onClick={() => downloadText("products-template.csv", toCsv(COLUMNS, [["Tata Salt 1kg", "", "8901058000017", "28", "30", "Grocery", "Tata", "Piece", "2501", "10", "24", "50", "GF/A/A1"]]))}>
          <Download className="size-4" />Template</Button>} />
      <Card>
        <label className="flex cursor-pointer flex-col items-center gap-2 rounded-md border-2 border-dashed border-line p-8 hover:border-primary/50">
          <Upload className="size-6 text-muted" /><span>Choose a CSV file</span>
          <input type="file" accept=".csv,text/csv" className="sr-only" onChange={async (e) => { const f = e.target.files?.[0]; if (f) parse(await f.text()); }} />
        </label>
        <p className="mt-2 text-[12px] text-muted">Columns: {COLUMNS.join(", ")}. Location is the code path, e.g. GF/A/A1. Several barcodes: separate with ;</p>
      </Card>
      {rows && <Card className="mt-3" title={`${ok} of ${rows.length} rows ready`} actions={<Button variant="primary" busy={busy} disabled={!ok} onClick={run}>
        {busy ? `Saving ${progress}/${ok}` : `Import ${ok} product(s)`}</Button>} pad={false}>
        <Table all head={["Line", "Name", "SKU", "Price", "Opening", "Status"]}>
          {rows.slice(0, 500).map((r) => <tr key={r.line}><td>{r.line}</td><td>{r.data.name}</td><td>{r.data.sku || <span className="text-muted">auto</span>}</td>
            <td className="num">{r.data.price}</td><td className="num">{r.data.opening_qty} {r.data.location}</td>
            <td>{r.errors.length ? <Badge tone="critical">{r.errors.join("; ")}</Badge> : <Badge tone="ok">ok</Badge>}</td></tr>)}
        </Table>
      </Card>}
    </div>
  );
}
