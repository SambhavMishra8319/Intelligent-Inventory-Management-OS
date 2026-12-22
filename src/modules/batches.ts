import { fromUnits, toUnits } from "@/lib/money";
import { commit, type ActorSession, type CommitInput } from "@/offline/commands";
import type { OutboxRow, Row, ShopDB } from "@/offline/db";
import { uuidv7 } from "@/lib/ids";

/** Batch rules on the device (D63): the same ones the server applies when the work syncs. */

/** Chosen in a batch list: stock recorded before the product's batches were tracked, which has no batch (D65). */
export const NO_BATCH = "none";
/** the batch id to record for a choice in a batch list */
export const batchOf = (choice: string | null | undefined): string | null => (choice && choice !== NO_BATCH ? choice : null);

export interface BatchQty { batchId: string | null; qty: string }

/** First expiry first, then batch number: the order the server takes stock in (op sale.complete). */
export function fefo<T extends { batchId: string | null }>(cells: T[], batches: Map<string, Row>): T[] {
  const k = (c: T) => { const b = c.batchId ? batches.get(c.batchId) : undefined; return [(b?.expiry_date as string) ?? "9999-12-31", (b?.batch_no as string) ?? ""]; };
  return [...cells].sort((a, b) => { const [ea, na] = k(a), [eb, nb] = k(b); return ea < eb ? -1 : ea > eb ? 1 : na < nb ? -1 : na > nb ? 1 : 0; });
}

/** Takes `qty` from cells in order and lowers them; what they cannot cover is returned without a batch (a shortfall). */
export function takeFrom(cells: BatchQty[], qty: string): BatchQty[] {
  let left = toUnits(qty);
  const out: BatchQty[] = [];
  for (const c of cells) {
    const have = toUnits(c.qty);
    if (left <= 0n) break;
    if (have <= 0n) continue;
    const t = have < left ? have : left;
    c.qty = fromUnits(have - t, 3);
    left -= t;
    out.push({ batchId: c.batchId, qty: fromUnits(t, 3) });
  }
  if (left > 0n) {
    const plain = out.find((o) => o.batchId === null);
    if (plain) plain.qty = fromUnits(toUnits(plain.qty) + left, 3); else out.push({ batchId: null, qty: fromUnits(left, 3) });
  }
  return out;
}

const batchCreate = (variantId: string, batchNo: string, expiryDate: string | null, mrp: string | null) => {
  const id = uuidv7();
  return { id, input: { type: "batch.create", payload: { id, variantId, batchNo, expiryDate, mrp }, summary: `New batch ${batchNo}`,
    rows: [{ entity: "batches", row: { id, variant_id: variantId, batch_no: batchNo, expiry_date: expiryDate, mrp } }] } as CommitInput };
};

export interface NewBatch { variantId: string; label: string; batchNo: string; expiry: string; trackExpiry: boolean }

/** A real calendar date (YYYY-MM-DD) in a sensible year; the server accepts the same range (app.expiry_date). */
export function isExpiryDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < "2000-01-01" || s > "2199-12-31") return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** What is wrong with an expiry date, or null. Required when the product tracks expiry dates (D64). */
export function expiryProblem(expiry: string, trackExpiry: boolean): string | null {
  if (!expiry.trim()) return trackExpiry ? "enter the expiry date. This product tracks expiry dates." : null;
  return isExpiryDate(expiry.trim()) ? null : "the expiry date is not a valid date. Check the day, month and year.";
}

/**
 * Checks typed batch numbers against the batches known on the device. Used by the forms while typing and again when saving,
 * online or offline. A number already recorded is that batch, so it needs no date; a different date for it is a mistake.
 */
export function newBatchProblems(wanted: NewBatch[], known: Row[]): string[] {
  const seen = new Map<string, string | null>(known.map((b) => [`${b.variant_id}|${b.batch_no}`, (b.expiry_date as string) ?? null]));
  const out: string[] = [];
  for (const w of wanted) {
    const no = w.batchNo.trim(), key = `${w.variantId}|${no}`, expiry = w.expiry.trim();
    if (!no) continue;   // the forms ask for the batch itself
    if (seen.has(key)) {
      const have = seen.get(key);
      if (expiry && expiry !== have)
        out.push(`${w.label}: batch ${no} is already recorded with ${have ? `expiry ${have}` : "no expiry date"}. Check the number and the date${have ? "" : ", or set its date on the product page"}.`);
      continue;
    }
    const p = expiryProblem(expiry, w.trackExpiry);
    if (p) out.push(`${w.label}, batch ${no}: ${p}`);
    else seen.set(key, expiry || null);
  }
  return out;
}

/**
 * Batch ids for typed batch numbers. A number already known for the product is used, not created again: the server refuses
 * a second one, and the goods receipt would wait behind it. Everything is checked before anything is saved.
 */
export async function resolveBatches(db: ShopDB, commit: (i: CommitInput) => Promise<unknown>, wanted: NewBatch[]): Promise<string[]> {
  if (!wanted.length) return [];
  const known = await db.entity("batches").where("variant_id").anyOf([...new Set(wanted.map((w) => w.variantId))]).toArray();
  const problem = newBatchProblems(wanted, known)[0];
  if (problem) throw new Error(problem);
  const idOf = new Map(known.map((b) => [`${b.variant_id}|${b.batch_no}`, b.id]));
  const ids: string[] = [];
  for (const w of wanted) {
    const no = w.batchNo.trim(), key = `${w.variantId}|${no}`;
    if (!idOf.has(key)) {
      const c = batchCreate(w.variantId, no, w.expiry.trim() || null, null);
      await commit(c.input);
      idOf.set(key, c.id);
    }
    ids.push(idOf.get(key)!);
  }
  return ids;
}

/**
 * Corrects the expiry date of an existing batch; null when nothing changes. Throws when the date is not acceptable.
 * The payload says batchId, not id: stock entries wait for work that creates an id they use, and must not wait for this.
 */
export function batchSetExpiry(batch: Row, expiry: string, trackExpiry: boolean): CommitInput | null {
  const p = expiryProblem(expiry, trackExpiry);
  if (p) throw new Error(`Batch ${batch.batch_no}: ${p}`);
  const next = expiry.trim() || null, cur = (batch.expiry_date as string) ?? null;
  if (next === cur) return null;
  return { type: "batch.update", payload: { batchId: batch.id, fields: { expiry_date: next }, base: { expiry_date: cur } },
    summary: `Expiry date of batch ${batch.batch_no}`, rows: [{ entity: "batches", row: { ...batch, expiry_date: next } }] };
}

/** A batch the server refused because of its expiry date: it can be sent again with a date. */
export const needsExpiry = (o: OutboxRow) => o.type === "batch.create" && o.status === "failed"
  && ["expiry_required", "invalid_expiry_date"].includes(String(o.result?.reason ?? ""));

/**
 * Sends a refused batch again with a date. The entry keeps its batch id and replaces the refused one, and the goods receipts
 * and other work waiting for the refused entry now wait for this one: the server accepts a dependency only once it is
 * applied. All in one transaction, so no stock entry is ever left waiting for something that will not come.
 */
export async function resendBatchWithExpiry(db: ShopDB, s: ActorSession, opId: string, expiry: string) {
  if (!isExpiryDate(expiry)) throw new Error("Enter the expiry date.");
  return db.transaction("rw", db.outbox, db.effects, db.meta, db.entity("batches"), async () => {
    const old = await db.outbox.where("opId").equals(opId).first();
    if (!old || !needsExpiry(old)) throw new Error("This entry was already dealt with.");
    const payload: Record<string, unknown> = { ...old.envelope!.payload, expiryDate: expiry };
    // a date set on the product page while the refused entry was waiting was never sent; the date given now replaces it
    await db.outbox.where("status").equals("pending").filter((o) => o.type === "batch.update" && o.envelope?.payload.batchId === payload.id)
      .modify({ status: "superseded" });
    const cur = await db.entity("batches").get(payload.id as string);
    const row: Row = { ...(cur ?? { id: payload.id as string, variant_id: payload.variantId, batch_no: payload.batchNo, mrp: payload.mrp ?? null }), expiry_date: expiry } as Row;
    const r = await commit(db, s, { type: old.type, payload, summary: old.summary, supersedes: opId, rows: [{ entity: "batches", row }] });
    await db.outbox.update(old.seq, { status: "superseded" });
    const swap = (d: string[]) => d.map((x) => (x === opId ? r.opId : x));
    await db.outbox.where("status").anyOf("pending", "syncing", "failed").filter((o) => o.dependsOn.includes(opId)).modify((o) => {
      o.dependsOn = swap(o.dependsOn);
      if (o.envelope) o.envelope = { ...o.envelope, dependsOn: swap(o.envelope.dependsOn) };
    });
    return r;
  });
}

/** One cost per product for a receipt (the server keeps one): the average of its costed lines, weighted by quantity. */
export function costPerProduct(lines: { variantId: string; qty: string; cost: string }[]): { variantId: string; unitCost: string }[] {
  const by = new Map<string, { q: bigint; v: bigint }>();
  for (const l of lines) {
    const q = toUnits(l.qty), s = by.get(l.variantId) ?? { q: 0n, v: 0n };
    by.set(l.variantId, { q: s.q + q, v: s.v + q * toUnits(l.cost) });
  }
  return [...by].map(([variantId, { q, v }]) => ({ variantId, unitCost: fromUnits((v * 2n + q) / (q * 2n), 4) }));
}
