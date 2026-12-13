import { uuidv7 } from "@/lib/ids";
import { sha256HexSync } from "@/lib/sha256";

export const PROTOCOL = 1;

export interface OpEnvelope {
  opId: string;
  protocol: number;
  type: string;
  typeVersion: number;
  organizationId: string;
  shopId: string;
  deviceId: string;
  deviceSeq: number;
  actorUserId: string;
  approverUserId?: string | null;
  occurredAt: string;
  dependsOn: string[];
  payload: Record<string, unknown>;
  payloadHash: string;
  supersedes: string | null;
  retry?: boolean;
}

/** Operation types whose payload carries cost: encrypted on the device, pushed only with a cost user's session. */
export const isCostOp = (type: string) => type.startsWith("cost.");

/** Deterministic JSON with sorted keys, used for the payload hash. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface EnvelopeInput {
  type: string;
  payload: Record<string, unknown>;
  organizationId: string;
  shopId: string;
  deviceId: string;
  deviceSeq: number;
  actorUserId: string;
  approverUserId?: string | null;
  dependsOn?: string[];
  supersedes?: string | null;
  opId?: string;
  occurredAt?: string;
}

export async function makeEnvelope(i: EnvelopeInput): Promise<OpEnvelope> {
  return makeEnvelopeSync(i);
}

/** Synchronous form, usable inside an IndexedDB transaction. */
export function makeEnvelopeSync(i: EnvelopeInput): OpEnvelope {
  return {
    opId: i.opId ?? uuidv7(),
    protocol: PROTOCOL,
    type: i.type,
    typeVersion: 1,
    organizationId: i.organizationId,
    shopId: i.shopId,
    deviceId: i.deviceId,
    deviceSeq: i.deviceSeq,
    actorUserId: i.actorUserId,
    approverUserId: i.approverUserId ?? null,
    occurredAt: i.occurredAt ?? new Date().toISOString(),
    dependsOn: i.dependsOn ?? [],
    payload: i.payload,
    payloadHash: sha256HexSync(canonicalJson(i.payload)),
    supersedes: i.supersedes ?? null,
  };
}

/** Server responses to apply_operation */
export type ApplyStatus = "applied" | "applied_with_issue" | "duplicate" | "conflict" | "rejected" | "quarantined"
  | "missing_dependency";
export interface ApplyResult {
  status: ApplyStatus;
  originalStatus?: string;
  serverSeq?: number;
  reason?: string;
  message?: string;
  serverView?: unknown;
  conflictId?: string;
  issues?: { code: string; [k: string]: unknown }[];
  [k: string]: unknown;
}
