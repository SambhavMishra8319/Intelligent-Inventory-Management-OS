/**
 * Exact decimal arithmetic for money and quantities. Values travel as decimal strings;
 * locally they are scaled integers (BigInt) so there is never a float rounding error.
 * Rounding is half away from zero, matching PostgreSQL round() on numeric.
 */
export type Dec = string;

const SCALE = 4; // internal precision: 4 decimals covers money (2), quantity (3) and unit cost (4)
const F = 10n ** BigInt(SCALE);

export function toUnits(v: string | number | null | undefined): bigint {
  if (v === null || v === undefined || v === "") return 0n;
  const s = typeof v === "number" ? numberToString(v) : v.trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Not a decimal: ${s}`);
  const [, sign, int, frac = ""] = m;
  if (frac.length > SCALE && /[1-9]/.test(frac.slice(SCALE))) throw new Error(`Too many decimals: ${s}`);
  const u = BigInt(int) * F + BigInt((frac + "0000").slice(0, SCALE));
  return sign ? -u : u;
}

function numberToString(n: number): string {
  if (!Number.isFinite(n)) throw new Error("Not finite");
  return n.toFixed(SCALE);
}

export function fromUnits(u: bigint, decimals = 2): Dec {
  const r = roundUnits(u, decimals);
  const neg = r < 0n;
  const a = neg ? -r : r;
  const int = a / F;
  const frac = (a % F).toString().padStart(SCALE, "0").slice(0, decimals);
  return (neg ? "-" : "") + int.toString() + (decimals > 0 ? "." + frac : "");
}

/** Round scaled units to `decimals` places, half away from zero. */
export function roundUnits(u: bigint, decimals: number): bigint {
  const step = 10n ** BigInt(SCALE - decimals);
  if (step === 1n) return u;
  const neg = u < 0n;
  const a = neg ? -u : u;
  const q = (a + step / 2n) / step * step;
  return neg ? -q : q;
}

export function mul(a: bigint, b: bigint): bigint {
  // product of two scaled numbers, kept at full precision then truncated to SCALE with rounding
  const p = a * b; // scale 2*SCALE
  const neg = p < 0n;
  const ap = neg ? -p : p;
  const r = (ap + F / 2n) / F;
  return neg ? -r : r;
}

/** a / b with rounding to SCALE */
export function div(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new Error("Division by zero");
  const neg = (a < 0n) !== (b < 0n);
  const an = a < 0n ? -a : a;
  const bn = b < 0n ? -b : b;
  const r = (an * F * 2n + bn) / (bn * 2n);
  return neg ? -r : r;
}

export const add = (...xs: (string | number)[]): Dec => fromUnits(xs.reduce<bigint>((s, x) => s + toUnits(x), 0n), 2);
export const qty = (v: string | number): Dec => fromUnits(toUnits(v), 3);
export const money = (v: string | number): Dec => fromUnits(toUnits(v), 2);
export const cmp = (a: string | number, b: string | number): number => {
  const d = toUnits(a) - toUnits(b);
  return d === 0n ? 0 : d > 0n ? 1 : -1;
};
export const isZero = (v: string | number) => toUnits(v) === 0n;

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 });
export function formatINR(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "—";
  return inr.format(Number(fromUnits(toUnits(v), 2)));
}
export function formatQty(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "0";
  const s = fromUnits(toUnits(v), 3);
  return s.replace(/\.?0+$/, "") || "0";
}

/** Valid user-entered quantity: positive, at most 3 decimals (or integers only when the unit forbids decimals). */
export function parseQty(input: string, allowDecimal = true): Dec | null {
  const s = input.trim();
  if (!(allowDecimal ? /^\d+(\.\d{1,3})?$/ : /^\d+$/).test(s)) return null;
  if (toUnits(s) <= 0n) return null;
  return qty(s);
}
/** A stock setting or opening quantity: zero or positive, at most 3 decimals ("0" means none). Not for movements. */
export function parseQtyOrZero(input: string): Dec | null {
  const s = input.trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s)) return null;
  return qty(s);
}
export function parseMoney(input: string, allowZero = true): Dec | null {
  const s = input.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  if (!allowZero && toUnits(s) === 0n) return null;
  return money(s);
}
