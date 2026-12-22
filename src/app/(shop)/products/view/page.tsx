"use client";
import { VaultUnlockInline } from "@/components/vault-unlock";
import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import { Archive, Pencil, RotateCcw, X } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { LocationSelect, ShelfChip } from "@/components/pickers";
import { Badge, Button, Card, ConfirmButton, Empty, Field, Input, LinkButton, Loading, Notice, PageHeader, Table, toast, useSubmitOnce } from "@/components/ui";
import { useCatalog, useReservations, useRows, useStock } from "@/modules/data";
import { useAvailable } from "@/modules/alerts";
import { barcodeRemove, costSetAverage, variantSettings } from "@/modules/ops";
import { batchSetExpiry, expiryProblem, needsExpiry, resendBatchWithExpiry } from "@/modules/batches";
import { useCosts, usePendingCostOps, useVaultUnlocked } from "@/modules/costs";
import { deviceClient } from "@/lib/supabase/browser";
import type { Row } from "@/offline/db";
import { formatINR, formatQty, parseMoney, parseQty, toUnits } from "@/lib/money";

export default function ProductView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const { db, device, commit } = useShop();
  const cat = useCatalog();
  const stock = useStock();
  const resv = useReservations();
  const { physical, reserved, available } = useAvailable();
  const settings = useRows("shop_variant_settings");
  const categories = useRows("categories"), brands = useRows("brands"), units = useRows("units");
  const p = cat.products.get(id);
  const variants = cat.items.filter((i) => i.product.id === id).sort((a, b) => Number(b.variant.is_default) - Number(a.variant.is_default));
  const img = useProductImage(p?.image_path ?? null, id);
  if (cat.loading) return <Loading />;
  if (!p) return <Notice tone="critical" title="Product not found" />;
  const name = (rows: { id: string; name?: unknown }[] | undefined, rid: string | null) => (rows ?? []).find((r) => r.id === rid)?.name as string | undefined;
  const setArchived = async (archived: boolean) => {
    await commit({ type: "product.update", payload: { id, fields: { archived_at: archived ? new Date().toISOString() : null }, base: { archived_at: p.archived_at } },
      summary: `${archived ? "Archive" : "Restore"} ${p.name}`, rows: [{ entity: "products", row: { ...(p as unknown as Row), archived_at: archived ? new Date().toISOString() : null } }] });
    toast.ok("Saved on this device.");
  };
  return (
    <div>
      <PageHeader title={p.name} subtitle={<span className="flex flex-wrap gap-2">{name(categories, p.category_id) && <Badge>{name(categories, p.category_id)}</Badge>}
        {name(brands, p.brand_id) && <Badge>{name(brands, p.brand_id)}</Badge>}{p.archived_at && <Badge tone="critical">archived</Badge>}
        {p.hsn_code && <span>HSN {p.hsn_code}</span>}<span>Unit: {name(units, p.unit_id) ?? "—"}</span></span>}
        actions={can("catalogue.edit") && <>
          <LinkButton href={`/products/edit?id=${id}`}><Pencil className="size-4" />Edit</LinkButton>
          {p.archived_at ? <Button onClick={() => setArchived(false)}><RotateCcw className="size-4" />Restore</Button> :
            <ConfirmButton confirm="Archive this product? It stays in history and past bills, but cannot be sold." onConfirm={() => setArchived(true)}><Archive className="size-4" />Archive</ConfirmButton>}
        </>} />
      <div className="grid gap-4 lg:grid-cols-[1fr_300px]">
        <div className="flex flex-col gap-4">
          {variants.map((v) => {
            const cells = (stock.byVariant.get(v.variant.id) ?? []).filter((c) => toUnits(c.shown) !== 0n);
            const s = settings?.find((x) => x.variant_id === v.variant.id && x.shop_id === device.shopId);
            return (
              <Card key={v.variant.id} title={<span>{v.variant.is_default ? "Main" : v.variant.name} <span className="font-normal text-muted">· {v.variant.sku}</span></span>}
                actions={<span className="num font-semibold">{formatINR(v.variant.selling_price as string)}{v.variant.mrp ? <span className="ml-2 text-[12px] font-normal text-muted">MRP {formatINR(v.variant.mrp as string)}</span> : null}</span>}>
                <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[13px]"><span className="text-muted">Barcodes:</span>
                  {v.barcodes.length ? v.barcodes.map((b) => <span key={b} className="inline-flex items-center gap-1 rounded border border-line px-1.5 font-mono text-[12px]">{b}
                    {can("catalogue.edit") && <button aria-label={`Remove barcode ${b}`} onClick={async () => { const row = cat.barcodes.find((x) => x.barcode === b); if (row) { await commit(barcodeRemove(row)); toast.ok("Saved on this device."); } }}><X className="size-3" /></button>}</span>) : <span className="text-muted">none</span>}
                </div>
                <dl className="mb-3 grid grid-cols-3 gap-2 rounded-md bg-surface p-2 text-center text-[13px]" data-testid="variant-stock-split">
                  <div><dt className="text-muted">Physical (sellable, on shelves)</dt><dd className="num font-semibold">{formatQty(physical.get(v.variant.id) ?? "0")}</dd></div>
                  <div><dt className="text-muted">Reserved</dt><dd className="num font-semibold">{reserved.get(v.variant.id) && can("stock.reserve")
                    ? <Link className="text-primary hover:underline" href={`/stock/reservations?variant=${v.variant.id}`}>{formatQty(reserved.get(v.variant.id)!)}</Link> : formatQty(reserved.get(v.variant.id) ?? "0")}</dd></div>
                  <div><dt className="text-muted">Available to sell</dt><dd className="num font-semibold">{formatQty(available.get(v.variant.id) ?? "0")}</dd></div>
                </dl>
                <Table all head={["Location", "Condition", "Quantity", "Reserved"]} empty={!cells.length && <p className="px-3 py-2 text-muted">No stock recorded.</p>}>
                  {cells.map((c) => <tr key={c.key}><td><Link href={`/locations/view?id=${c.locationId}`}><ShelfChip locationId={c.locationId} /></Link></td>
                    <td>{c.condition === "sellable" ? "Sellable" : <Badge tone="low">{c.condition}</Badge>}{c.batchId && <BatchLabel id={c.batchId} />}</td>
                    <td className="num">{formatQty(c.shown)} {toUnits(c.pending) !== 0n && <Badge tone="info">pending</Badge>}</td>
                    <td className="num">{c.condition === "sellable" && resv.reservedAt(c.variantId, c.locationId) > 0n ? formatQty(resv.at(c.variantId, c.locationId).reserved) : ""}</td></tr>)}
                </Table>
                {p.track_batch && <Batches variantId={v.variant.id} trackExpiry={p.track_expiry} />}
                {can("catalogue.edit") && <StockLevels key={String(s?.id ?? "none")} variantId={v.variant.id} current={s ?? null} onSave={async (vals) => { await commit(variantSettings(device.shopId, v.variant.id, s ?? null, vals)); toast.ok("Saved on this device."); }} />}
                <CostBox variantId={v.variant.id} />
              </Card>
            );
          })}
        </div>
        <div className="flex flex-col gap-4">
          <Card title="Photo">{img ? (
            // eslint-disable-next-line @next/next/no-img-element -- blob: and short-lived signed URLs are never optimised or cached
            <img src={img} alt={p.name} className="w-full rounded" />) : <Empty title="No photo" />}</Card>
          {p.description && <Card title="Description"><p className="whitespace-pre-wrap">{p.description}</p></Card>}
          <PendingOps id={id} db={db} />
        </div>
      </div>
    </div>
  );
}

function BatchLabel({ id }: { id: string }) {
  const b = useRows("batches")?.find((x) => x.id === id);
  return b ? <span className="ml-1 text-[12px] text-muted">batch {b.batch_no as string}{b.expiry_date ? ` · exp ${b.expiry_date}` : ""}</span> : null;
}

/** Batches of one variant; the expiry date can be corrected, also for batches saved before a date was required (D64). */
function Batches({ variantId, trackExpiry }: { variantId: string; trackExpiry: boolean }) {
  const can = useCan();
  const { db, session, commit } = useShop();
  const rows = useLiveQuery(async () => (await db.entity("batches").where("variant_id").equals(variantId).toArray())
    .sort((a, b) => String(a.expiry_date ?? "9999").localeCompare(String(b.expiry_date ?? "9999")) || String(a.batch_no).localeCompare(String(b.batch_no))), [db, variantId]);
  const [edit, setEdit] = useState<{ id: string; date: string } | null>(null);
  const saving = useSubmitOnce();
  if (!rows?.length) return null;
  const save = (b: Row) => saving.run(async () => {
    try {
      // the server refused this batch for want of a date: send it again instead of changing a batch it does not have
      const refused = (await db.outbox.where("status").equals("failed").toArray()).find((o) => needsExpiry(o) && o.envelope?.payload.id === b.id);
      if (refused && edit!.date) await resendBatchWithExpiry(db, session!, refused.opId, edit!.date);
      else { const input = batchSetExpiry(b, edit!.date, trackExpiry); if (input) await commit(input); }
      toast.ok("Saved on this device."); setEdit(null);
    } catch (e) { toast.error(String((e as Error).message ?? e)); }
  });
  return (
    <div className="mt-3" data-testid="batches">
      <Table all head={["Batch", "Expiry date", ""]}>
        {rows.map((b) => {
          const editing = edit?.id === b.id, problem = editing ? expiryProblem(edit.date, trackExpiry) : null;
          return <tr key={b.id}><td>{b.batch_no as string}</td>
            <td>{editing ? <><Input type="date" className="w-40" aria-label={`Expiry date of batch ${b.batch_no}`} value={edit.date} aria-invalid={!!problem} onChange={(e) => setEdit({ id: b.id, date: e.target.value })} />
              {problem && <p role="alert" className="mt-1 text-[13px] text-critical">{problem[0].toUpperCase() + problem.slice(1)}</p>}</>
              : (b.expiry_date as string) ?? (trackExpiry ? <Badge tone="low">no expiry date</Badge> : "—")}</td>
            <td className="text-right">{can("catalogue.edit") && (editing ? <span className="inline-flex gap-1"><Button size="sm" onClick={() => setEdit(null)}>Cancel</Button>
              <Button size="sm" variant="primary" busy={saving.busy} disabled={!!problem} onClick={() => void save(b)}>Save date</Button></span>
              : <Button size="sm" aria-label={`Change expiry date of batch ${b.batch_no}`} onClick={() => setEdit({ id: b.id, date: (b.expiry_date as string) ?? "" })}>Change date</Button>)}</td></tr>;
        })}
      </Table>
    </div>
  );
}

function StockLevels({ current, onSave }: { variantId: string; current: Record<string, unknown> | null; onSave: (v: Record<string, unknown>) => Promise<void> }) {
  const [min, setMin] = useState(current ? formatQty(String(current.min_stock)) : "");
  const [reorder, setReorder] = useState(current ? formatQty(String(current.reorder_qty)) : "");
  const [max, setMax] = useState(current?.max_stock ? formatQty(String(current.max_stock)) : "");
  const [loc, setLoc] = useState((current?.default_location_id as string) ?? "");
  const valid = [min, reorder, max].every((x) => !x || parseQty(x) !== null);
  return (
    <details className="mt-3 rounded-md border border-line p-3">
      <summary className="cursor-pointer text-[13px] font-medium">Stock levels and usual location</summary>
      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <Field label="Minimum">{(i) => <Input id={i} value={min} onChange={(e) => setMin(e.target.value)} inputMode="decimal" />}</Field>
        <Field label="Reorder qty">{(i) => <Input id={i} value={reorder} onChange={(e) => setReorder(e.target.value)} inputMode="decimal" />}</Field>
        <Field label="Maximum">{(i) => <Input id={i} value={max} onChange={(e) => setMax(e.target.value)} inputMode="decimal" />}</Field>
        <Field label="Usual location">{(i) => <LocationSelect id={i} value={loc} onChange={setLoc} includeSpecial={false} />}</Field>
      </div>
      <Button className="mt-2" size="sm" disabled={!valid} onClick={() => onSave({ min_stock: parseQty(min || "0"), reorder_qty: parseQty(reorder || "0"), max_stock: max ? parseQty(max) : null, default_location_id: loc || null })}>Save levels</Button>
    </details>
  );
}

function CostBox({ variantId }: { variantId: string }) {
  const can = useCan();
  const { commit } = useShop();
  const unlocked = useVaultUnlocked();
  const costs = useCosts<{ variant_id: string; avg_cost: string; last_cost: string }>("variant_costs");
  const pending = usePendingCostOps<{ variantId: string; avgCost: string }>("cost.set_average").filter((p) => p.variantId === variantId).at(-1);
  const [val, setVal] = useState(""); const [reason, setReason] = useState("");
  if (!can("cost.view")) return null;
  if (!unlocked) return <div className="mt-3"><VaultUnlockInline /></div>;
  const c = costs?.find((x) => x.variant_id === variantId);
  return (
    <div className="mt-3 rounded-md bg-surface p-3 text-[13px]">
      <p>Average cost: <strong className="num">{c ? formatINR(c.avg_cost) : "not set"}</strong>{c?.last_cost && <> · last purchase {formatINR(c.last_cost)}</>}</p>
      {pending && <p className="mt-1">New average cost <strong className="num">{formatINR(pending.avgCost)}</strong> <Badge tone="low">waiting to sync</Badge></p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Input className="w-28" placeholder="New cost" value={val} onChange={(e) => setVal(e.target.value)} inputMode="decimal" aria-label="New average cost" />
        <Input className="w-56" placeholder="Reason (opening cost, correction…)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" />
        <Button size="sm" disabled={!parseMoney(val) || !reason.trim()} onClick={async () => {
          try { await commit(costSetAverage(variantId, parseMoney(val)!, reason.trim())); setVal(""); setReason(""); toast.ok("Saved (encrypted) on this device. Syncs with your online sign-in."); }
          catch (e) { toast.error(String((e as Error).message ?? e)); } }}>Set cost</Button>
      </div>
    </div>
  );
}

function PendingOps({ id, db }: { id: string; db: import("@/offline/db").ShopDB }) {
  const ops = useLiveQuery(async () => (await db.outbox.where("status").anyOf("pending", "failed", "syncing").toArray())
    .filter((o) => JSON.stringify(o.envelope?.payload ?? {}).includes(id)), [db, id]);
  if (!ops?.length) return null;
  return <Card title="Not yet synced"><ul className="text-[13px]">{ops.map((o) => <li key={o.opId}>{o.summary} <Badge tone={o.status === "failed" ? "critical" : "info"}>{o.status}</Badge></li>)}</ul></Card>;
}

/** Local queued photo first (works offline); otherwise a short-lived signed URL when online. Never cached by the service worker. */
function useProductImage(path: string | null, productId: string) {
  const { db } = useShop();
  const [url, setUrl] = useState<string | null>(null);
  const local = useLiveQuery(async () => (path ? (await db.uploads.where("status").anyOf("pending", "failed").toArray()).find((u) => u.path === path) ?? null : null), [db, path]);
  useEffect(() => {
    let revoke: string | null = null, live = true;
    if (local === undefined) return;   // the device's own queue is still being read: do not ask the server yet
    if (local?.blob) { revoke = URL.createObjectURL(local.blob); setUrl(revoke); }
    else if (path && navigator.onLine) void deviceClient().storage.from("product-images").createSignedUrl(path, 300)
      .then(({ data }) => { if (live) setUrl(data?.signedUrl ?? null); });   // a late answer never replaces a newer photo
    else setUrl(null);
    return () => { live = false; if (revoke) URL.revokeObjectURL(revoke); };
  }, [local, path, productId]);
  return url;
}
