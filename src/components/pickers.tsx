"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Camera, Search, X } from "lucide-react";
import { useApp } from "./app";
import { useCatalog, useLocations, useStock, type CatalogItem } from "@/modules/data";
import { Button, Input, Modal, Select, cx } from "./ui";
import { formatQty, toUnits } from "@/lib/money";
import { NO_BATCH } from "@/modules/batches";

/** The location code chip ("GF · A · A1 · 02"): same text as the printed QR label. */
export function ShelfChip({ locationId, className }: { locationId: string | null | undefined; className?: string }) {
  const { info } = useLocations();
  const i = locationId ? info.get(locationId) : undefined;
  if (!i) return <span className="text-muted">—</span>;
  return (
    <span title={i.names.join(" › ")} className={cx("inline-flex items-center rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] whitespace-nowrap",
      i.loc.archived_at && "line-through opacity-60", className)}>{i.label}</span>
  );
}

export function LocationSelect({ value, onChange, id, includeSpecial = true, stockOnly = true, placeholder = "Choose location", filter }: {
  value: string; onChange: (v: string) => void; id?: string; includeSpecial?: boolean; stockOnly?: boolean; placeholder?: string;
  filter?: (locId: string) => boolean;
}) {
  const { list, info } = useLocations();
  const opts = list.filter((l) => !l.archived_at && (!stockOnly || l.holds_stock) && (includeSpecial || l.kind === "storage") && (!filter || filter(l.id)))
    .map((l) => ({ id: l.id, label: info.get(l.id)!.label, name: info.get(l.id)!.names.join(" › ") }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} aria-label={id ? undefined : "Location"}>
      <option value="">{placeholder}</option>
      {opts.map((o) => <option key={o.id} value={o.id}>{o.label} — {o.name}</option>)}
    </Select>
  );
}

/**
 * Search or scan. USB scanners type quickly and press Enter: an exact barcode/SKU match is picked immediately.
 * Works fully offline from local data.
 */
export function ProductPicker({ onPick, autoFocus, placeholder = "Scan barcode or search product…", showStock = true, inputRef }: {
  onPick: (item: CatalogItem) => void; autoFocus?: boolean; placeholder?: string; showStock?: boolean; inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const cat = useCatalog();
  const stock = useStock();
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [cam, setCam] = useState(false);
  const [miss, setMiss] = useState<string | null>(null);
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  const results = useMemo(() => cat.search(q, { limit: 12 }), [cat, q]);
  useEffect(() => setHi(0), [q]);
  const pick = (it: CatalogItem) => { onPick(it); setQ(""); setMiss(null); ref.current?.focus(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, results.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const exact = cat.exactCode(q);
      if (exact) pick(exact);
      else if (results[hi]) pick(results[hi]);
      else if (q.trim()) setMiss(q.trim());
    } else if (e.key === "Escape") setQ("");
  };
  return (
    <div className="relative">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted" aria-hidden />
          <Input ref={ref} value={q} onChange={(e) => { setQ(e.target.value); setMiss(null); }} onKeyDown={onKey} autoFocus={autoFocus}
            placeholder={placeholder} className="pl-8" aria-label="Product search or barcode" role="combobox" aria-expanded={results.length > 0}
            aria-controls="product-results" autoComplete="off" data-testid="product-search" />
        </div>
        <Button type="button" onClick={() => setCam(true)} aria-label="Scan with camera" title="Scan with camera"><Camera className="size-4" /></Button>
      </div>
      {miss && <p className="mt-1 text-[13px] text-critical" role="alert">No product with code or name “{miss}”.</p>}
      {q && results.length > 0 && (
        <ul id="product-results" role="listbox" className="absolute z-30 mt-1 max-h-80 w-full overflow-y-auto rounded-md border border-line bg-panel shadow-lg">
          {results.map((r, i) => (
            <li key={r.variant.id} role="option" aria-selected={i === hi} onMouseDown={(e) => { e.preventDefault(); pick(r); }} onMouseEnter={() => setHi(i)}
              className={cx("flex cursor-pointer items-center justify-between gap-3 px-3 py-2", i === hi && "bg-hover")}>
              <span className="min-w-0"><span className="block truncate font-medium">{r.label}</span>
                <span className="text-[12px] text-muted">{r.variant.sku}{r.barcodes[0] ? ` · ${r.barcodes[0]}` : ""}</span></span>
              {showStock && <span className="num text-[13px] text-muted">{formatQty(stock.sum(stock.byVariant.get(r.variant.id), (c) => c.condition === "sellable"))} in stock</span>}
            </li>
          ))}
        </ul>
      )}
      <CameraScanner open={cam} onClose={() => setCam(false)} onCode={(code) => {
        setCam(false);
        const it = cat.exactCode(code);
        if (it) pick(it); else { setQ(code); setMiss(code); }
      }} />
    </div>
  );
}

/** Camera scanning with ZXing (needs HTTPS or localhost). Loaded only when opened. */
export function CameraScanner({ open, onClose, onCode }: { open: boolean; onClose: () => void; onCode: (code: string) => void }) {
  // the dialog mounts its content after it opens: start only once the <video> element exists (a ref read in the effect
  // was still null, so ZXing decoded from a detached element and the preview stayed black)
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const onCodeRef = useRef(onCode);
  useEffect(() => { onCodeRef.current = onCode; }, [onCode]);
  useEffect(() => { if (!open) setErr(null); }, [open]);
  useEffect(() => {
    if (!open || !video) return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      try {
        const { BrowserMultiFormatReader } = await import("@zxing/browser");
        const reader = new BrowserMultiFormatReader();
        const box: { controls?: { stop: () => void } } = {};
        box.controls = await reader.decodeFromVideoDevice(undefined, video, (res) => {
          if (res && !cancelled) { cancelled = true; box.controls?.stop(); onCodeRef.current(res.getText()); }
        });
        if (cancelled) box.controls.stop(); else stop = () => box.controls?.stop();
      } catch (e) {
        setErr((e as Error).name === "NotAllowedError" ? "Camera permission was refused." : "No camera available. Use a USB scanner or type the code.");
      }
    })();
    return () => { cancelled = true; stop?.(); };
  }, [open, video]);
  return (
    <Modal open={open} onClose={onClose} title="Scan with camera">
      {err ? <p className="text-critical">{err}</p> : <video ref={setVideo} data-testid="camera-preview" className="aspect-video w-full rounded bg-black" muted playsInline />}
      <p className="mt-2 text-[13px] text-muted">Point the camera at a barcode or a location QR label.</p>
      <div className="mt-3 flex justify-end"><Button onClick={onClose}><X className="size-4" />Close</Button></div>
    </Modal>
  );
}

/** Batch select for batch-tracked products (FEFO order). With a location it shows what is there in `condition`. */
export function BatchSelect({ variantId, value, onChange, locationId, condition = "sellable", id, label = "Batch", extra }: { variantId: string; value: string; onChange: (v: string) => void; locationId?: string; condition?: string; id?: string; label?: string; extra?: ReactNode }) {
  const stock = useStock();
  const { db } = useApp();
  const batches = useLiveQuery(async () => (db ? await db.entity("batches").where("variant_id").equals(variantId).toArray() : []), [db, variantId]);
  const sorted = [...((batches ?? []) as unknown as { id: string; batch_no: string; expiry_date: string | null }[])].sort((a, b) => (a.expiry_date ?? "9999").localeCompare(b.expiry_date ?? "9999"));
  const here = (batch: string) => locationId ? ` — ${formatQty(stock.qty(variantId, locationId, condition, batch))}${condition === "sellable" ? "" : ` ${condition}`} here` : "";
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} aria-label={id ? undefined : label}>
      <option value="">Choose batch</option>
      {sorted.map((b) => <option key={b.id} value={b.id}>{b.batch_no}{b.expiry_date ? ` (exp ${b.expiry_date})` : ""}
        {here(b.id)}</option>)}
      {(value === NO_BATCH || (locationId && toUnits(stock.qty(variantId, locationId, condition, NO_BATCH)) > 0n)) && <option value={NO_BATCH}>No batch recorded{here(NO_BATCH)}</option>}
      {extra}
    </Select>
  );
}
