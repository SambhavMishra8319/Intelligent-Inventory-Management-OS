import { div, fromUnits, mul, roundUnits, toUnits, type Dec } from "./money";

/**
 * Sale line arithmetic. MUST match app.line_amounts() in the database exactly:
 *   gross = round(qty * unit_price, 2); net = gross - discount
 *   inclusive:  taxable = round(net * 100 / (100 + rate), 2); tax = net - taxable; total = net
 *   exclusive:  taxable = net; tax = round(net * rate / 100, 2); total = net + tax
 */
export type PriceMode = "inclusive" | "exclusive";
export interface LineAmounts { gross: Dec; taxable: Dec; tax: Dec; total: Dec }

export function lineAmounts(qtyS: Dec, price: Dec, discount: Dec, rate: Dec, mode: PriceMode): LineAmounts {
  const gross = roundUnits(mul(toUnits(qtyS), toUnits(price)), 2);
  const net = gross - toUnits(discount);
  const r = toUnits(rate);
  const hundred = toUnits("100");
  let taxable: bigint, tax: bigint, total: bigint;
  if (mode === "inclusive") {
    taxable = roundUnits(div(mul(net, hundred), hundred + r), 2);
    tax = net - taxable;
    total = net;
  } else {
    taxable = net;
    tax = roundUnits(div(mul(net, r), hundred), 2);
    total = net + tax;
  }
  return { gross: fromUnits(gross), taxable: fromUnits(taxable), tax: fromUnits(tax), total: fromUnits(total) };
}

export interface CartLine { qty: Dec; unitPrice: Dec; discount: Dec; taxRate: Dec }
export function cartTotals(lines: CartLine[], mode: PriceMode) {
  let sub = 0n, disc = 0n, taxable = 0n, tax = 0n, total = 0n;
  const amounts = lines.map((l) => {
    const a = lineAmounts(l.qty, l.unitPrice, l.discount, l.taxRate, mode);
    sub += toUnits(a.gross); disc += toUnits(l.discount); taxable += toUnits(a.taxable);
    tax += toUnits(a.tax); total += toUnits(a.total);
    return a;
  });
  return { amounts, subtotal: fromUnits(sub), discountTotal: fromUnits(disc), taxableTotal: fromUnits(taxable),
           taxTotal: fromUnits(tax), grandTotal: fromUnits(total) };
}

/** Indian financial year label for a date in Asia/Kolkata: April–March, e.g. "26-27". */
export function financialYear(d: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" })
    .formatToParts(d);
  const y = Number(parts.find((p) => p.type === "year")!.value);
  const m = Number(parts.find((p) => p.type === "month")!.value);
  const start = m >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, "0")}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** Device document number: SERIES/FY/NNNNNN, at most 16 characters (SYNC_PROTOCOL section 8). */
export function documentNumber(series: string, fy: string, n: number): string {
  const s = `${series}/${fy}/${String(n).padStart(6, "0")}`;
  if (s.length > 16) throw new Error("Document number too long");
  return s;
}
