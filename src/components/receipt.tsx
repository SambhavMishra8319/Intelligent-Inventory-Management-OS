"use client";
import { formatINR, formatQty, toUnits } from "@/lib/money";

/**
 * Counter receipt for an 80 mm thermal roll (Q7): 72 mm printable width, monospace, black on white.
 * The same block is shown on screen, so its height on screen is its height on paper. printReceipt() prints only this
 * block, on a page 80 mm wide and exactly as long as the receipt (a roll printer feeds that much and cuts), then restores
 * the page. Other printing (A4 location labels) is unaffected. Plain bill only (D18, D31).
 */
export interface ReceiptLine { name: string; qty: string; unitPrice: string; discount: string; taxRate: string; tax: string; total: string }
export interface ReceiptData {
  shopName: string; documentNo: string; at: string; customer?: string | null; lines: ReceiptLine[];
  discountTotal: string; taxTotal: string; total: string; payments: { method: string; amount: string }[];
  tendered?: string | null; change?: string | null; refunds?: { documentNo: string; amount: string }[]; reprint?: boolean;
}

const pos = (v: string | null | undefined) => !!v && toUnits(v) > 0n;
const Row = ({ l, r, b }: { l: React.ReactNode; r: React.ReactNode; b?: boolean }) =>
  <div className={b ? "flex justify-between gap-2 font-bold" : "flex justify-between gap-2"}><span>{l}</span><span className="num whitespace-nowrap">{r}</span></div>;

export function Receipt({ d }: { d: ReceiptData }) {
  return (
    <div id="receipt" data-testid="receipt" className="receipt mx-auto bg-white px-[1mm] py-[2mm] font-mono text-[12px] leading-snug text-black"
      style={{ width: "72mm" }}>
      <p className="text-center text-[14px] font-bold">{d.shopName}</p>
      <p className="text-center">BILL {d.documentNo}</p>
      {d.reprint && <p className="text-center">** REPRINT **</p>}
      <p className="text-center">{new Date(d.at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</p>
      {d.customer && <p>Customer: {d.customer}</p>}
      <hr className="my-1 border-dashed border-black" />
      {d.lines.map((i, k) => (
        <div key={k} className="mb-0.5" data-testid="receipt-line">
          <p className="break-words">{i.name}</p>
          <Row l={`  ${formatQty(i.qty)} × ${formatINR(i.unitPrice)}`} r={formatINR(i.total)} />
          {pos(i.discount) && <Row l="  Discount" r={`-${formatINR(i.discount)}`} />}
          {pos(i.tax) && <Row l={`  Tax ${formatQty(i.taxRate)}%`} r={formatINR(i.tax)} />}
        </div>))}
      <hr className="my-1 border-dashed border-black" />
      {pos(d.discountTotal) && <Row l="Discount" r={`-${formatINR(d.discountTotal)}`} />}
      {pos(d.taxTotal) && <Row l="Tax" r={formatINR(d.taxTotal)} />}
      <Row b l="TOTAL" r={formatINR(d.total)} />
      {d.payments.map((p, i) => <Row key={i} l={p.method.toUpperCase()} r={formatINR(p.amount)} />)}
      {pos(d.tendered) && <Row l="Cash given" r={formatINR(d.tendered!)} />}
      {pos(d.change) && <Row l="Change" r={formatINR(d.change!)} />}
      {d.refunds?.map((r, i) => <Row key={i} l={`Refund ${r.documentNo}`} r={`-${formatINR(r.amount)}`} />)}
      <hr className="my-1 border-dashed border-black" />
      <p className="text-center text-[11px]">This is a bill, not a tax invoice.</p>
      <p className="text-center text-[11px]">Thank you</p>
    </div>
  );
}

const MM_PER_PX = 25.4 / 96;

/** Prints the #receipt block alone on an 80 mm page as long as the receipt. */
export function printReceipt() {
  const src = document.getElementById("receipt");
  if (!src) { window.print(); return; }
  document.getElementById("print-root")?.remove();
  const root = document.createElement("div");
  root.id = "print-root";
  root.appendChild(src.cloneNode(true));
  root.firstElementChild?.removeAttribute("id");
  root.firstElementChild?.removeAttribute("data-testid");
  document.body.appendChild(root);
  const heightMm = Math.ceil(src.getBoundingClientRect().height * MM_PER_PX) + 4;
  let style = document.getElementById("receipt-page") as HTMLStyleElement | null;
  if (!style) { style = document.createElement("style"); style.id = "receipt-page"; document.head.appendChild(style); }
  style.textContent = `@page { size: 80mm ${heightMm}mm; margin: 0; }`;
  document.documentElement.dataset.print = "receipt";
  const restore = () => {
    window.removeEventListener("afterprint", restore);
    root.remove(); style?.remove();
    delete document.documentElement.dataset.print;
  };
  window.addEventListener("afterprint", restore);
  window.print();
}
