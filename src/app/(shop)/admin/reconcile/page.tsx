"use client";
import { useCallback, useEffect, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Badge, Button, Card, Empty, Input, Loading, Notice, PageHeader, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Finding { id: string; kind: string; detail: Record<string, unknown>; expected: string | null; actual: string | null; status: string; run_id: string }

/** REC-1/REC-2: the server compares ledger and balances and reports; a fix is applied only by explicit Owner approval. */
export default function ReconcilePage() {
  const can = useCan();
  if (!can("stock.adjust")) return <Notice tone="critical">You do not have permission.</Notice>;
  return <div><PageHeader title="Reconciliation" subtitle="Checks that stock balances equal the sum of all movements. Nothing is changed automatically." />
    <OnlineGate purpose="Reconciliation">{(s) => <Rec s={s} />}</OnlineGate></div>;
}

function Rec({ s }: { s: UserSession }) {
  const { device } = useShop();
  const can = useCan();
  const [rows, setRows] = useState<Finding[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Record<string, string>>({});
  const load = useCallback(async () => {
    const { data, error } = await s.client.from("reconciliation_findings").select("id,kind,detail,expected,actual,status,run_id").eq("status", "open").order("id");
    if (error) toast.error(friendlyError(error)); else setRows(data as Finding[]);
  }, [s]);
  useEffect(() => { void load(); }, [load]);
  return (
    <>
      <Button variant="primary" busy={busy} onClick={async () => { setBusy(true); const { data, error } = await s.client.rpc("run_reconciliation", { p_shop: device.shopId }); setBusy(false);
        if (error) toast.error(friendlyError(error)); else { toast.ok(`Check finished: ${(data as { findings: number }).findings} finding(s).`); void load(); } }}>Run check now</Button>
      <Card className="mt-3" pad={false}>{!rows ? <Loading /> : <Table head={["Kind", "Detail", "Expected", "Actual", ""]} empty={!rows.length && <Empty title="No open findings" />}>
        {rows.map((f) => <tr key={f.id}><td><Badge tone="low">{f.kind}</Badge></td><td className="text-[12px]"><code>{JSON.stringify(f.detail)}</code></td><td className="num">{f.expected}</td><td className="num">{f.actual}</td>
          <td>{can("org.manage") && <div className="flex gap-1"><Input className="w-40" placeholder="Note" value={note[f.id] ?? ""} onChange={(e) => setNote({ ...note, [f.id]: e.target.value })} aria-label="Note" />
            <Button size="sm" disabled={!note[f.id]?.trim()} onClick={async () => { const { error } = await s.client.rpc("approve_reconciliation_fix", { p_finding: f.id, p_note: note[f.id] });
              if (error) toast.error(friendlyError(error)); else { toast.ok("Fix applied and audited."); void load(); } }}>Approve fix</Button></div>}</td></tr>)}
      </Table>}</Card>
    </>
  );
}
