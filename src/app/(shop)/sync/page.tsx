"use client";
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Download, RefreshCw } from "lucide-react";
import { useCan, useMeta, useShop, useSyncCounts } from "@/components/app";
import { ApproverPrompt } from "@/components/approve";
import { relTime } from "@/components/shell";
import { Badge, Button, Card, ConfirmButton, Empty, Field, Input, Modal, Notice, PageHeader, Stat, Tabs, toast } from "@/components/ui";
import { retryOperation } from "@/offline/sync";
import { decryptPayload } from "@/offline/vault";
import { expiryProblem, needsExpiry, resendBatchWithExpiry } from "@/modules/batches";
import { buildRecoveryExport, exportFileName } from "@/offline/export";
import type { OutboxRow } from "@/offline/db";
import type { StockEffect } from "@/offline/commands";
import { downloadText } from "@/lib/csv";
import { fromUnits, parseQty, toUnits } from "@/lib/money";

const REASONS: Record<string, string> = {
  insufficient_stock: "The server had less stock at the source than this entry needs.", approval_required: "A manager must approve this.",
  count_stale: "Stock changed at the location after the count started.", over_receipt: "More than ordered would be received.",
  duplicate: "A record with the same name or code already exists.", archived_reference: "Something it refers to was archived.",
  invalid_reference: "Something it refers to does not exist on the server.", permission_denied: "The person who did it no longer has permission.",
  device_not_primary: "Only the shop's primary device may change stock.", return_exceeds_sold: "More would be returned than remains of the sale.",
  refund_mismatch: "The refund does not match the returned lines.", over_approval_limit: "The order is above the approver's limit.",
  duplicate_barcode: "This barcode belongs to another product.", has_children: "The location still contains other locations.",
  location_holds_stock: "The location still holds stock.", cycle: "A location cannot be moved inside itself.", invalid_state: "The record is no longer in a state that allows this.",
  already_resolved: "Already resolved by someone else.", cost_already_assigned: "Cost was already entered.",
  expiry_required: "This batch needs an expiry date.", invalid_expiry_date: "The expiry date of this batch is not valid.",
};

export default function SyncCentre() {
  const { db, device, sync, runSync } = useShop();
  const counts = useSyncCounts();
  const lastSyncAt = useMeta<string | null>("lastSyncAt", null);
  const lastError = useMeta<string | null>("lastSyncError", null);
  const persisted = useMeta<boolean | null>("persisted", null);
  const [tab, setTab] = useState<"attention" | "waiting" | "synced" | "log">("attention");
  const [est, setEst] = useState<{ usage?: number; quota?: number } | null>(null);
  const [pass, setPass] = useState(""); const [exportOpen, setExportOpen] = useState(false);
  useEffect(() => { void navigator.storage?.estimate?.().then(setEst); }, []);
  const ops = useLiveQuery(async () => {
    const all = await db.outbox.orderBy("seq").reverse().toArray();
    return { failed: all.filter((o) => o.status === "failed"), waiting: all.filter((o) => o.status === "pending" || o.status === "syncing"),
      synced: all.filter((o) => ["synced", "superseded", "discarded"].includes(o.status)).slice(0, 200) };
  }, [db]);
  const log = useLiveQuery(() => db.sync_log.orderBy("id").reverse().limit(100).toArray(), [db]) ?? [];
  const list = tab === "attention" ? ops?.failed : tab === "waiting" ? ops?.waiting : ops?.synced;
  return (
    <div>
      <PageHeader title="Sync Centre" subtitle={`Device ${device.seriesCode} · last successful sync ${relTime(lastSyncAt)}`}
        actions={<><Button variant="primary" busy={sync.running} onClick={() => runSync("manual")}><RefreshCw className="size-4" />Sync now</Button>
          <Button onClick={() => setExportOpen(true)}><Download className="size-4" />Recovery export</Button></>} />
      <div className="mb-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Needs attention" value={counts.failed} tone={counts.failed ? "critical" : "ok"} />
        <Stat label="Waiting to sync" value={counts.pending} tone={counts.pending ? "low" : "ok"} hint={counts.oldestPending ? `oldest ${relTime(counts.oldestPending)}` : undefined} />
        <Stat label="Open conflicts on server" value={counts.openConflicts} tone={counts.openConflicts ? "low" : "ok"} />
        <Stat label="Storage" value={persisted ? "Persistent" : persisted === false ? "Not persistent" : "Unknown"} tone={persisted ? "ok" : "low"}
          hint={est?.usage !== undefined ? `${(est.usage / 1048576).toFixed(1)} MB used of ${((est.quota ?? 0) / 1073741824).toFixed(1)} GB` : undefined} />
      </div>
      {sync.lastReport?.offline && <div className="mb-3"><Notice tone="low" title="Offline">Work is saved on this device and will sync when the connection returns.</Notice></div>}
      {lastError && !sync.lastReport?.offline && <div className="mb-3"><Notice tone="low" title="Last sync problem">{lastError}</Notice></div>}
      <Tabs value={tab} onChange={setTab} items={[{ value: "attention", label: `Needs attention (${ops?.failed.length ?? 0})` }, { value: "waiting", label: `Waiting (${ops?.waiting.length ?? 0})` },
        { value: "synced", label: "Recently synced" }, { value: "log", label: "Sync log" }]} />
      {tab === "log" ? (
        <Card pad={false}><ul className="divide-y divide-line">{log.map((l) => <li key={l.id} className="flex gap-3 px-3 py-1.5 text-[13px]">
          <span className="w-40 shrink-0 text-muted">{new Date(l.at).toLocaleString("en-IN")}</span><Badge tone={l.ok ? "ok" : "low"}>{l.kind}</Badge><span>{l.detail}</span></li>)}
          {!log.length && <Empty title="No sync runs yet" />}</ul></Card>
      ) : (
        <div className="flex flex-col gap-2">
          {!list?.length && <Card><Empty title={tab === "attention" ? "Nothing needs attention" : tab === "waiting" ? "Everything is synced" : "Nothing synced yet"} /></Card>}
          {list?.map((o) => <OpCard key={o.seq} o={o} />)}
        </div>
      )}
      <Modal open={exportOpen} onClose={() => setExportOpen(false)} title="Recovery export" footer={<><Button onClick={() => setExportOpen(false)}>Close</Button>
        <Button variant="primary" disabled={pass.length < 10} onClick={async () => {
          const { file, count } = await buildRecoveryExport(db, device, pass);
          downloadText(exportFileName(device.deviceId), JSON.stringify(file), "application/json");
          toast.ok(`Exported ${count} unsynced operation(s).`); setPass(""); setExportOpen(false);
        }}>Download</Button></>}>
        <p className="mb-3">Saves every operation not yet confirmed by the server into an encrypted file. Keep it on a USB drive. The Owner can import it from another device (Admin → Import).</p>
        <Field label="Passphrase (at least 10 characters)" hint="Needed to open the file. Not stored anywhere.">{(i) => <Input id={i} type="password" value={pass} onChange={(e) => setPass(e.target.value)} />}</Field>
      </Modal>
    </div>
  );
}

function OpCard({ o }: { o: OutboxRow }) {
  const { db, actor, session, commit, runSync } = useShop();
  const can = useCan();
  const [expiry, setExpiry] = useState<string | null>(null);
  const people = useLiveQuery(() => db.local_users.toArray(), [db]) ?? [];
  const [edit, setEdit] = useState(false);
  const [ask, setAsk] = useState(false);
  const reason = String(o.result?.reason ?? "");
  const sv = (o.result?.serverView ?? null) as Record<string, unknown> | null;
  const isSale = o.type.startsWith("sale.");
  const tone = o.status === "failed" ? "critical" : o.status === "synced" ? "ok" : o.status === "pending" || o.status === "syncing" ? "info" : "neutral";
  const own = o.actorUserId === actor?.userId;
  const canDiscard = own ? can("conflict.own") || can("conflict.resolve") : can("conflict.resolve");

  async function resubmit(changes: { payload?: Record<string, unknown>; approver?: string | null }) {
    const payload = changes.payload ?? (o.cipher ? await decryptPayload<Record<string, unknown>>(o.cipher) : (o.envelope!.payload as Record<string, unknown>));
    const old = await db.effects.where("opId").equals(o.opId).toArray();
    const effects: StockEffect[] = changes.payload ? effectsFor(o.type, payload) ?? [] : old.map((e) => ({ locationId: e.locationId, variantId: e.variantId, batchId: e.batchId, condition: e.condition, delta: e.delta }));
    await commit({ type: o.type, payload, summary: o.summary + " (resubmitted)", effects, supersedes: o.opId, approverUserId: changes.approver ?? o.envelope?.approverUserId ?? null });
    await db.transaction("rw", db.outbox, db.effects, async () => {
      await db.outbox.update(o.seq, { status: "superseded" });
      await db.effects.where("opId").equals(o.opId).delete();
    });
    toast.ok("Resubmitted. The original stays on record as superseded.");
  }

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{o.summary}</p>
          <p className="text-[12px] text-muted">#{o.seq} · {new Date(o.createdAt).toLocaleString("en-IN")} · by {people.find((p) => p.userId === o.actorUserId)?.name ?? "someone"} · {o.type}</p>
        </div>
        <Badge tone={tone}>{o.status === "failed" ? String(o.result?.status ?? "failed") : o.status}</Badge>
      </div>
      {o.status === "failed" && <div className="mt-2"><Notice tone="low" title={REASONS[reason.split(":").pop() ?? ""] ?? reason}>{String(o.result?.message ?? o.lastError ?? "")}
        {sv && "serverQty" in sv && <p>Server has {String(sv.serverQty)}; this entry needs {String(sv.requested)}.</p>}
        {isSale && <p className="font-medium">This sale is kept. It is never discarded.</p>}</Notice></div>}
      {(o.status === "pending" || o.status === "syncing") && o.lastError && <p className="mt-2 text-[13px] text-muted">{o.lastError}</p>}
      {o.status === "failed" && <div className="mt-3 flex flex-wrap gap-2">
        <Button onClick={async () => { await retryOperation(db, o.seq); toast.ok("Will retry at the next sync."); }}>Retry as is</Button>
        {reason.endsWith("approval_required") || reason.endsWith("over_receipt") || reason.endsWith("count_stale") ? <Button onClick={() => setAsk(true)}>Approve and resubmit</Button> : null}
        {effectsFor(o.type, (o.envelope?.payload ?? {}) as Record<string, unknown>) && !o.cipher && <Button onClick={() => setEdit(true)}>Change quantities</Button>}
        {needsExpiry(o) && <Button variant="primary" onClick={async () => setExpiry(String((await db.entity("batches").get(String(o.envelope?.payload.id)))?.expiry_date ?? ""))}>Add expiry date</Button>}
        {!isSale && canDiscard && <ConfirmButton needReason confirm="Discard this entry? It is kept on record as discarded and never sent. A manager can still see it." onConfirm={async (why) => {
          await db.transaction("rw", db.outbox, db.effects, async () => {
            await db.outbox.update(o.seq, { status: "discarded", lastError: `Discarded on device: ${why}` });
            await db.effects.where("opId").equals(o.opId).delete();
          });
          toast.ok("Discarded. If the server recorded a conflict, a manager closes it in Admin → Review.");
        }}>Discard</ConfirmButton>}
      </div>}
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm={o.type.startsWith("po.") || o.type === "purchase.receive" ? "po.approve" : o.type === "sale.return" ? "sale.return" : "stock.adjust"}
        reason="Approving resubmits this entry with your approval." onApproved={async (u) => {
          setAsk(false);
          const p = { ...(o.envelope!.payload as Record<string, unknown>) };
          if (reason.endsWith("count_stale")) p.acceptServerDifference = true;
          if (reason.endsWith("over_receipt")) p.acceptOverDelivery = true;
          await resubmit({ payload: o.cipher ? undefined : p, approver: u });
        }} />
      {expiry !== null && <Modal open onClose={() => setExpiry(null)} title={`Expiry date of batch ${String(o.envelope?.payload.batchNo ?? "")}`}
        footer={<><Button onClick={() => setExpiry(null)}>Cancel</Button><Button variant="primary" disabled={!!expiryProblem(expiry, true)} onClick={async () => {
          try {
            await resendBatchWithExpiry(db, session!, o.opId, expiry);
            setExpiry(null); toast.ok("Saved on this device. The entries waiting for this batch will sync after it.");
            // the batch is newer than the entries waiting for it, so they go in the following run
            await runSync("batch-expiry"); await runSync("batch-expiry");
          } catch (e) { toast.error(String((e as Error).message ?? e)); }
        }}>Save and send again</Button></>}>
        <p className="mb-3 text-[13px] text-muted">Stock entries that use this batch are kept and wait for it.</p>
        <Field label="Expiry date">{(i) => <Input id={i} type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} />}</Field>
      </Modal>}
      {edit && <EditQuantities o={o} onClose={() => setEdit(false)} onSave={async (payload) => { await resubmit({ payload }); setEdit(false); }} />}
    </Card>
  );
}

function EditQuantities({ o, onClose, onSave }: { o: OutboxRow; onClose: () => void; onSave: (p: Record<string, unknown>) => Promise<void> }) {
  const payload = o.envelope!.payload as { lines: Record<string, unknown>[] };
  const key = (l: Record<string, unknown>) => ("delta" in l ? "delta" : "counted" in l ? "counted" : "qty");
  const [vals, setVals] = useState(payload.lines.map((l) => String(l[key(l)])));
  const valid = vals.every((v, i) => { const k = key(payload.lines[i]); const q = parseQty(v.replace(/^-/, "")); return q !== null && (k === "counted" || toUnits(q) > 0n); });
  return (
    <Modal open onClose={onClose} title="Change quantities and resubmit" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!valid} onClick={() =>
      onSave({ ...payload, lines: payload.lines.map((l, i) => { const k = key(l); const neg = vals[i].trim().startsWith("-"); const q = parseQty(vals[i].replace(/^-/, ""))!;
        return { ...l, [k]: k === "delta" && neg ? fromUnits(-toUnits(q), 3) : q }; }) })}>Resubmit</Button></>}>
      <p className="mb-3 text-[13px] text-muted">The original entry stays on record as superseded.</p>
      {payload.lines.map((l, i) => <Field key={i} label={`Line ${i + 1} (${key(l)})`} className="mb-2">{(id) => <Input id={id} value={vals[i]} onChange={(e) => setVals(vals.map((v, j) => (j === i ? e.target.value : v)))} />}</Field>)}
    </Modal>
  );
}

/** Stock effects implied by a stock operation's payload (used when resubmitting an edited entry). */
function effectsFor(type: string, p: Record<string, unknown>): StockEffect[] | null {
  const lines = (p.lines ?? []) as Record<string, string | null>[];
  const neg = (q: string) => fromUnits(-toUnits(q), 3);
  const e = (loc: string, l: Record<string, string | null>, cond: string | null | undefined, d: string): StockEffect => ({ locationId: loc, variantId: l.variantId!, batchId: l.batchId ?? null, condition: cond ?? "sellable", delta: d });
  switch (type) {
    case "stock.in": return lines.map((l) => e(l.locationId!, l, l.condition, l.qty!));
    case "stock.out":
    case "stock.write_off": return lines.map((l) => e(l.locationId!, l, l.condition, neg(l.qty!)));
    case "stock.transfer": return lines.flatMap((l) => [e(l.fromLocationId!, l, l.condition, neg(l.qty!)), e(l.toLocationId!, l, l.condition, l.qty!)]);
    case "stock.adjust": return lines.map((l) => e(l.locationId!, l, l.condition, l.delta!));
    case "stock.condition": return lines.flatMap((l) => [e(l.locationId!, l, l.fromCondition, neg(l.qty!)), e(l.toLocationId ?? l.locationId!, l, l.toCondition, l.qty!)]);
    case "stock.count": return lines.filter((l) => toUnits(l.counted!) !== toUnits(l.expected!)).map((l) => e(p.locationId as string, l, l.condition, fromUnits(toUnits(l.counted!) - toUnits(l.expected!), 3)));
    case "purchase.return": return lines.map((l) => e(l.locationId!, l, l.condition, neg(l.qty!)));
    default: return null;
  }
}
