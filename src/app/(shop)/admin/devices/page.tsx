"use client";
import { useCallback, useEffect, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { relTime } from "@/components/shell";
import { Badge, Button, Card, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Dev { id: string; shop_id: string; name: string; series_code: string; status: string; last_seen_at: string | null; app_version: string | null; pending_count: number | null; revoke_reason: string | null }

export default function DevicesPage() {
  const can = useCan();
  if (!can("device.manage")) return <Notice tone="critical">You do not have permission to manage devices.</Notice>;
  return <div><PageHeader title="Devices" /><OnlineGate purpose="Device management">{(s) => <Devices s={s} />}</OnlineGate></div>;
}

function Devices({ s }: { s: UserSession }) {
  const { device } = useShop();
  const [devs, setDevs] = useState<Dev[] | null>(null);
  const [primary, setPrimary] = useState<string | null>(null);
  const [revoke, setRevoke] = useState<Dev | null>(null);
  const load = useCallback(async () => {
    const [d, sh] = await Promise.all([s.client.from("devices").select("id,shop_id,name,series_code,status,last_seen_at,app_version,pending_count,revoke_reason").eq("organization_id", device.organizationId),
      s.client.from("shops").select("id,primary_device_id").eq("id", device.shopId).single()]);
    if (d.error) toast.error(friendlyError(d.error)); else setDevs(d.data as Dev[]);
    setPrimary((sh.data?.primary_device_id as string) ?? null);
  }, [s, device]);
  useEffect(() => { void load(); }, [load]);
  if (!devs) return <Loading />;
  return (
    <>
      <Card pad={false}>
        <Table head={["Device", "Series", "Status", "Last seen", "Waiting ops", ""]}>
          {devs.map((d) => <tr key={d.id}>
            <td>{d.name}{d.id === device.deviceId && <span className="text-muted"> (this one)</span>} {d.id === primary && <Badge tone="ok">primary</Badge>}</td>
            <td>{d.series_code}</td><td><Badge tone={d.status === "active" ? "ok" : "critical"}>{d.status}</Badge>{d.revoke_reason && <span className="ml-1 text-[12px] text-muted">{d.revoke_reason}</span>}</td>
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
    </>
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
