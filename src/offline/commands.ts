import { balanceKey, type EffectRow, type OutboxRow, type Row, type ShopDB } from "./db";
import { isCostOp, makeEnvelopeSync, type OpEnvelope } from "./envelope";
import { encryptPayload } from "./vault";
import { uuidv7 } from "@/lib/ids";

export const APP_VERSION = "0.1.0";

/** Who is acting on which device. Set when a user unlocks with their PIN. */
export interface ActorSession {
  orgId: string;
  shopId: string;
  deviceId: string;
  seriesCode: string;
  userId: string;
}

export interface StockEffect {
  locationId: string;
  variantId: string;
  batchId?: string | null;
  condition?: string;
  delta: string;            // signed decimal string
}

export interface CommitInput {
  type: string;
  payload: Record<string, unknown>;
  summary: string;
  effects?: StockEffect[];
  rows?: { entity: string; row: Row }[];
  deleteRows?: { entity: string; id: string }[];
  dependsOn?: string[];
  approverUserId?: string | null;
  supersedes?: string | null;
  /** Runs inside the transaction before the envelope is built; may allocate counters (e.g. document numbers). */
  prepare?: (tx: PrepareContext) => Promise<void>;
}

export interface PrepareContext {
  payload: Record<string, unknown>;
  nextCounter: (key: string) => Promise<number>;
}

export class SaveError extends Error {
  constructor(message: string, readonly cause?: unknown) { super(message); }
}

/** Dependencies: unsynced operations that created records this payload refers to. */
export async function findDependencies(db: ShopDB, payload: unknown): Promise<string[]> {
  const ids = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(v)) ids.add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(payload);
  if (!ids.size) return [];
  const deps = new Set<string>();
  const pending = await db.outbox.where("status").anyOf("pending", "syncing", "failed").toArray();
  for (const o of pending) {
    const created = (o.envelope?.payload ?? {}) as Record<string, unknown>;
    const createdIds = new Set<string>();
    const collect = (v: unknown, key = "") => {
      if (typeof v === "string" && (key === "id" || key.endsWith("Id") && ["documentId", "saleId", "receiptId", "returnId", "countId", "productId"].includes(key))) createdIds.add(v);
      else if (Array.isArray(v)) v.forEach((x) => collect(x));
      else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => collect(x, k));
    };
    collect(created);
    for (const i of ids) if (createdIds.has(i)) deps.add(o.opId);
  }
  return [...deps];
}

/**
 * The single local write path: one strict-durability transaction stores the outbox operation,
 * its stock effects and any optimistic rows. Success is returned only after the commit.
 */
export async function commit(db: ShopDB, s: ActorSession, input: CommitInput): Promise<{ opId: string; envelope: OpEnvelope }> {
  const cost = isCostOp(input.type);
  const opId = uuidv7();
  // a resubmission reuses the ids of the operation it replaces: it must never wait for that failed operation
  const deps = [...new Set([...(input.dependsOn ?? []), ...(await findDependencies(db, input.payload))])].filter((d) => d !== input.supersedes);
  // cost payloads are encrypted before the transaction (Web Crypto cannot be awaited inside it)
  const cipher = cost ? await encryptPayload(input.payload) : null;
  const tables = [db.outbox, db.effects, db.meta, ...new Set([...(input.rows ?? []), ...(input.deleteRows ?? [])]
    .map((r) => db.entity(r.entity)))];
  let envelope!: OpEnvelope;
  try {
    await db.transaction("rw", tables, async () => {
      const payload = { ...input.payload };
      if (input.prepare) {
        await input.prepare({
          payload,
          nextCounter: async (key) => {
            const cur = ((await db.meta.get(key))?.value as number | undefined) ?? 0;
            await db.meta.put({ key, value: cur + 1 });
            return cur + 1;
          },
        });
      }
      const seq = (((await db.meta.get("deviceSeq"))?.value as number | undefined) ?? 0) + 1;
      await db.meta.put({ key: "deviceSeq", value: seq });
      envelope = makeEnvelopeSync({ type: input.type, payload, organizationId: s.orgId, shopId: s.shopId, deviceId: s.deviceId,
        deviceSeq: seq, actorUserId: s.userId, approverUserId: input.approverUserId, dependsOn: deps,
        supersedes: input.supersedes, opId });
      const row: OutboxRow = {
        seq, opId, type: input.type, status: "pending",
        envelope: cost ? { ...envelope, payload: {} } : envelope, cipher,
        dependsOn: deps, actorUserId: s.userId, summary: input.summary, createdAt: new Date().toISOString(),
        attempts: 0, appVersion: APP_VERSION,
      };
      await db.outbox.add(row);
      if (input.effects?.length) {
        const effs: EffectRow[] = input.effects.map((e) => ({
          opId, key: balanceKey(e.locationId, e.variantId, e.batchId ?? null, e.condition ?? "sellable"),
          locationId: e.locationId, variantId: e.variantId, batchId: e.batchId ?? null, condition: e.condition ?? "sellable",
          delta: e.delta, serverSeq: null, active: 1,
        }));
        await db.effects.bulkAdd(effs);
      }
      for (const r of input.rows ?? []) await db.entity(r.entity).put({ ...r.row, _op: opId });
      for (const r of input.deleteRows ?? []) await db.entity(r.entity).delete(r.id);
      if (cost) envelope = { ...envelope, payload: input.payload };
    });
  } catch (e) {
    const name = (e as { name?: string })?.name ?? "";
    const msg = name === "QuotaExceededError" || /quota/i.test(String(e))
      ? "This device is out of storage space. Nothing was saved. Free disk space, then try again."
      : "Could not save on this device. Nothing was saved. " + String((e as Error)?.message ?? e);
    throw new SaveError(msg, e);
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("smartshop:saved", { detail: { opId } }));
  return { opId, envelope };
}

/** After a crash or restart, operations left "syncing" return to "pending" and are re-sent with the same opId. */
export async function recoverInterrupted(db: ShopDB) {
  return db.outbox.where("status").equals("syncing").modify({ status: "pending" });
}
