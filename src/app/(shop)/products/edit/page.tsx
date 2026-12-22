"use client";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useNavigate } from "@/components/navigate";
import { Plus, Trash2 } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { LocationSelect } from "@/components/pickers";
import { Button, Card, Field, Input, Loading, Notice, PageHeader, Select, Textarea, toast } from "@/components/ui";
import { useCatalog, useRows, type Product, type Variant } from "@/modules/data";
import { mergePayload, productCreate, upsertEntity, variantUpsert, barcodeAdd, type VariantDraft } from "@/modules/ops";
import { uuidv7, shortCode } from "@/lib/ids";
import type { Row } from "@/offline/db";
import { fromUnits, parseMoney, parseQty, toUnits } from "@/lib/money";

export default function EditProductPage() { return <Suspense><Edit /></Suspense>; }

interface VForm { id: string; existing: boolean; is_default: boolean; name: string; sku: string; price: string; mrp: string; barcodes: string; existingBarcodes: string[] }

function Edit() {
  const id = useSearchParams().get("id");
  const router = useRouter();
  const navigate = useNavigate();
  const can = useCan();
  const { db, device, commit } = useShop();
  const cat = useCatalog();
  const categories = useRows("categories"), brands = useRows("brands"), units = useRows("units"), taxes = useRows("tax_categories");
  const product = id ? cat.products.get(id) : undefined;
  const [f, setF] = useState({ name: "", category_id: "", brand_id: "", unit_id: "", tax_category_id: "", hsn_code: "", description: "", track_batch: false, track_expiry: false });
  // edits apply to the latest form: "Add" for a category or brand may finish between a keystroke and the last render
  const patch = (p: Partial<typeof f>) => setF((cur) => ({ ...cur, ...p }));
  const [vs, setVs] = useState<VForm[]>([]);
  const [settings, setSettings] = useState({ min_stock: "", reorder_qty: "", max_stock: "", default_location_id: "" });
  const [image, setImage] = useState<File | null>(null);
  const [touched, setTouched] = useState(false);   // no complaints about an empty form nobody has typed in yet
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [newCat, setNewCat] = useState(""); const [newBrand, setNewBrand] = useState("");

  useEffect(() => {
    if (loaded || cat.loading) return;
    if (id && product) {
      setF({ name: product.name, category_id: product.category_id ?? "", brand_id: product.brand_id ?? "", unit_id: product.unit_id ?? "", tax_category_id: product.tax_category_id ?? "",
        hsn_code: product.hsn_code ?? "", description: product.description ?? "", track_batch: product.track_batch, track_expiry: product.track_expiry });
      setVs(cat.items.filter((i) => i.product.id === id).sort((a, b) => Number(b.variant.is_default) - Number(a.variant.is_default)).map((i) => ({
        id: i.variant.id, existing: true, is_default: i.variant.is_default, name: i.variant.name ?? "", sku: i.variant.sku, price: String(i.variant.selling_price ?? ""),
        mrp: i.variant.mrp ? String(i.variant.mrp) : "", barcodes: "", existingBarcodes: i.barcodes })));
      setLoaded(true);
    } else if (!id) {
      const pcs = (units ?? []).find((u) => /piece|pcs/i.test(String(u.name)));
      setF((x) => ({ ...x, unit_id: (pcs?.id as string) ?? "" }));
      setVs([{ id: uuidv7(), existing: false, is_default: true, name: "", sku: `P-${shortCode(6)}`, price: "", mrp: "", barcodes: "", existingBarcodes: [] }]);
      if (units) setLoaded(true);
    }
  }, [id, product, cat, loaded, units]);

  if (!can("catalogue.edit")) return <Notice tone="critical">You do not have permission to edit products.</Notice>;
  if (!loaded) return <Loading />;
  const prices = can("catalogue.prices");
  const allBarcodes = new Map(cat.barcodes.map((b) => [String(b.barcode).toLowerCase(), b.variant_id as string]));
  const errors: string[] = [];
  if (!f.name.trim()) errors.push("Product name is required.");
  const seen = new Set<string>();
  for (const v of vs) {
    if (!v.is_default && !v.name.trim()) errors.push("Each extra variant needs a name (e.g. size or colour).");
    if (v.price && parseMoney(v.price) === null) errors.push(`Price of ${v.sku} is not a number.`);
    if (v.mrp && parseMoney(v.mrp) === null) errors.push(`MRP of ${v.sku} is not a number.`);
    if (v.price && v.mrp && parseMoney(v.price) && parseMoney(v.mrp) && toUnits(parseMoney(v.price)!) > toUnits(parseMoney(v.mrp)!)) errors.push(`Price of ${v.sku} is above its MRP.`);
    for (const b of v.barcodes.split(/[\s,]+/).filter(Boolean)) {
      if (!/^[A-Za-z0-9-]{3,48}$/.test(b)) errors.push(`Barcode ${b} must be 3-48 letters, digits or dashes.`);
      const owner = allBarcodes.get(b.toLowerCase());
      if ((owner && owner !== v.id) || seen.has(b.toLowerCase())) errors.push(`Barcode ${b} already belongs to another product.`);
      seen.add(b.toLowerCase());
    }
    if (cat.items.some((i) => i.variant.sku.toLowerCase() === v.sku.toLowerCase() && i.variant.id !== v.id)) errors.push(`SKU ${v.sku} is already used.`);
  }

  async function quickAdd(entity: "categories" | "brands", name: string) {
    const nid = uuidv7();
    const input = upsertEntity(entity === "categories" ? "category.upsert" : "brand.upsert", entity, null, nid, { name: name.trim(), ...(entity === "categories" ? { parent_id: null } : {}) }, `Add ${entity === "categories" ? "category" : "brand"} ${name}`);
    if (input) await commit(input);
    return nid;
  }

  async function save() {
    setBusy(true);
    try {
      const fields: Record<string, unknown> = { name: f.name.trim(), category_id: f.category_id || null, brand_id: f.brand_id || null, unit_id: f.unit_id || null,
        tax_category_id: f.tax_category_id || null, hsn_code: f.hsn_code.trim() || null, description: f.description.trim() || null, track_batch: f.track_batch, track_expiry: f.track_expiry };
      const toDraft = (v: VForm): VariantDraft => ({ id: v.id, is_default: v.is_default, name: v.is_default ? null : v.name.trim(), sku: v.sku.trim(),
        selling_price: prices ? (parseMoney(v.price || "0") ?? "0.00") : "0.00", mrp: prices && v.mrp ? parseMoney(v.mrp) : null, price_includes_tax: true, attributes: {},
        barcodes: v.barcodes.split(/[\s,]+/).filter(Boolean) });
      let productId = id;
      if (!id) {
        productId = uuidv7();
        const s = settings.min_stock || settings.reorder_qty || settings.max_stock || settings.default_location_id ? {
          min_stock: parseQty(settings.min_stock || "0") ?? "0", reorder_qty: parseQty(settings.reorder_qty || "0") ?? "0",
          max_stock: settings.max_stock ? parseQty(settings.max_stock) : null, default_location_id: settings.default_location_id || null } : undefined;
        await commit(productCreate(productId, fields, vs.map(toDraft), s, device.shopId));
      } else {
        const { payload, changed } = mergePayload(id, product as never, fields);
        if (changed) await commit({ type: "product.update", payload, summary: `Edit product ${f.name}`, rows: [{ entity: "products", row: { ...(product as unknown as Row), ...fields } }] });
        for (const v of vs) {
          const d = toDraft(v);
          const cur = cat.byVariant.get(v.id)?.variant ?? null;
          if (v.existing) {
            const { barcodes, ...rest } = d;
            const next: Record<string, unknown> = { name: rest.name, sku: rest.sku, ...(prices ? { selling_price: rest.selling_price, mrp: rest.mrp } : {}) };
            const curView = cur ? { ...cur, selling_price: cur.selling_price !== null ? fromUnits(toUnits(String(cur.selling_price))) : null, mrp: cur.mrp !== null && cur.mrp !== undefined ? fromUnits(toUnits(String(cur.mrp))) : null } : null;
            const mp = mergePayload(v.id, curView as never, next);
            if (mp.changed) await commit({ type: "variant.upsert", payload: { productId: id, variant: { id: v.id, ...mp.payload.fields }, base: mp.payload.base },
              summary: `Edit variant ${rest.sku}`, rows: [{ entity: "product_variants", row: { ...(cur as Variant), ...next } as never }] });
            for (const b of barcodes) await commit(barcodeAdd(v.id, b));
          } else {
            const input = variantUpsert(id, null, d);
            if (input) await commit(input);
          }
        }
      }
      if (image && productId) {
        const ext = image.type === "image/png" ? "png" : image.type === "image/webp" ? "webp" : "jpg";
        const path = `${device.organizationId}/${productId}/${uuidv7()}.${ext}`;
        await db.uploads.put({ id: uuidv7(), path, blob: image, contentType: image.type, status: "pending", attempts: 0, createdAt: new Date().toISOString(), productId });
        // the record as just saved: the list on this page does not have a new product, or this edit, yet
        const cur = (await db.entity("products").get(productId)) as Product | undefined;
        await commit({ type: "product.update", payload: { id: productId, fields: { image_path: path }, base: { image_path: cur?.image_path ?? null } },
          summary: "Product image", rows: cur ? [{ entity: "products", row: { ...(cur as unknown as Row), image_path: path } }] : [] });
      }
      toast.ok("Saved on this device.");
      navigate(`/products/view?id=${productId}`);
    } catch (e) { toast.error(String((e as Error).message ?? e)); } finally { setBusy(false); }
  }

  const upd = (k: string, p: Partial<VForm>) => setVs((x) => x.map((v) => (v.id === k ? { ...v, ...p } : v)));
  const opt = (rows: { id: string; name?: unknown; archived_at?: unknown }[] | undefined) => (rows ?? []).filter((r) => !r.archived_at)
    .sort((a, b) => String(a.name).localeCompare(String(b.name))).map((r) => <option key={r.id} value={r.id}>{r.name as string}</option>);
  return (
    <div>
      <PageHeader title={id ? `Edit ${product?.name ?? "product"}` : "Add product"} />
      <div className="grid gap-4 lg:grid-cols-2" onChange={() => setTouched(true)}>
        <Card title="Details">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2">{(i) => <Input id={i} value={f.name} onChange={(e) => patch({ name: e.target.value })} autoFocus />}</Field>
            <Field label="Category">{(i) => <div className="flex gap-1"><Select id={i} value={f.category_id} onChange={(e) => patch({ category_id: e.target.value })}><option value="">—</option>{opt(categories as never)}</Select></div>}</Field>
            <Field label="New category">{(i) => <div className="flex gap-1"><Input id={i} value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="Name" />
              <Button disabled={!newCat.trim()} onClick={async () => { const c = await quickAdd("categories", newCat); patch({ category_id: c }); setNewCat(""); }}>Add</Button></div>}</Field>
            <Field label="Brand">{(i) => <Select id={i} value={f.brand_id} onChange={(e) => patch({ brand_id: e.target.value })}><option value="">—</option>{opt(brands as never)}</Select>}</Field>
            <Field label="New brand">{(i) => <div className="flex gap-1"><Input id={i} value={newBrand} onChange={(e) => setNewBrand(e.target.value)} placeholder="Name" />
              <Button disabled={!newBrand.trim()} onClick={async () => { const c = await quickAdd("brands", newBrand); patch({ brand_id: c }); setNewBrand(""); }}>Add</Button></div>}</Field>
            <Field label="Unit">{(i) => <Select id={i} value={f.unit_id} onChange={(e) => patch({ unit_id: e.target.value })}><option value="">—</option>{opt(units as never)}</Select>}</Field>
            <Field label="Tax category">{(i) => <Select id={i} value={f.tax_category_id} onChange={(e) => patch({ tax_category_id: e.target.value })}><option value="">—</option>{opt(taxes as never)}</Select>}</Field>
            <Field label="HSN code (optional)">{(i) => <Input id={i} value={f.hsn_code} onChange={(e) => patch({ hsn_code: e.target.value })} />}</Field>
            <div className="flex flex-col justify-end gap-1 text-[13px]">
              <label className="flex items-center gap-2"><input type="checkbox" checked={f.track_batch} onChange={(e) => patch({ track_batch: e.target.checked, track_expiry: e.target.checked && f.track_expiry })} />Track batches</label>
              <label className="flex items-center gap-2"><input type="checkbox" disabled={!f.track_batch} checked={f.track_expiry} onChange={(e) => patch({ track_expiry: e.target.checked })} />Track expiry dates</label>
            </div>
            <Field label="Description (optional)" className="sm:col-span-2">{(i) => <Textarea id={i} value={f.description} onChange={(e) => patch({ description: e.target.value })} />}</Field>
            <Field label="Photo (optional)" className="sm:col-span-2" hint="Uploaded when online; JPEG, PNG or WebP up to 5 MB">{(i) =>
              <Input id={i} type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => { const file = e.target.files?.[0] ?? null; setImage(file && file.size <= 5 * 1024 * 1024 ? file : null); if (file && file.size > 5 * 1024 * 1024) toast.error("Photo is larger than 5 MB."); }} />}</Field>
          </div>
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="Variants and prices" actions={<Button size="sm" onClick={() => setVs([...vs, { id: uuidv7(), existing: false, is_default: false, name: "", sku: `P-${shortCode(6)}`, price: vs[0]?.price ?? "", mrp: "", barcodes: "", existingBarcodes: [] }])}><Plus className="size-4" />Variant</Button>}>
            {!prices && <div className="mb-3"><Notice tone="info">You can add products; a manager sets prices.</Notice></div>}
            <ul className="flex flex-col gap-4">
              {vs.map((v) => (
                <li key={v.id} className="grid gap-2 rounded-md border border-line p-3 sm:grid-cols-2">
                  {!v.is_default ? <Field label="Variant name">{(i) => <Input id={i} value={v.name} onChange={(e) => upd(v.id, { name: e.target.value })} placeholder="e.g. 1 kg, Red, XL" />}</Field>
                    : <p className="self-end pb-2 text-[13px] font-medium">Main variant</p>}
                  <Field label="SKU">{(i) => <Input id={i} value={v.sku} onChange={(e) => upd(v.id, { sku: e.target.value.toUpperCase() })} />}</Field>
                  <Field label="Selling price (₹)">{(i) => <Input id={i} value={v.price} inputMode="decimal" disabled={!prices} onChange={(e) => upd(v.id, { price: e.target.value })} />}</Field>
                  <Field label="MRP (₹, optional)">{(i) => <Input id={i} value={v.mrp} inputMode="decimal" disabled={!prices} onChange={(e) => upd(v.id, { mrp: e.target.value })} />}</Field>
                  <Field label="Add barcodes" className="sm:col-span-2" hint={v.existingBarcodes.length ? `Existing: ${v.existingBarcodes.join(", ")}` : "Scan into this box; separate several with spaces"}>
                    {(i) => <Input id={i} value={v.barcodes} onChange={(e) => upd(v.id, { barcodes: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); upd(v.id, { barcodes: v.barcodes + " " }); } }} />}</Field>
                  {!v.is_default && !v.existing && <div className="sm:col-span-2"><Button size="sm" variant="ghost" onClick={() => setVs(vs.filter((x) => x.id !== v.id))}><Trash2 className="size-4" />Remove</Button></div>}
                </li>
              ))}
            </ul>
          </Card>
          {!id && <Card title="Stock levels (optional)">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Minimum stock" hint="Alert when available stock reaches this">{(i) => <Input id={i} value={settings.min_stock} inputMode="decimal" onChange={(e) => setSettings({ ...settings, min_stock: e.target.value })} />}</Field>
              <Field label="Reorder quantity">{(i) => <Input id={i} value={settings.reorder_qty} inputMode="decimal" onChange={(e) => setSettings({ ...settings, reorder_qty: e.target.value })} />}</Field>
              <Field label="Maximum stock (optional)">{(i) => <Input id={i} value={settings.max_stock} inputMode="decimal" onChange={(e) => setSettings({ ...settings, max_stock: e.target.value })} />}</Field>
              <Field label="Usual location">{(i) => <LocationSelect id={i} value={settings.default_location_id} onChange={(v) => setSettings({ ...settings, default_location_id: v })} includeSpecial={false} />}</Field>
            </div>
          </Card>}
          {touched && errors.length > 0 && <Notice tone="critical"><ul className="list-disc pl-4">{[...new Set(errors)].map((e) => <li key={e}>{e}</li>)}</ul></Notice>}
          <div className="flex justify-end gap-2"><Button onClick={() => router.back()}>Cancel</Button><Button variant="primary" busy={busy} disabled={errors.length > 0} onClick={save} data-testid="save-product">Save</Button></div>
        </div>
      </div>
    </div>
  );
}
