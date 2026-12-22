"use client";
import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Badge, Button, Card, Field, Input, Loading, Modal, Notice, PageHeader, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Shop { id: string; code: string; name: string; address: string | null; primary_device_id: string | null }
interface Dev { id: string; shop_id: string; name: string; status: string }

export default function ShopsPage() {
  const can = useCan();
  if (!can("org.manage")) return <Notice tone="critical">Only the Owner manages shops.</Notice>;
  return <div><PageHeader title="Shops" subtitle="Products and people are shared by all your shops. Stock, bills and money are kept separately for each shop." />
    <OnlineGate purpose="Shop management">{(s) => <Shops s={s} />}</OnlineGate></div>;
}

function Shops({ s }: { s: UserSession }) {
  const { device, runSync } = useShop();
  const [shops, setShops] = useState<Shop[] | null>(null);
  const [devs, setDevs] = useState<Dev[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<Shop | "new" | null>(null);
  const load = useCallback(async () => {
    const [sh, d] = await Promise.all([
      s.client.from("shops").select("id,code,name,address,primary_device_id").eq("organization_id", device.organizationId).is("archived_at", null).order("code"),
      s.client.from("devices").select("id,shop_id,name,status").eq("organization_id", device.organizationId)]);
    if (sh.error ?? d.error) { setErr(friendlyError(sh.error ?? d.error)); return; }
    setShops(sh.data as Shop[]); setDevs(d.data as Dev[]);
  }, [s, device.organizationId]);
  useEffect(() => { void load(); }, [load]);
  if (err) return <Notice tone="critical">{err}</Notice>;
  if (!shops) return <Loading />;
  return (
    <>
      <div className="mb-3 flex justify-end"><Button variant="primary" onClick={() => setEdit("new")}><Plus className="size-4" />Add shop</Button></div>
      <Card pad={false}>
        <Table head={["Shop", "Code", "Address", "Devices", ""]}>
          {shops.map((x) => {
            const own = devs.filter((d) => d.shop_id === x.id && d.status === "active");
            return <tr key={x.id} data-testid="shop-row">
              <td>{x.name}{x.id === device.shopId && <span className="text-muted"> (this device)</span>}</td><td>{x.code}</td><td>{x.address}</td>
              <td>{own.length ? own.map((d) => <span key={d.id} className="mr-2">{d.name}{d.id === x.primary_device_id && <Badge tone="ok">primary</Badge>}</span>) : <Badge tone="low">no device yet</Badge>}</td>
              <td className="text-right"><Button size="sm" aria-label={`Edit ${x.name}`} onClick={() => setEdit(x)}>Edit</Button></td></tr>;
          })}
        </Table>
      </Card>
      <p className="mt-2 text-[13px] text-muted">Each device belongs to one shop. To start using a new shop, open this app on that shop&apos;s own computer, sign in as the Owner and choose the shop.</p>
      {edit && <ShopDialog s={s} shop={edit === "new" ? null : edit} onClose={() => setEdit(null)} onDone={() => { void load(); void runSync("shops"); }} />}
    </>
  );
}

function ShopDialog({ s, shop, onClose, onDone }: { s: UserSession; shop: Shop | null; onClose: () => void; onDone: () => void }) {
  const { device } = useShop();
  const [f, setF] = useState({ code: shop?.code ?? "", name: shop?.name ?? "", address: shop?.address ?? "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const badCode = !shop && !!f.code && !/^[A-Z0-9-]{1,12}$/.test(f.code);
  return (
    <Modal open onClose={onClose} title={shop ? `Edit ${shop.name}` : "Add shop"} footer={<><Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" busy={busy} disabled={!f.name.trim() || !f.code || badCode} onClick={async () => {
        setBusy(true); setErr(null);
        const { error } = shop ? await s.client.rpc("update_shop_settings", { p_shop: shop.id, p_settings: { name: f.name.trim(), address: f.address.trim() } })
          : await s.client.rpc("create_shop", { p_org: device.organizationId, p_code: f.code, p_name: f.name.trim(), p_address: f.address.trim() || null });
        setBusy(false);
        if (error) { setErr(friendlyError(error)); return; }
        toast.ok(shop ? "Shop saved." : "Shop added."); onDone(); onClose();
      }}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Shop name">{(i) => <Input id={i} value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
        <Field label="Shop code" hint={shop ? "The code cannot change" : "Short code, capital letters and digits"} error={badCode ? "Use up to 12 capital letters, digits or hyphens." : null}>
          {(i) => <Input id={i} value={f.code} disabled={!!shop} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase().trim() })} />}</Field>
        <Field label="Address (optional)" className="sm:col-span-2">{(i) => <Input id={i} value={f.address} maxLength={300} onChange={(e) => setF({ ...f, address: e.target.value })} />}</Field>
      </div>
      {err && <p role="alert" className="mt-3 text-[13px] text-critical">{err}</p>}
    </Modal>
  );
}
