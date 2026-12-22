/**
 * Client-side command builders: one per server operation (payload shapes mirror the SQL handlers).
 * Each returns a CommitInput with optimistic local rows and stock effects; the server is the authority.
 */
import { businessDate } from "@/lib/dates";
import type { CommitInput, StockEffect } from "@/offline/commands";
import type { Row } from "@/offline/db";
import { uuidv7 } from "@/lib/ids";
import { documentNumber, financialYear, lineAmounts, type PriceMode } from "@/lib/tax";
import { fromUnits, toUnits } from "@/lib/money";
import { fulfilledRows, type Reservation } from "./reservations";
import { takeFrom, type BatchQty } from "./batches";

const now = () => new Date().toISOString();
const neg = (q: string) => fromUnits(-toUnits(q), 3);

/** Field-level merge payload: only changed fields, with the values the user started from (CONFLICT_RESOLUTION). */
export function mergePayload(id: string, current: Row | null | undefined, next: Record<string, unknown>) {
  const fields: Record<string, unknown> = {};
  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    const cur = current?.[k];
    if (current && JSON.stringify(cur ?? null) === JSON.stringify(v ?? null)) continue;
    fields[k] = v;
    if (current) base[k] = cur ?? null;
  }
  return { payload: { id, fields, base: current ? base : null }, changed: Object.keys(fields).length > 0 };
}

export function upsertEntity(type: string, entity: string, current: Row | null | undefined, id: string, next: Record<string, unknown>,
  summary: string, extraRow: Record<string, unknown> = {}): CommitInput | null {
  const { payload, changed } = mergePayload(id, current, next);
  if (!changed) return null;
  return { type, payload, summary, rows: [{ entity, row: { ...(current ?? {}), ...extraRow, ...next, id, updated_at: now() } as Row }] };
}

// ---------------------------------------------------------------- locations
export function locationUpsert(shopId: string, current: Row | null, id: string, f: { parent_id: string | null; code: string; name: string;
  description?: string | null; holds_stock: boolean; capacity?: string | null; sort_order?: number; type_id?: string | null }) {
  return upsertEntity("location.upsert", "locations", current, id, { ...f, ...(current ? {} : { kind: "storage" }) },
    `${current ? "Edit" : "Add"} location ${f.code}`, current ? {} : { shop_id: shopId, kind: "storage", archived_at: null, sort_order: f.sort_order ?? 0 });
}
export const locationArchive = (loc: Row): CommitInput => ({ type: "location.archive", payload: { id: loc.id }, summary: `Archive location ${loc.code}`,
  rows: [{ entity: "locations", row: { ...loc, archived_at: now() } }] });
export const locationRestore = (loc: Row): CommitInput => ({ type: "location.restore", payload: { id: loc.id }, summary: `Restore location ${loc.code}`,
  rows: [{ entity: "locations", row: { ...loc, archived_at: null } }] });

// ---------------------------------------------------------------- catalogue
export interface VariantDraft { id: string; is_default: boolean; name: string | null; sku: string; selling_price: string; mrp: string | null;
  price_includes_tax: boolean; attributes: Record<string, string>; barcodes: string[] }

/** With settings and the shop, the default variant's stock settings are also written on the device (alerts work offline). */
export function productCreate(id: string, fields: Record<string, unknown>, variants: VariantDraft[],
  settings?: { min_stock?: string; max_stock?: string | null; reorder_qty?: string; default_location_id?: string | null }, shopId?: string): CommitInput {
  const rows: CommitInput["rows"] = [{ entity: "products", row: { id, ...fields, archived_at: null, image_path: null, updated_at: now() } as Row }];
  for (const v of variants) {
    const { barcodes, ...vf } = v;
    rows.push({ entity: "product_variants", row: { ...vf, product_id: id, archived_at: null } as Row });
    for (const b of barcodes) rows.push({ entity: "product_barcodes", row: { id: uuidv7(), variant_id: v.id, barcode: b } });
  }
  if (settings && shopId && variants[0]) {
    rows.push({ entity: "shop_variant_settings", row: { id: uuidv7(), shop_id: shopId, variant_id: variants[0].id, ...settings } });
  }
  return { type: "product.create", payload: { id, fields, variants, ...(settings ? { settings } : {}) }, summary: `Add product ${fields.name}`, rows };
}

export function variantUpsert(productId: string, current: Row | null, v: VariantDraft): CommitInput | null {
  const { barcodes, ...next } = v;
  const { payload, changed } = mergePayload(v.id, current, next);
  if (!changed && !barcodes.length) return null;
  return { type: "variant.upsert", payload: { productId, variant: { id: v.id, ...payload.fields, ...(current ? {} : { is_default: false }), barcodes }, base: payload.base },
    summary: `${current ? "Edit" : "Add"} variant ${v.sku}`,
    rows: [{ entity: "product_variants", row: { ...(current ?? {}), ...next, product_id: productId, archived_at: (current?.archived_at as string) ?? null } as Row },
      ...barcodes.map((b) => ({ entity: "product_barcodes", row: { id: uuidv7(), variant_id: v.id, barcode: b } as Row }))] };
}

export const barcodeAdd = (variantId: string, barcode: string): CommitInput => ({ type: "barcode.add", payload: { variantId, barcode },
  summary: `Add barcode ${barcode}`, rows: [{ entity: "product_barcodes", row: { id: uuidv7(), variant_id: variantId, barcode } }] });
export const barcodeRemove = (row: Row): CommitInput => ({ type: "barcode.remove", payload: { variantId: row.variant_id, barcode: row.barcode },
  summary: `Remove barcode ${row.barcode}`, deleteRows: [{ entity: "product_barcodes", id: row.id }] });

export function variantSettings(shopId: string, variantId: string, current: Row | null, s: Record<string, unknown>): CommitInput {
  return { type: "variant_settings.set", payload: { variantId, settings: s }, summary: "Stock levels",
    rows: [{ entity: "shop_variant_settings", row: { id: (current?.id as string) ?? uuidv7(), shop_id: shopId, variant_id: variantId,
      min_stock: 0, max_stock: null, reorder_qty: 0, default_location_id: null, ...(current ?? {}), ...s } as Row }] };
}

// ---------------------------------------------------------------- stock
export interface StockLine { variantId: string; batchId?: string | null; locationId: string; condition?: string; qty: string; label?: string }

function stockDoc(id: string, type: string, reference: string | null, reason: string | null, actor: string): Row {
  return { id, type, reference, reason, occurred_at: now(), created_by: actor };
}

export function stockIn(actor: string, lines: StockLine[], reference: string, reason = "", kind?: "opening" | "stock_in"): CommitInput {
  const documentId = uuidv7();
  return { type: "stock.in", payload: { documentId, reference, reason, ...(kind ? { kind } : {}), lines: lines.map(clean) },
    summary: `Stock in: ${lines.length} line(s)${reference ? ` (${reference})` : ""}`,
    effects: lines.map((l) => eff(l.locationId, l, l.qty)), rows: [{ entity: "stock_documents", row: stockDoc(documentId, "stock_in", reference, reason, actor) }] };
}
export function stockOut(actor: string, lines: StockLine[], reason: string, approver?: string | null): CommitInput {
  const documentId = uuidv7();
  return { type: "stock.out", payload: { documentId, reason, lines: lines.map(clean) }, approverUserId: approver ?? null,
    summary: `Stock out: ${lines.length} line(s) — ${reason}`, effects: lines.map((l) => eff(l.locationId, l, neg(l.qty))),
    rows: [{ entity: "stock_documents", row: stockDoc(documentId, "stock_out", null, reason, actor) }] };
}
/** Dedicated write-off of damaged or expired stock (D47): never takes sellable stock. */
export function stockWriteOff(actor: string, lines: (StockLine & { condition: "damaged" | "expired" })[], reasonCode: "damaged" | "expired" | "other",
  note: string, approver?: string | null): CommitInput {
  const documentId = uuidv7();
  const text = note.trim() || null;
  return { type: "stock.write_off", payload: { documentId, reasonCode, note: text, lines: lines.map(clean) }, approverUserId: approver ?? null,
    summary: `Write-off (${reasonCode}): ${lines.length} line(s)${text ? ` — ${text}` : ""}`, effects: lines.map((l) => eff(l.locationId, l, neg(l.qty))),
    rows: [{ entity: "stock_documents", row: { ...stockDoc(documentId, "write_off", null, text, actor), reason_code: reasonCode } }] };
}
export function stockTransfer(actor: string, lines: (StockLine & { toLocationId: string })[], reference = ""): CommitInput {
  const documentId = uuidv7();
  return { type: "stock.transfer", payload: { documentId, reference,
      lines: lines.map((l) => ({ variantId: l.variantId, batchId: l.batchId ?? null, fromLocationId: l.locationId, toLocationId: l.toLocationId,
        condition: l.condition ?? "sellable", qty: l.qty })) },
    summary: `Move: ${lines.length} line(s)`,
    effects: lines.flatMap((l) => [eff(l.locationId, l, neg(l.qty)), eff(l.toLocationId, l, l.qty)]),
    rows: [{ entity: "stock_documents", row: stockDoc(documentId, "transfer", reference, null, actor) }] };
}
export function stockAdjust(actor: string, lines: (Omit<StockLine, "qty"> & { delta: string })[], reason: string, approver?: string | null): CommitInput {
  const documentId = uuidv7();
  return { type: "stock.adjust", payload: { documentId, reason, lines: lines.map((l) => ({ variantId: l.variantId, batchId: l.batchId ?? null,
      locationId: l.locationId, condition: l.condition ?? "sellable", delta: l.delta })) }, approverUserId: approver ?? null,
    summary: `Adjust: ${lines.length} line(s) — ${reason}`, effects: lines.map((l) => eff(l.locationId, l, l.delta)),
    rows: [{ entity: "stock_documents", row: stockDoc(documentId, "adjustment", null, reason, actor) }] };
}
export function stockCondition(actor: string, lines: (StockLine & { fromCondition: string; toCondition: string; toLocationId?: string | null })[],
  reason: string, approver?: string | null): CommitInput {
  const documentId = uuidv7();
  return { type: "stock.condition", payload: { documentId, reason, lines: lines.map((l) => ({ variantId: l.variantId, batchId: l.batchId ?? null,
      locationId: l.locationId, toLocationId: l.toLocationId ?? null, fromCondition: l.fromCondition, toCondition: l.toCondition, qty: l.qty })) },
    approverUserId: approver ?? null, summary: `Condition change: ${lines.length} line(s) — ${reason}`,
    effects: lines.flatMap((l) => [eff(l.locationId, { ...l, condition: l.fromCondition }, neg(l.qty)),
      eff(l.toLocationId ?? l.locationId, { ...l, condition: l.toCondition }, l.qty)]),
    rows: [{ entity: "stock_documents", row: stockDoc(documentId, "condition", null, reason, actor) }] };
}
export function stockCount(actor: string, locationId: string, lines: { variantId: string; batchId: string | null; condition: string; expected: string; counted: string }[],
  reason: string, approver?: string | null, acceptServerDifference = false): CommitInput {
  const countId = uuidv7();
  return { type: "stock.count", payload: { countId, documentId: countId, locationId, reason, acceptServerDifference, lines }, approverUserId: approver ?? null,
    summary: `Count at location: ${lines.length} product(s)`,
    effects: lines.filter((l) => toUnits(l.counted) !== toUnits(l.expected)).map((l) => ({ locationId, variantId: l.variantId, batchId: l.batchId,
      condition: l.condition, delta: fromUnits(toUnits(l.counted) - toUnits(l.expected), 3) })),
    rows: [{ entity: "stock_counts", row: { id: countId, location_id: locationId, counted_by: actor, occurred_at: now() } }] };
}
export function discrepancyResolve(d: Row, method: "found_stock" | "missed_delivery" | "unexplained", qty: string | null, locationId: string | null,
  note: string, approver?: string | null): CommitInput {
  const documentId = uuidv7();
  const open = fromUnits(toUnits(String(d.qty_short)) - toUnits(String(d.qty_resolved)), 3);
  const resolvedQty = method === "unexplained" ? "0" : qty!;
  const rem = toUnits(open) - toUnits(resolvedQty);
  return { type: "discrepancy.resolve", payload: { discrepancyId: d.id, documentId, method, qty: method === "unexplained" ? null : qty, locationId, note },
    approverUserId: approver ?? null, summary: `Resolve discrepancy (${method.replace("_", " ")})`,
    rows: [{ entity: "stock_discrepancies", row: { ...d, qty_resolved: fromUnits(toUnits(String(d.qty_resolved)) + toUnits(resolvedQty), 3),
      status: method === "unexplained" ? "closed_unexplained" : rem <= 0n ? "resolved" : "partly_resolved" } }] };
}

const clean = (l: StockLine) => ({ variantId: l.variantId, batchId: l.batchId ?? null, locationId: l.locationId, condition: l.condition ?? "sellable", qty: l.qty });
const eff = (locationId: string, l: { variantId: string; batchId?: string | null; condition?: string }, delta: string): StockEffect =>
  ({ locationId, variantId: l.variantId, batchId: l.batchId ?? null, condition: l.condition ?? "sellable", delta });

// ---------------------------------------------------------------- sales
export interface CartItem { lineId: string; variantId: string; batchId: string | null; locationId: string | null; name: string; sku: string;
  hsn: string | null; qty: string; unitPrice: string; listPrice: string; discount: string; taxRate: string;
  /** the reservation this line fulfils (customer collecting reserved goods) */
  reservationId?: string | null }
export interface Payment { method: "cash" | "upi" | "card" | "credit"; amount: string; reference?: string }

export function saleComplete(p: { seriesCode: string; actor: string; customerId: string | null; priceMode: PriceMode; items: CartItem[];
  payments: Payment[]; notes?: string; approver?: string | null; reservations?: Reservation[];
  /** sellable stock of a product at a location, first expiry first: the device lowers the batches the server will take (D63) */
  stockAt?: (variantId: string, locationId: string) => BatchQty[] }): { saleId: string; input: CommitInput; documentNoRef: { value: string } } {
  const saleId = uuidv7();
  const fy = financialYear();
  const documentNoRef = { value: "" };
  const lines = p.items.map((i) => {
    const a = lineAmounts(i.qty, i.unitPrice, i.discount, i.taxRate, p.priceMode);
    return { id: i.lineId, variantId: i.variantId, batchId: i.batchId, locationId: i.locationId, name: i.name, sku: i.sku, hsn: i.hsn,
      qty: i.qty, unitPrice: i.unitPrice, discount: i.discount, taxRate: i.taxRate, taxableValue: a.taxable, taxAmount: a.tax, lineTotal: a.total,
      ...(i.reservationId ? { reservationId: i.reservationId } : {}), _gross: a.gross };
  });
  const sum = (k: "_gross" | "discount" | "taxableValue" | "taxAmount" | "lineTotal") => fromUnits(lines.reduce((t, l) => t + toUnits(l[k]), 0n));
  const totals = { subtotal: sum("_gross"), discountTotal: sum("discount"), taxableTotal: sum("taxableValue"), taxTotal: sum("taxAmount"), grandTotal: sum("lineTotal") };
  const paid = fromUnits(p.payments.filter((x) => x.method !== "credit").reduce((t, x) => t + toUnits(x.amount), 0n));
  const credit = fromUnits(p.payments.filter((x) => x.method === "credit").reduce((t, x) => t + toUnits(x.amount), 0n));
  const at = now();
  const cells = new Map<string, BatchQty[]>();
  const effects = lines.filter((l) => l.locationId).flatMap((l) => {
    const k = `${l.locationId}|${l.variantId}`;
    if (!cells.has(k)) cells.set(k, (p.stockAt?.(l.variantId, l.locationId!) ?? []).map((c) => ({ ...c })));
    const taken = l.batchId ? [{ batchId: l.batchId, qty: l.qty }] : takeFrom(cells.get(k)!, l.qty);
    return taken.map((t) => ({ locationId: l.locationId!, variantId: l.variantId, batchId: t.batchId, condition: "sellable", delta: neg(t.qty) }));
  });
  const paymentIds = p.payments.map(() => uuidv7());   // stable: rows may be read more than once
  const payloadLines = lines.map(({ _gross, ...l }) => { void _gross; return l; });
  const input: CommitInput = {
    type: "sale.complete",
    payload: { saleId, documentId: saleId, documentNo: "", financialYear: fy, customerId: p.customerId, priceMode: p.priceMode, notes: p.notes ?? null,
      lines: payloadLines, payments: p.payments.map((x) => ({ method: x.method, amount: x.amount, reference: x.reference ?? null })), totals },
    approverUserId: p.approver ?? null,
    summary: `Sale ${totals.grandTotal}`,
    effects,
    prepare: async (tx) => {
      const n = await tx.nextCounter(`docno:sale:${fy}`);
      const no = documentNumber(p.seriesCode, fy, n);
      tx.payload.documentNo = no;
      documentNoRef.value = no;
      input.summary = `Sale ${no} — ₹${totals.grandTotal}`;
    },
    rows: [],
  };
  // optimistic rows (the document number is filled by prepare; rows are written after it)
  const saleRow = (): Row => ({ id: saleId, document_no: documentNoRef.value, customer_id: p.customerId, price_mode: p.priceMode, ...snake(totals),
    paid_total: paid, credit_total: credit, occurred_at: at, created_by: p.actor, issues: [], notes: p.notes ?? null });
  Object.defineProperty(input, "rows", { enumerable: true, get: () => [
    { entity: "sales", row: saleRow() },
    ...lines.map((l, i) => ({ entity: "sale_items", row: { id: l.id, sale_id: saleId, line_no: i + 1, variant_id: l.variantId, batch_id: l.batchId,
      location_id: l.locationId, name: l.name, sku: l.sku, hsn_code: l.hsn, qty: l.qty, qty_returned: "0", unit_price: l.unitPrice, discount: l.discount,
      taxable_value: l.taxableValue, tax_rate: l.taxRate, tax_amount: l.taxAmount, line_total: l.lineTotal } as Row })),
    ...p.payments.map((x, i) => ({ entity: "sale_payments", row: { id: paymentIds[i], sale_id: saleId, kind: "payment", method: x.method, amount: x.amount,
      reference: x.reference ?? null, occurred_at: at } as Row })),
    ...fulfilledRows(p.items, p.reservations ?? []).map((r) => ({ entity: "stock_reservations", row: r as Row })),
  ] });
  return { saleId, input, documentNoRef };
}
const snake = (t: Record<string, string>) => ({ subtotal: t.subtotal, discount_total: t.discountTotal, taxable_total: t.taxableTotal,
  tax_total: t.taxTotal, grand_total: t.grandTotal });

export function saleReturn(p: { seriesCode: string; sale: Row; reason: string; refundMethod: string; approver?: string | null;
  lines: { item: Row; qty: string; restock: "sellable" | "damaged" | "none"; locationId: string | null;
    /** the batch on the returned pack; without it the server uses the batches the sale took (D65) */ batchId?: string | null }[] }) {
  const returnId = uuidv7();
  const refundPaymentId = uuidv7();   // stable: rows may be read more than once
  const fy = financialYear();
  const docRef = { value: "" };
  let total = 0n;
  const lines = p.lines.map((l) => {
    const amt = toUnits(String(l.item.line_total)) * toUnits(l.qty) / toUnits(String(l.item.qty));
    const rounded = toUnits(fromUnits(amt, 2));
    total += rounded;
    return { saleItemId: l.item.id, qty: l.qty, restock: l.restock, locationId: l.locationId, ...(l.batchId ? { batchId: l.batchId } : {}) };
  });
  const input: CommitInput = {
    type: "sale.return",
    payload: { returnId, documentId: returnId, saleId: p.sale.id, documentNo: "", reason: p.reason, refundMethod: p.refundMethod,
      refundTotal: fromUnits(total), lines },
    approverUserId: p.approver ?? null, summary: `Return on ${p.sale.document_no}`,
    effects: p.lines.filter((l) => l.restock !== "none" && l.locationId).map((l) => ({ locationId: l.locationId!, variantId: l.item.variant_id as string,
      batchId: l.batchId ?? (l.item.batch_id as string) ?? null, condition: l.restock, delta: l.qty })),
    prepare: async (tx) => {
      const n = await tx.nextCounter(`docno:return:${fy}`);
      docRef.value = documentNumber(`${p.seriesCode}R`, fy, n);
      tx.payload.documentNo = docRef.value;
    },
    rows: [],
  };
  const at = now();
  Object.defineProperty(input, "rows", { enumerable: true, get: () => [
    { entity: "sales_returns", row: { id: returnId, sale_id: p.sale.id, document_no: docRef.value, reason: p.reason, refund_total: fromUnits(total),
      refund_method: p.refundMethod, occurred_at: at } as Row },
    // the refund as the server records it (a payment of kind "refund"), so cash and dues on this device include it before sync
    { entity: "sale_payments", row: { id: refundPaymentId, sale_id: p.sale.id, return_id: returnId, kind: "refund", method: p.refundMethod,
      amount: fromUnits(total), reference: null, occurred_at: at } as Row },
    ...p.lines.map((l) => ({ entity: "sale_items", row: { ...l.item, qty_returned: fromUnits(toUnits(String(l.item.qty_returned ?? 0)) + toUnits(l.qty), 3) } as Row })),
  ] });
  return { returnId, input, refundTotal: fromUnits(total) };
}

export const customerPayment = (customerId: string, amount: string, method: string, reference: string): CommitInput => {
  const id = uuidv7();
  return { type: "customer.payment", payload: { id, customerId, amount, method, reference }, summary: `Payment received ₹${amount}`,
    rows: [{ entity: "customer_payments", row: { id, customer_id: customerId, amount, method, reference, occurred_at: now() } }] };
};

// ---------------------------------------------------------------- purchasing
export function poCreate(p: { poNo: string; supplierId: string; expectedDate: string | null; notes: string; items: { variantId: string; qty: string }[] }) {
  const id = uuidv7();
  const items = p.items.map((i) => ({ id: uuidv7(), ...i }));
  const input: CommitInput = { type: "po.create", payload: { id, poNo: p.poNo, supplierId: p.supplierId, expectedDate: p.expectedDate, notes: p.notes, items },
    summary: `Purchase order ${p.poNo}`,
    rows: [{ entity: "purchase_orders", row: { id, po_no: p.poNo, supplier_id: p.supplierId, status: "draft", expected_date: p.expectedDate, notes: p.notes, occurred_at: now() } },
      ...items.map((i) => ({ entity: "purchase_order_items", row: { id: i.id, po_id: id, variant_id: i.variantId, qty_ordered: i.qty, qty_received: "0" } as Row }))] };
  return { id, items, input };
}
export const poApprove = (po: Row, approver?: string | null): CommitInput => ({ type: "po.approve", payload: { id: po.id }, approverUserId: approver ?? null,
  summary: `Approve order ${po.po_no}`, rows: [{ entity: "purchase_orders", row: { ...po, status: "approved" } }] });
export const poCancel = (po: Row, reason: string): CommitInput => ({ type: "po.cancel", payload: { id: po.id, reason }, summary: `Cancel order ${po.po_no}`,
  rows: [{ entity: "purchase_orders", row: { ...po, status: po.status === "partially_received" ? "closed" : "cancelled", cancelled_reason: reason } }] });

export function purchaseReceive(p: { po: Row | null; poItems: Row[]; supplierId: string; locationId: string; reference: string; acceptOverDelivery: boolean;
  lines: { poItemId: string | null; variantId: string; batchId: string | null; condition: string; qty: string }[]; approver?: string | null }) {
  const receiptId = uuidv7();
  const documentId = uuidv7();
  const rows: CommitInput["rows"] = [{ entity: "goods_receipts", row: { id: receiptId, po_id: p.po?.id ?? null, supplier_id: p.supplierId,
    location_id: p.locationId, reference: p.reference, occurred_at: now() } }];
  if (p.po) {
    const recv = new Map(p.lines.filter((l) => l.poItemId).map((l) => [l.poItemId!, l.qty]));
    let all = true;
    for (const it of p.poItems) {
      const add = recv.get(it.id);
      const total = toUnits(String(it.qty_received)) + (add ? toUnits(add) : 0n);
      if (total < toUnits(String(it.qty_ordered))) all = false;
      if (add) rows.push({ entity: "purchase_order_items", row: { ...it, qty_received: fromUnits(total, 3) } });
    }
    rows.push({ entity: "purchase_orders", row: { ...p.po, status: all ? "received" : "partially_received" } });
  }
  const input: CommitInput = { type: "purchase.receive", approverUserId: p.approver ?? null,
    payload: { receiptId, documentId, poId: p.po?.id ?? null, supplierId: p.supplierId, locationId: p.locationId, reference: p.reference,
      acceptOverDelivery: p.acceptOverDelivery, lines: p.lines },
    summary: `Receive goods${p.po ? ` for ${p.po.po_no}` : ""}${p.reference ? ` (${p.reference})` : ""}`,
    effects: p.lines.map((l) => ({ locationId: p.locationId, variantId: l.variantId, batchId: l.batchId, condition: l.condition, delta: l.qty })), rows };
  return { receiptId, documentId, input };
}

export function purchaseReturn(p: { supplierId: string; receiptId: string | null; reason: string; reference: string; lines: StockLine[] }): CommitInput {
  const returnId = uuidv7();
  return { type: "purchase.return", payload: { returnId, documentId: uuidv7(), supplierId: p.supplierId, receiptId: p.receiptId, reason: p.reason,
      reference: p.reference, lines: p.lines.map(clean) },
    summary: `Return to supplier: ${p.lines.length} line(s)`, effects: p.lines.map((l) => eff(l.locationId, l, neg(l.qty))),
    rows: [{ entity: "purchase_returns", row: { id: returnId, supplier_id: p.supplierId, reason: p.reason, occurred_at: now() } }] };
}

// ---------------------------------------------------------------- cost operations (encrypted locally; sent with a cost user's session)
export const costAssign = (documentId: string, lines: { variantId: string; unitCost: string }[]): CommitInput =>
  ({ type: "cost.assign", payload: { documentId, lines }, summary: "Enter purchase cost" });
export const costSetAverage = (variantId: string, avgCost: string, reason: string): CommitInput =>
  ({ type: "cost.set_average", payload: { variantId, avgCost, reason }, summary: "Set average cost" });
export const costPoPrices = (poId: string, items: { poItemId: string; unitCost: string }[]): CommitInput =>
  ({ type: "cost.po_prices", payload: { poId, items }, summary: "Order prices" });
export const costPurchaseInvoice = (p: { supplierId: string; receiptId: string | null; invoiceNo: string; invoiceDate: string; dueDate: string | null; amount: string; taxAmount: string }): CommitInput =>
  ({ type: "cost.purchase_invoice", payload: { id: uuidv7(), ...p }, summary: `Supplier invoice ${p.invoiceNo}` });
export const costSupplierPayment = (p: { supplierId: string; amount: string; method: string; reference: string; paidAt: string; allocations: { invoiceId: string; amount: string }[] }): CommitInput =>
  ({ type: "cost.supplier_payment", payload: { id: uuidv7(), ...p }, summary: "Supplier payment" });   // no amount: summaries are stored unencrypted (D7)
/** D51: a credit the supplier confirmed for a return of damaged customer returns (inventory-loss recovery). Partial credits allowed. */
export const costSupplierCredit = (p: { returnId: string; amount: string; creditDate: string; reference: string }): CommitInput =>
  ({ type: "cost.supplier_credit", payload: { id: uuidv7(), returnId: p.returnId, amount: p.amount, creditDate: p.creditDate, reference: p.reference.trim() || null },
     summary: "Supplier credit" });   // no amount: summaries are stored unencrypted (D7)
export const costSupplierPrice = (supplierId: string, variantId: string, price: string, supplierSku: string): CommitInput =>
  ({ type: "cost.supplier_price", payload: { supplierId, variantId, price, supplierSku }, summary: "Supplier price" });

// ---------------------------------------------------------------- finance
export const expenseCreate = (p: { categoryId: string; amount: string; paidVia: string; expenseDate: string; payee: string; note: string }, shopId: string): CommitInput => {
  const id = uuidv7();
  return { type: "expense.create", payload: { id, ...p }, summary: `Expense ₹${p.amount}`,
    rows: [{ entity: "expenses", row: { id, shop_id: shopId, category_id: p.categoryId, amount: p.amount, paid_via: p.paidVia, expense_date: p.expenseDate,
      payee: p.payee, note: p.note, reversal_of: null } }] };
};
export const expenseReverse = (e: Row, reason: string): CommitInput => {
  const id = uuidv7();
  return { type: "expense.reverse", payload: { id, reversalOf: e.id, reason }, summary: `Reverse expense ₹${e.amount}`,
    rows: [{ entity: "expenses", row: { ...e, id, amount: fromUnits(-toUnits(String(e.amount))), reversal_of: e.id, note: reason,
      expense_date: businessDate() } }] };
};
