"use client";
import { useCallback, useEffect, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { relTime } from "@/components/shell";
import { Badge, Button, Card, ConfirmButton, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Dev { id: string; shop_id: string; name: string; series_code: string; status: string; last_seen_at: string | null; app_version: string | null; pending_count: number | null; revoke_reason: string | null }

export default function DevicesPage() {
  const can = useCan();
  if (!can("device.manage")) return <Notice tone="critical">You do not have permission to manage devices.</Notice>;
  return <div><PageHeader title="Devices" /><OnlineGate purpose="Device management">{(s) => <Devices s={s} />}</OnlineGate></div>;
}

function Devices({ s }: { s: UserSession }) {
  const { device, runSync } = useShop();
  const [devs, setDevs] = useState<Dev[] | null>(null);
  const [primary, setPrimary] = useState<string | null>(null);
  const [revoke, setRevoke] = useState<Dev | null>(null);
  const [people, setPeople] = useState<{ device_id: string; user_id: string; name: string }[]>([]);
  const load = useCallback(async () => {
    const [d, sh, du, pr] = await Promise.all([s.client.from("devices").select("id,shop_id,name,series_code,status,last_seen_at,app_version,pending_count,revoke_reason").eq("organization_id", device.organizationId),
      s.client.from("shops").select("id,primary_device_id").eq("id", device.shopId).single(),
      s.client.from("device_users").select("device_id,user_id").eq("organization_id", device.organizationId).is("revoked_at", null),
      s.client.from("profiles").select("id,full_name,email")]);
    const e = sh.error ?? du.error ?? pr.error;
    if (e) toast.error(friendlyError(e));
    const names = new Map((pr.data ?? []).map((p) => [p.id as string, (p.full_name || p.email) as string]));
    setPeople((du.data ?? []).map((x) => ({ device_id: x.device_id as string, user_id: x.user_id as string, name: names.get(x.user_id as string) ?? "Unknown" })));
    if (d.error) toast.error(friendlyError(d.error)); else setDevs(d.data as Dev[]);
    setPrimary((sh.data?.primary_device_id as string) ?? null);
  }, [s, device]);
  useEffect(() => { void load(); }, [load]);
  if (!devs) return <Loading />;
  return (
    <>
      <Card pad={false}>
        <Table head={["Device", "Series", "Status", "People", "Last seen", "Waiting ops", ""]}>
          {devs.map((d) => <tr key={d.id}>
            <td>{d.name}{d.id === device.deviceId && <span className="text-muted"> (this one)</span>} {d.id === primary && <Badge tone="ok">primary</Badge>}</td>
            <td>{d.series_code}</td><td><Badge tone={d.status === "active" ? "ok" : "critical"}>{d.status}</Badge>{d.revoke_reason && <span className="ml-1 text-[12px] text-muted">{d.revoke_reason}</span>}</td>
            <td><ul className="flex flex-col gap-1">{people.filter((p) => p.device_id === d.id).map((p) => <li key={p.user_id} className="flex items-center gap-2">{p.name}
              {p.user_id !== s.userId && d.status === "active" && <ConfirmButton confirm={`Remove ${p.name} from ${d.name}? They can no longer unlock it after its next sync. Work they have not sent is held for review. They can enrol again online.`}
                onConfirm={async () => { const { error } = await s.client.rpc("unenroll_device_user", { p_device: d.id, p_user: p.user_id });
                  if (error) toast.error(friendlyError(error)); else { toast.ok(`${p.name} removed from ${d.name}.`); void load(); void runSync("people"); } }}>Remove</ConfirmButton>}</li>)}</ul></td>
            <td>{relTime(d.last_seen_at)}</td><td className="num">{d.pending_count ?? ""}</td>
            <td className="text-right">{d.status === "active" && <div className="flex justify-end gap-2">
              {d.id !== primary && d.shop_id === device.shopId && <Button size="sm" onClick={async () => { const { error } = await s.client.rpc("set_primary_device", { p_shop: device.shopId, p_device: d.id });
                if (error) toast.error(friendlyError(error)); else { toast.ok("Primary device changed."); void load(); } }}>Make primary</Button>}
              <Button size="sm" onClick={() => setRevoke(d)}>Revoke</Button></div>}</td>
          </tr>)}
        </Table>
      </Card>
      <p className="mt-2 text-[13px] text-muted">Only the primary device of a shop changes stock. Work from other devices that affects stock is held for review.</p>
      {revoke && <RevokeDialog s={s} d={revoke} onClose={() => setRevoke(null)} onDone={load} />}
      <AppErrors s={s} names={new Map(devs.map((d) => [d.id, d.name]))} />
    </>
  );
}

interface AppError { id: string; device_id: string; kind: string; message: string; stack: string | null; path: string | null; build: string | null;
  first_at: string; last_at: string; count: number }

/** D61: browser errors the shop's devices sent with their sync, last 7 days. */
function AppErrors({ s, names }: { s: UserSession; names: Map<string, string> }) {
  const { device } = useShop();
  const [rows, setRows] = useState<AppError[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    void s.client.from("client_errors").select("id,device_id,kind,message,stack,path,build,first_at,last_at,count")
      .eq("shop_id", device.shopId).gte("last_at", new Date(Date.now() - 7 * 86_400_000).toISOString()).order("last_at", { ascending: false }).limit(100)
      .then(({ data, error }) => { if (error) toast.error(friendlyError(error)); else setRows(data as AppError[]); });
  }, [s, device.shopId]);
  return (
    <Card className="mt-4" pad={false} title="App errors (last 7 days)">
      <p className="px-3 pt-2 text-[12px] text-muted">Errors the app met on this shop&apos;s devices, sent with their sync. Repeats of the same error on one day are counted, not listed again.</p>
      {!rows ? <Loading /> : <Table head={["Last seen", "Device", "Error", "Screen", "Times"]} empty={!rows.length && <p className="p-3 text-muted" data-testid="no-app-errors">No errors reported.</p>}>
        {rows.map((r) => <tr key={r.id} data-testid="app-error">
          <td>{relTime(r.last_at)}</td><td>{names.get(r.device_id) ?? "—"}</td>
          <td><button className="text-left hover:underline" onClick={() => setOpen(open === r.id ? null : r.id)}>{r.message}</button>
            {open === r.id && r.stack && <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-[11px] text-muted">{r.stack}</pre>}</td>
          <td>{r.path}</td><td className="num">{r.count}</td></tr>)}
      </Table>}
    </Card>
  );
}

function RevokeDialog({ s, d, onClose, onDone }: { s: UserSession; d: Dev; onClose: () => void; onDone: () => void }) {
  const [status, setStatus] = useState("retired"); const [reason, setReason] = useState(""); const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} title={`Revoke ${d.name}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="danger" busy={busy} disabled={!reason.trim()} onClick={async () => {
      setBusy(true);
      try {
        const token = (await s.client.auth.getSession()).data.session?.access_token;
        const res = await fetch("/api/devices/revoke", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ deviceId: d.id, status, reason }) });
        const j = await res.json(); if (!res.ok) throw new Error(j.error);
        toast.ok("Device revoked."); onDone(); onClose();
      } catch (e) { toast.error(friendlyError(e)); } finally { setBusy(false); }
    }}>Revoke</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="Why">{(i) => <Select id={i} value={status} onChange={(e) => setStatus(e.target.value)}><option value="retired">Retired (replaced; may still export its work)</option><option value="lost">Lost or stolen (blocked at once)</option></Select>}</Field>
        <Field label="Reason">{(i) => <Input id={i} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
        <Notice tone="low">Work it still holds is not lost: a retired device can export it, and anything it sends later is held for review.</Notice>
      </div>
    </Modal>
  );
}
