"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Minus, Plus, Printer, Trash2, UserRound, CheckCircle2, Bookmark } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { ProductPicker, ShelfChip } from "@/components/pickers";
import { ApproverPrompt, userGrants } from "@/components/approve";
import { Receipt, printReceipt } from "@/components/receipt";
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select, cx, toast } from "@/components/ui";
import { useCatalog, useLocations, useReservations, useRows, useShopInfo, useStock, taxRateFor, type CatalogItem } from "@/modules/data";
import { isHolding, type Reservation } from "@/modules/reservations";
import { saleComplete, type CartItem, type Payment } from "@/modules/ops";
import { fefo } from "@/modules/batches";
import { cartTotals, lineAmounts, type PriceMode } from "@/lib/tax";
import { cmp, formatINR, formatQty, fromUnits, parseMoney, parseQty, toUnits } from "@/lib/money";
import { uuidv7 } from "@/lib/ids";
import { SaveError } from "@/offline/commands";
import type { Row } from "@/offline/db";

type Done = { documentNo: string; total: string; change: string; tendered?: string | null; items: CartItem[]; payments: Payment[]; customer: string | null; at: string; mode: PriceMode };

export default function SellPage() {
  const { db, device, actor, commit } = useShop();
  const can = useCan();
  const info = useShopInfo();
  const stock = useStock();
  const resv = useReservations();
  const catalog = useCatalog();
  const batchRows = useRows("batches");
  const [pickReserved, setPickReserved] = useState(false);
  const { list: locs } = useLocations();
  const [items, setItems] = useState<CartItem[]>([]);
  const [customerId, setCustomerId] = useState<string>("");
  const [pay, setPay] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const [limit, setLimit] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const registration = (info?.tax?.registration as string) ?? "unconfirmed";
  const mode: PriceMode = ((info?.tax?.price_mode as string) ?? "inclusive") === "exclusive" ? "exclusive" : "inclusive";
  const customers = useLiveQuery(async () => (await db.entity("customers").toArray()).filter((c) => !c.archived_at)
    .sort((a, b) => String(a.name).localeCompare(String(b.name))), [db]) ?? [];
  const settings = useLiveQuery(() => db.entity("shop_variant_settings").toArray(), [db]) ?? [];

  useEffect(() => { if (actor) void userGrants(db, actor.userId, device.shopId, actor.permissions).then((g) => setLimit(g.discount)); }, [db, actor, device.shopId]);

  const storage = useMemo(() => new Set(locs.filter((l) => l.kind === "storage" && !l.archived_at).map((l) => l.id)), [locs]);
  const inShop = useMemo(() => new Set(locs.filter((l) => l.kind !== "transit" && !l.archived_at).map((l) => l.id)), [locs]);
  /**
   * Where the sold units come from: the default location if it has stock, else the storage location with most
   * sellable stock, else any other in-shop location with stock (e.g. goods still in Receiving), never transit.
   */
  function pickLocation(variantId: string): string | null {
    const def = settings.find((s) => s.variant_id === variantId && s.shop_id === device.shopId)?.default_location_id as string | undefined;
    // stock reserved for customers is not available to other sales (D33)
    const free = (c: { shown: string; locationId: string }) => toUnits(c.shown) - resv.reservedAt(variantId, c.locationId);
    const all = (stock.byVariant.get(variantId) ?? []).filter((c) => c.condition === "sellable" && inShop.has(c.locationId) && free(c) > 0n);
    if (def && all.some((c) => c.locationId === def)) return def;
    const best = (xs: typeof all) => xs.sort((a, b) => (free(b) > free(a) ? 1 : free(b) < free(a) ? -1 : 0))[0]?.locationId;
    return best(all.filter((c) => storage.has(c.locationId))) ?? best(all) ?? def
      ?? locs.find((l) => l.kind === "storage" && !l.archived_at)?.id ?? null;
  }

  async function add(it: CatalogItem) {
    const existing = items.find((i) => !i.reservationId && i.variantId === it.variant.id && i.discount === "0.00" && i.unitPrice === String(it.variant.selling_price));
    if (existing) { setItems((xs) => xs.map((x) => x === existing ? { ...x, qty: fromUnits(toUnits(x.qty) + toUnits("1"), 3) } : x)); return; }
    const rate = await taxRateFor(db, it.product, registration);
    const price = fromUnits(toUnits(String(it.variant.selling_price ?? 0)));
    setItems((xs) => [...xs, { lineId: uuidv7(), variantId: it.variant.id, batchId: null, locationId: pickLocation(it.variant.id), name: it.label,
      sku: it.variant.sku, hsn: it.product.hsn_code, qty: "1.000", unitPrice: price, listPrice: price, discount: "0.00", taxRate: fromUnits(toUnits(rate)) }]);
  }
  const update = (id: string, patch: Partial<CartItem>) => setItems((xs) => xs.map((x) => (x.lineId === id ? { ...x, ...patch } : x)));
  const totals = useMemo(() => cartTotals(items.map((i) => ({ qty: i.qty, unitPrice: i.unitPrice, discount: i.discount, taxRate: i.taxRate })), mode), [items, mode]);
  // the server's rule, compared exactly: discount / gross × 100 > limit, or a price cut below the list price by more than limit %
  const exceeds = (pct: number) => items.some((i) => {
    const gross = toUnits(lineAmounts(i.qty, i.unitPrice, i.discount, i.taxRate, mode).gross);
    const lim = BigInt(Math.round(pct * 100));
    const list = toUnits(i.listPrice), unit = toUnits(i.unitPrice);
    return (gross > 0n && toUnits(i.discount) * 10000n > lim * gross) || (list > 0n && unit < list && (list - unit) * 10000n > lim * list);
  });
  const overLimit = exceeds(limit);
  const short = items.filter((i) => {
    const have = i.locationId ? stock.qty(i.variantId, i.locationId) : "0";
    return cmp(have, i.qty) < 0;
  });
  /**
   * Reserved stock (D33): a line that fulfils a reservation draws first on that reservation; everything else must
   * fit in the free stock at its location (physical − all active reservations), shared by the cart's lines there.
   */
  const heldFor = (i: CartItem) => {
    const r = i.reservationId ? resv.list.find((x) => x.id === i.reservationId) : undefined;
    return r && isHolding(r, resv.now) ? toUnits(String(r.qty)) : 0n;
  };
  const freeDemand = (i: CartItem) => { const q = toUnits(i.qty), h = heldFor(i); return q > h ? q - h : 0n; };
  const lineStock = (i: CartItem) => {
    if (!i.locationId) return { others: 0n, free: "0.000" };
    const all = resv.reservedAt(i.variantId, i.locationId);
    const f = toUnits(stock.qty(i.variantId, i.locationId)) - all;
    return { others: all - heldFor(i), free: fromUnits(f < 0n ? 0n : f, 3) };
  };
  const usesReserved = items.filter((i) => {
    if (!i.locationId || freeDemand(i) === 0n || resv.reservedAt(i.variantId, i.locationId) <= 0n) return false;
    const demand = items.filter((x) => x.variantId === i.variantId && x.locationId === i.locationId).reduce((t, x) => t + freeDemand(x), 0n);
    return demand > toUnits(lineStock(i).free);
  });
  const holding = resv.list.filter((r) => isHolding(r, resv.now));
  function addReserved(r: Reservation) {
    const it = catalog.byVariant.get(r.variant_id);
    if (!it || items.some((x) => x.reservationId === r.id)) return;
    void taxRateFor(db, it.product, registration).then((rate) => {
      const price = fromUnits(toUnits(String(it.variant.selling_price ?? 0)));
      setItems((xs) => [...xs, { lineId: uuidv7(), variantId: r.variant_id, batchId: null, locationId: r.location_id, name: it.label, sku: it.variant.sku,
        hsn: it.product.hsn_code, qty: fromUnits(toUnits(String(r.qty)), 3), unitPrice: price, listPrice: price, discount: "0.00",
        taxRate: fromUnits(toUnits(rate)), reservationId: r.id }]);
      if (r.customer_id && !customerId) setCustomerId(r.customer_id);
    });
    setPickReserved(false);
  }

  // keyboard: F2 focuses search, F9 pays
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "F2") { e.preventDefault(); searchRef.current?.focus(); }
      if (e.key === "F9" && items.length) { e.preventDefault(); setPay(true); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [items.length]);

  if (!can("sale.create")) return <Notice tone="critical">You do not have permission to sell.</Notice>;
  if (done) return <Done d={done} shopName={(info?.shop?.name as string) ?? ""} onNew={() => { setDone(null); setItems([]); setCustomerId(""); }} />;

  return (
    <div>
      <PageHeader title="New bill" subtitle={<>Bill series {device.seriesCode} · prices {mode === "inclusive" ? "include" : "exclude"} tax
        {registration !== "regular" && <> · <Badge tone="low">no tax charged (registration {registration})</Badge></>}</>} />
      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <Card>
          <ProductPicker onPick={add} autoFocus inputRef={searchRef} />
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] text-muted">F2 search · Enter adds the exact barcode match · F9 pay</p>
            {holding.length > 0 && <Button size="sm" onClick={() => setPickReserved(true)}><Bookmark className="size-3.5" />Reserved orders ({holding.length})</Button>}
          </div>
          {items.length === 0 ? <Empty title="Scan or search to add items" /> : (
            <ul className="mt-3 divide-y divide-line">
              {items.map((i) => {
                const a = lineAmounts(i.qty, i.unitPrice, i.discount, i.taxRate, mode);
                const have = i.locationId ? stock.qty(i.variantId, i.locationId) : "0";
                const ls = lineStock(i);
                return (
                  <li key={i.lineId} className="grid grid-cols-[1fr_auto] gap-2 py-2.5" data-testid="cart-line">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{i.name}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted">
                        <span>{i.sku}</span><ShelfChip locationId={i.locationId} />
                        <span className={cx(cmp(have, i.qty) < 0 && "text-critical")}>{formatQty(have)} here</span>
                        {ls.others > 0n && <span className={cx(usesReserved.includes(i) && "text-critical")} data-testid="line-reserved">{formatQty(fromUnits(ls.others, 3))} reserved for others · {formatQty(ls.free)} free</span>}
                        {i.reservationId && <Badge tone="info">reserved order</Badge>}
                        {i.taxRate !== "0.00" && <span>GST {i.taxRate}%</span>}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <div className="flex items-center">
                          <Button size="sm" aria-label="Less" onClick={() => { const q = toUnits(i.qty) - toUnits("1"); if (q > 0n) update(i.lineId, { qty: fromUnits(q, 3) }); }}><Minus className="size-3.5" /></Button>
                          <QtyInput value={i.qty} onChange={(q) => update(i.lineId, { qty: q })} />
                          <Button size="sm" aria-label="More" onClick={() => update(i.lineId, { qty: fromUnits(toUnits(i.qty) + toUnits("1"), 3) })}><Plus className="size-3.5" /></Button>
                        </div>
                        <MoneyInput label="Price" value={i.unitPrice} disabled={!can("sale.discount") && !can("catalogue.prices")} onChange={(v) => update(i.lineId, { unitPrice: v })} />
                        <MoneyInput label="Discount" value={i.discount} disabled={!can("sale.discount")} onChange={(v) => update(i.lineId, { discount: v })} />
                      </div>
                    </div>
                    <div className="flex flex-col items-end justify-between">
                      <span className="num font-semibold">{formatINR(a.total)}</span>
                      <Button size="sm" variant="ghost" aria-label="Remove line" onClick={() => setItems((xs) => xs.filter((x) => x.lineId !== i.lineId))}><Trash2 className="size-4" /></Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        <div className="flex flex-col gap-3">
          <Card>
            <Field label="Customer (optional)">{(id) => (
              <Select id={id} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">Walk-in customer</option>
                {customers.map((c) => <option key={c.id} value={c.id}>{c.name as string}{c.phone ? ` · ${c.phone}` : ""}</option>)}
              </Select>)}</Field>
            <dl className="mt-3 grid grid-cols-2 gap-y-1 text-[13px]">
              <dt className="text-muted">Items</dt><dd className="num text-right">{items.length}</dd>
              <dt className="text-muted">Subtotal</dt><dd className="num text-right">{formatINR(totals.subtotal)}</dd>
              <dt className="text-muted">Discount</dt><dd className="num text-right">{formatINR(totals.discountTotal)}</dd>
              {toUnits(totals.taxTotal) > 0n && <><dt className="text-muted">Tax {mode === "inclusive" ? "(included)" : ""}</dt><dd className="num text-right">{formatINR(totals.taxTotal)}</dd></>}
            </dl>
            <div className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
              <span className="font-medium">Total</span><span className="num text-[26px] font-semibold" data-testid="cart-total">{formatINR(totals.grandTotal)}</span>
            </div>
            {short.length > 0 && <div className="mt-3"><Notice tone="low" title="Stock looks short">
              {short.length} line(s) have less stock recorded than sold. The sale will still be saved and a discrepancy recorded for review.</Notice></div>}
            {usesReserved.length > 0 && <div className="mt-3"><Notice tone="critical" title="Reserved for other customers">
              {usesReserved.length} line(s) would take stock that is reserved. Lower the quantity, add the customer&apos;s reserved order instead, or release the reservation first.</Notice></div>}
            {overLimit && <div className="mt-3"><Notice tone="low">A discount is above your limit ({limit}%). A manager approves at payment.</Notice></div>}
            <Button variant="primary" className="mt-3 h-12 w-full text-[16px]" disabled={!items.length || items.some((i) => toUnits(i.qty) <= 0n) || usesReserved.length > 0} onClick={() => setPay(true)}>Pay (F9)</Button>
          </Card>
        </div>
      </div>
      <Modal open={pickReserved} onClose={() => setPickReserved(false)} title="Reserved orders">
        <ul className="divide-y divide-line">{holding.filter((r) => !customerId || r.customer_id === customerId || !r.customer_id).map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2 py-2">
            <span className="min-w-0"><span className="font-medium">{catalog.byVariant.get(r.variant_id)?.label ?? "Product"}</span>
              <span className="block text-[12px] text-muted">{formatQty(String(r.qty))} · {(customers.find((c) => c.id === r.customer_id)?.name as string) ?? ""}{r.reference ? ` · ${r.reference}` : ""}</span></span>
            <Button size="sm" disabled={items.some((x) => x.reservationId === r.id)} onClick={() => addReserved(r)}>Add</Button>
          </li>))}</ul>
      </Modal>
      <PayDialog open={pay} onClose={() => setPay(false)} total={totals.grandTotal} customer={customers.find((c) => c.id === customerId) ?? null}
        needApproval={overLimit} limit={limit} approverAllows={(pct) => !exceeds(pct)}
        onPaid={async (payments, approver) => {
          const { input, documentNoRef } = saleComplete({ seriesCode: device.seriesCode, actor: actor!.userId, customerId: customerId || null, priceMode: mode,
            items, payments, approver, reservations: resv.list, stockAt: (variantId, locationId) => {
              const batches = new Map((batchRows ?? []).map((b) => [b.id, b]));
              return fefo((stock.byVariant.get(variantId) ?? []).filter((c) => c.locationId === locationId && c.condition === "sellable"), batches)
                .map((c) => ({ batchId: c.batchId, qty: c.shown }));
            } });
          try {
            await commit(input);
            const cash = payments.find((p) => p.method === "cash");
            const tendered = (cash as Payment & { tendered?: string })?.tendered;
            setDone({ documentNo: documentNoRef.value, total: totals.grandTotal, change: tendered ? fromUnits(toUnits(tendered) - toUnits(cash!.amount)) : "0.00", tendered: tendered ?? null,
              items, payments, customer: (customers.find((c) => c.id === customerId)?.name as string) ?? null, at: new Date().toISOString(), mode });
            setPay(false);
            toast.ok(`Saved on this device: ${documentNoRef.value}`);
          } catch (e) {
            toast.error(e instanceof SaveError ? e.message : String(e));
          }
        }} />
    </div>
  );
}

function QtyInput({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const [v, setV] = useState(formatQty(value));
  useEffect(() => setV(formatQty(value)), [value]);
  return <Input aria-label="Quantity" className="mx-1 h-8 w-16 text-center num" value={v} inputMode="decimal" onChange={(e) => setV(e.target.value)}
    onBlur={() => { const q = parseQty(v); if (q && toUnits(q) > 0n) onChange(q); else setV(formatQty(value)); }} />;
}
function MoneyInput({ label, value, onChange, disabled }: { label: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <label className="flex items-center gap-1 text-[12px] text-muted">{label}
      <Input className="h-8 w-24 text-right num" value={v} inputMode="decimal" disabled={disabled} onChange={(e) => setV(e.target.value)}
        onBlur={() => { const m = parseMoney(v); if (m !== null) onChange(m); else setV(value); }} />
    </label>
  );
}

function PayDialog({ open, onClose, total, customer, onPaid, needApproval, limit, approverAllows }: { open: boolean; onClose: () => void; total: string; customer: Row | null;
  needApproval: boolean; limit: number; approverAllows: (limitPct: number) => boolean; onPaid: (p: Payment[], approver: string | null) => Promise<void> }) {
  const [method, setMethod] = useState<Payment["method"] | "split">("cash");
  const [tendered, setTendered] = useState("");
  const [split, setSplit] = useState<Record<string, string>>({ cash: "", upi: "", card: "", credit: "" });
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [approver, setApprover] = useState<string | null>(null);
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (open) { setTendered(""); setApprover(null); setSplit({ cash: "", upi: "", card: "", credit: "" }); setRef(""); setMethod("cash"); } }, [open]);
  const payments: (Payment & { tendered?: string })[] = method === "split"
    ? Object.entries(split).filter(([, a]) => parseMoney(a) && toUnits(a) > 0n).map(([m, a]) => ({ method: m as Payment["method"], amount: parseMoney(a)! }))
    : [{ method, amount: total, reference: ref || undefined, ...(method === "cash" && tendered ? { tendered: parseMoney(tendered) ?? undefined } : {}) }];
  const sum = fromUnits(payments.reduce((t, p) => t + toUnits(p.amount), 0n));
  const balanced = toUnits(sum) === toUnits(total);
  const credit = payments.some((p) => p.method === "credit");
  const change = method === "cash" && tendered && parseMoney(tendered) ? fromUnits(toUnits(parseMoney(tendered)!) - toUnits(total)) : null;
  const err = !balanced ? `Payments add up to ${formatINR(sum)}, not ${formatINR(total)}.` : credit && !customer ? "Credit needs a customer." :
    change !== null && toUnits(change) < 0n ? "Cash received is less than the total." : null;
  const go = async (appr: string | null) => {
    setBusy(true);
    try { await onPaid(payments, appr); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title={`Payment · ${formatINR(total)}`}
      footer={<><Button onClick={onClose}>Back</Button>
        <Button variant="primary" busy={busy} disabled={!!err} data-testid="complete-sale" onClick={() => {
          if (needApproval && !approver) setAsk(true); else void go(approver);
        }}>Complete sale</Button></>}>
      <div className="mb-3 flex flex-wrap gap-2" role="radiogroup" aria-label="Payment method">
        {(["cash", "upi", "card", "credit", "split"] as const).map((m) => (
          <button key={m} role="radio" aria-checked={method === m} onClick={() => setMethod(m)}
            className={cx("rounded-md border px-3 py-1.5 font-medium capitalize", method === m ? "border-primary bg-primary-soft text-primary" : "border-line hover:bg-hover")}>
            {m === "upi" ? "UPI" : m}</button>
        ))}
      </div>
      {method === "cash" && <Field label="Cash received (optional)" hint={change !== null && toUnits(change) >= 0n ? `Change to return: ${formatINR(change)}` : undefined}>
        {(id) => <Input id={id} inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} autoFocus />}</Field>}
      {(method === "upi" || method === "card") && <Field label="Reference (optional)">{(id) => <Input id={id} value={ref} onChange={(e) => setRef(e.target.value)} />}</Field>}
      {method === "split" && <div className="grid grid-cols-2 gap-2">
        {Object.keys(split).map((m) => <Field key={m} label={m === "upi" ? "UPI" : m[0].toUpperCase() + m.slice(1)}>
          {(id) => <Input id={id} inputMode="decimal" value={split[m]} onChange={(e) => setSplit({ ...split, [m]: e.target.value })} />}</Field>)}
      </div>}
      {credit && customer && <p className="mt-2 text-[13px]"><UserRound className="inline size-4" /> On credit for {customer.name as string} (limit {formatINR(customer.credit_limit as string)}).
        The server checks the limit; over-limit credit is recorded and flagged.</p>}
      {err && <p className="mt-3 text-[13px] text-critical" role="alert">{err}</p>}
      {approver && <p className="mt-2 text-[13px] text-ok">Discount approved.</p>}
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="sale.discount" reason={`A discount is above the ${limit}% limit.`}
        check={(g) => approverAllows(g.discount) ? null : `The discount is above this person's limit too (${g.discount}%).`}
        onApproved={(u) => { setApprover(u); setAsk(false); void go(u); }} />
    </Modal>
  );
}

function Done({ d, shopName, onNew }: { d: Done; shopName: string; onNew: () => void }) {
  const t = cartTotals(d.items.map((i) => ({ qty: i.qty, unitPrice: i.unitPrice, discount: i.discount, taxRate: i.taxRate })), d.mode);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); onNew(); } };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onNew]);
  return (
    <div className="mx-auto max-w-md">
      <div className="print:hidden"><Notice tone="ok" title={`Sale ${d.documentNo} saved on this device`}>
        <CheckCircle2 className="inline size-4" /> It will sync automatically. {toUnits(d.change) > 0n && <strong>Give change: {formatINR(d.change)}</strong>}</Notice></div>
      <Card className="mt-3 print:border-0"><Receipt d={{ shopName, documentNo: d.documentNo, at: d.at, customer: d.customer,
        lines: d.items.map((i) => { const a = lineAmounts(i.qty, i.unitPrice, i.discount, i.taxRate, d.mode);
          return { name: i.name, qty: i.qty, unitPrice: i.unitPrice, discount: i.discount, taxRate: i.taxRate, tax: a.tax, total: a.total }; }),
        discountTotal: t.discountTotal, taxTotal: t.taxTotal, total: d.total, payments: d.payments, tendered: d.tendered, change: d.change }} /></Card>
      <div className="mt-3 flex gap-2 print:hidden">
        <Button onClick={printReceipt}><Printer className="size-4" />Print</Button>
        <Button variant="primary" className="flex-1" onClick={onNew} autoFocus>New bill (Enter)</Button>
      </div>
    </div>
  );
}
