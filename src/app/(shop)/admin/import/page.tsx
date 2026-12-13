"use client";
import { useState } from "react";
import { useCan } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Badge, Button, Card, Field, Input, Notice, PageHeader, Table, toast } from "@/components/ui";
import { readRecoveryExport, type RecoveryContent, type RecoveryFile } from "@/offline/export";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

/** Imports a recovery export: each operation is recorded on the server as held for review (never applied silently). */
export default function ImportPage() {
  const can = useCan();
  if (!can("device.manage")) return <Notice tone="critical">Only the Owner or an Admin imports recovery files.</Notice>;
  return <div><PageHeader title="Import recovery file" /><OnlineGate purpose="Import">{(s) => <Import s={s} />}</OnlineGate></div>;
}

function Import({ s }: { s: UserSession }) {
  const [file, setFile] = useState<RecoveryFile | null>(null);
  const [pass, setPass] = useState("");
  const [content, setContent] = useState<RecoveryContent | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Recovery file">{(i) => <Input id={i} type="file" accept="application/json,.json" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { try { setFile(JSON.parse(await f.text())); setErr(null); } catch { setErr("This is not a recovery file."); } } }} />}</Field>
          <Field label="Passphrase" error={err}>{(i) => <Input id={i} type="password" value={pass} onChange={(e) => setPass(e.target.value)} />}</Field>
        </div>
        <Button className="mt-3" disabled={!file || !pass} onClick={async () => { try { setContent(await readRecoveryExport(file!, pass)); setErr(null); } catch (e) { setErr((e as Error).message || "Wrong passphrase or damaged file."); } }}>Open</Button>
        {file && "raw" in file && <p className="mt-2 text-[13px] text-muted">Raw outbox export from a damaged database: operations are listed; import them the same way.</p>}
      </Card>
      {content && <Card title={`${content.operations.length} operation(s) from device ${content.seriesCode} · exported ${new Date(content.createdAt).toLocaleString("en-IN")}`}
        actions={<Button variant="primary" busy={busy} onClick={async () => {
          setBusy(true);
          const out: Record<string, string> = {};
          for (const o of content.operations) {
            if (!o.envelope || !o.envelope.payload || (o.cipher && !Object.keys(o.envelope.payload).length)) { out[o.opId] = "skipped: encrypted cost entry (import on the same device's vault)"; continue; }
            const { data, error } = await s.client.rpc("import_recovered_operation", { p_op: o.envelope, p_note: `Recovery import of ${content.deviceId}` });
            out[o.opId] = error ? `error: ${friendlyError(error)}` : String((data as { status?: string })?.status ?? "recorded");
          }
          setResults(out); setBusy(false); toast.ok("Imported. Review them in Admin → Review.");
        }}>Import all for review</Button>}>
        <Table head={["#", "What", "When", "Result"]}>
          {content.operations.map((o) => <tr key={o.opId}><td>{o.seq}</td><td>{o.summary}</td><td>{new Date(o.createdAt).toLocaleString("en-IN")}</td>
            <td>{results[o.opId] ? <Badge tone={results[o.opId].startsWith("error") ? "critical" : "ok"}>{results[o.opId]}</Badge> : <Badge>{o.status}</Badge>}</td></tr>)}
        </Table>
      </Card>}
    </div>
  );
}
