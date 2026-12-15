"use client";
import { useCallback, useEffect, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Badge, Button, Card, Empty, Input, Loading, Notice, PageHeader, useSubmitOnce } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";
import { toast } from "@/components/ui";

interface Conflict { id: string; op_id: string; op_type: string; reason_code: string; message: string; server_view: unknown; created_at: string; actor_user_id: string | null; device_id: string }

/** Operations the server held (conflict, quarantine, recovered import). Decisions are explicit and audited. */
export default function ReviewPage() {
  const can = useCan();
  if (!can("conflict.resolve")) return <Notice tone="critical">You do not have permission to review operations.</Notice>;
  return <div><PageHeader title="Review" subtitle="Approve applies the operation now (stock rules still apply). Reject or discard keeps it on record." />
    <OnlineGate purpose="Review">{(s) => <Review s={s} />}</OnlineGate></div>;
}

function Review({ s }: { s: UserSession }) {
  const { device, runSync } = useShop();
  const [rows, setRows] = useState<Conflict[] | null>(null);
  const [people, setPeople] = useState(new Map<string, string>());
  const [notes, setNotes] = useState<Record<string, string>>({});
  const saving = useSubmitOnce();
  const load = useCallback(async () => {
    const [c, p] = await Promise.all([s.client.from("sync_conflicts").select("id,op_id,op_type,reason_code,message,server_view,created_at,actor_user_id,device_id")
      .eq("organization_id", device.organizationId).eq("status", "open").order("created_at"), s.client.from("profiles").select("id,full_name")]);
    if (c.error) toast.error(friendlyError(c.error)); else setRows(c.data as Conflict[]);
    setPeople(new Map((p.data ?? []).map((x) => [x.id, x.full_name])));
  }, [s, device.organizationId]);
  useEffect(() => { void load(); }, [load]);
  // the server records a note with every decision, approval included (review_operation: reason_required)
  const decide = (c: Conflict, decision: string) => saving.run(async () => {
    const { data, error } = await s.client.rpc("review_operation", { p_op: c.op_id, p_decision: decision, p_note: notes[c.id] ?? "" });
    if (error) return toast.error(friendlyError(error));
    const r = data as { status?: string; message?: string };
    toast[r?.status?.startsWith("applied") || decision !== "approve" ? "ok" : "error"](`${decision}: ${r?.status ?? "done"}${r?.message ? ` — ${r.message}` : ""}`);
    void load(); void runSync("review");
  });
  if (!rows) return <Loading />;
  if (!rows.length) return <Card><Empty title="Nothing to review" /></Card>;
  return (
    <div className="flex flex-col gap-2">{rows.map((c) => (
      <Card key={c.id}>
        <div className="flex flex-wrap justify-between gap-2"><div><p className="font-medium">{c.op_type} <Badge tone="low">{c.reason_code}</Badge></p>
          <p className="text-[13px]">{c.message}</p><p className="text-[12px] text-muted">{new Date(c.created_at).toLocaleString("en-IN")} · by {people.get(c.actor_user_id ?? "") ?? "unknown"}</p></div></div>
        {c.server_view ? <details className="mt-2 text-[12px]"><summary className="cursor-pointer text-muted">Server view</summary><pre className="overflow-x-auto whitespace-pre-wrap">{JSON.stringify(c.server_view, null, 2)}</pre></details> : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input className="max-w-xs" placeholder="Note (required)" value={notes[c.id] ?? ""} onChange={(e) => setNotes({ ...notes, [c.id]: e.target.value })} aria-label="Note" />
          <Button variant="primary" busy={saving.busy} disabled={!notes[c.id]?.trim()} onClick={() => void decide(c, "approve")}>Approve</Button>
          <Button disabled={saving.busy || !notes[c.id]?.trim()} onClick={() => void decide(c, "reject")}>Reject</Button>
          {!c.op_type.startsWith("sale.") && <Button disabled={saving.busy || !notes[c.id]?.trim()} onClick={() => void decide(c, "discard")}>Discard</Button>}
        </div>
      </Card>))}</div>
  );
}
