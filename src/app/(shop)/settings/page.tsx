"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { KeyRound, Shield, ShieldCheck, Wallet, RefreshCw, LifeBuoy } from "lucide-react";
import { useCan, useMeta, useShop, requestPersistence } from "@/components/app";
import { Badge, Button, Card, ConfirmButton, Field, Input, Notice, PageHeader, Select, toast } from "@/components/ui";
import { useShopInfo } from "@/modules/data";
import { checkPin, setPin, validPin } from "@/offline/pin";
import { APP_VERSION } from "@/offline/commands";

export default function SettingsPage() {
  const can = useCan();
  const { db, device, actor, commit } = useShop();
  const info = useShopInfo();
  const persisted = useMeta<boolean | null>("persisted", null);
  const isPrimary = info?.shop?.primary_device_id === device.deviceId;
  const users = useLiveQuery(() => db.local_users.toArray(), [db]) ?? [];
  const [theme, setTheme] = useState("system");
  useEffect(() => { setTheme(localStorage.getItem("smartshop-theme") ?? "system"); }, []);
  const applyTheme = (t: string) => { setTheme(t); localStorage.setItem("smartshop-theme", t); if (t === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t; };
  const tax = info?.tax;
  return (
    <div>
      <PageHeader title="Settings" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="This device">
          <dl className="grid grid-cols-[140px_1fr] gap-y-1.5 text-[13px]">
            <dt className="text-muted">Shop</dt><dd>{info?.shop?.name as string}</dd>
            <dt className="text-muted">Bill series</dt><dd>{device.seriesCode}</dd>
            <dt className="text-muted">Stock writer</dt><dd>{isPrimary ? <Badge tone="ok">primary device</Badge> : <Badge tone="low">not primary: stock changes from here are held for review</Badge>}</dd>
            <dt className="text-muted">Storage</dt><dd>{persisted ? <Badge tone="ok">persistent</Badge> : <><Badge tone="low">not persistent</Badge> <Button size="sm" onClick={async () => toast.info((await requestPersistence(db)) ? "Persistent storage granted." : "The browser refused. Install the app (address bar → Install) and try again.")}>Request</Button></>}</dd>
            <dt className="text-muted">App version</dt><dd>{APP_VERSION}</dd>
          </dl>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link className="text-[13px] text-primary hover:underline" href="/sync"><RefreshCw className="mr-1 inline size-4" />Sync Centre</Link>
            <Link className="text-[13px] text-primary hover:underline" href="/recovery"><LifeBuoy className="mr-1 inline size-4" />Backup and recovery</Link>
          </div>
        </Card>
        <Card title="Appearance">
          <Field label="Theme">{(i) => <Select id={i} value={theme} onChange={(e) => applyTheme(e.target.value)}><option value="system">Follow the computer</option><option value="light">Light</option><option value="dark">Dark</option></Select>}</Field>
        </Card>
        <ChangePin />
        <Card title="People on this device">
          <ul className="divide-y divide-line">{users.map((u) => <li key={u.userId} className="flex items-center justify-between py-1.5"><span>{u.name}{u.userId === actor?.userId && <span className="text-muted"> (you)</span>}</span>
            {can("users.manage") && u.userId !== actor?.userId && <ConfirmButton confirm={`Remove ${u.name}'s PIN from this device? They can enrol again online.`} onConfirm={async () => { await db.local_users.delete(u.userId); toast.ok("Removed from this device."); }}>Remove</ConfirmButton>}</li>)}</ul>
          <p className="mt-2 text-[12px] text-muted">To add a person: lock the app, then “Add a person to this device”.</p>
        </Card>
        <Card title="Tax registration" actions={<Shield className="size-4 text-muted" />}>
          <p className="mb-2 text-[13px]">Registration: <Badge tone={tax?.registration === "regular" ? "ok" : "low"}>{(tax?.registration as string) ?? "unconfirmed"}</Badge> · prices {(tax?.price_mode as string) ?? "inclusive"} of tax</p>
          <Notice tone="info">GST tax invoices are not enabled in this version: bills are issued as plain bills until the Indian invoice requirements are confirmed with your accountant (D18). Tax is charged only when registration is “regular”.</Notice>
          {can("org.manage") && <TaxForm current={tax ?? null} onSave={async (f) => { await commit({ type: "shop_tax_profile.set", payload: { fields: f }, summary: "Tax registration",
            rows: tax ? [{ entity: "shop_tax_profiles", row: { ...tax, ...f } }] : [] }); toast.ok("Saved on this device."); }} />}
        </Card>
        <Card title="Two-factor sign-in" actions={<ShieldCheck className="size-4 text-muted" />}>
          <p className="mb-2 text-[13px] text-muted">An authenticator-app code for your online sign-in (administration, cost sync). Strongly recommended for Owners and Admins.</p>
          <Link className="text-primary hover:underline" href="/settings/security">Set up or change two-factor sign-in (online)</Link></Card>
        {can("cost.view") && <Card title="Cost data" actions={<Wallet className="size-4 text-muted" />}><Link className="text-primary hover:underline" href="/settings/vault">Lock / unlock encrypted cost data</Link></Card>}
        {(can("users.manage") || can("device.manage") || can("conflict.resolve")) && <Card title="Administration" actions={<KeyRound className="size-4 text-muted" />}>
          <Link className="text-primary hover:underline" href="/admin">Users, devices, reviews and reconciliation (online)</Link></Card>}
      </div>
    </div>
  );
}

function TaxForm({ current, onSave }: { current: Record<string, unknown> | null; onSave: (f: Record<string, unknown>) => Promise<void> }) {
  const [reg, setReg] = useState((current?.registration as string) ?? "unconfirmed");
  const [gstin, setGstin] = useState((current?.gstin as string) ?? "");
  const [mode, setMode] = useState((current?.price_mode as string) ?? "inclusive");
  const bad = gstin && !/^[0-9]{2}[A-Z0-9]{13}$/.test(gstin);
  return (
    <div className="mt-3 grid gap-2 sm:grid-cols-3">
      <Select aria-label="Registration" value={reg} onChange={(e) => setReg(e.target.value)}><option value="unconfirmed">Unconfirmed</option><option value="unregistered">Not registered</option>
        <option value="composition">Composition</option><option value="regular">Regular</option></Select>
      <Input aria-label="GSTIN" placeholder="GSTIN" value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} />
      <Select aria-label="Prices" value={mode} onChange={(e) => setMode(e.target.value)}><option value="inclusive">Prices include tax</option><option value="exclusive">Prices exclude tax</option></Select>
      <Button className="sm:col-span-3" disabled={!!bad} onClick={() => onSave({ registration: reg, gstin: gstin || null, price_mode: mode })}>Save tax settings</Button>
    </div>
  );
}

function ChangePin() {
  const { db, actor } = useShop();
  const [old, setOld] = useState(""); const [p1, setP1] = useState(""); const [p2, setP2] = useState(""); const [err, setErr] = useState<string | null>(null);
  return (
    <Card title="Change your PIN">
      <form className="grid gap-2 sm:grid-cols-3" onSubmit={async (e) => {
        e.preventDefault(); setErr(null);
        const r = await checkPin(db, actor!.userId, old);
        if (!r.ok) return setErr(r.reason === "locked" ? "Too many attempts." : "Current PIN is wrong.");
        if (!validPin(p1)) return setErr("Choose 4-8 digits, not a simple sequence.");
        if (p1 !== p2) return setErr("The new PINs do not match.");
        const { pinHash: _h, pinSalt: _s, iterations: _i, failedAttempts: _f, lockedUntil: _l, ...rest } = r.user; void _h; void _s; void _i; void _f; void _l;
        await setPin(db, rest, p1); setOld(""); setP1(""); setP2(""); toast.ok("PIN changed.");
      }}>
        <Input aria-label="Current PIN" type="password" inputMode="numeric" placeholder="Current" value={old} onChange={(e) => setOld(e.target.value.replace(/\D/g, ""))} maxLength={8} />
        <Input aria-label="New PIN" type="password" inputMode="numeric" placeholder="New" value={p1} onChange={(e) => setP1(e.target.value.replace(/\D/g, ""))} maxLength={8} />
        <Input aria-label="Repeat new PIN" type="password" inputMode="numeric" placeholder="Repeat" value={p2} onChange={(e) => setP2(e.target.value.replace(/\D/g, ""))} maxLength={8} />
        {err && <p className="text-[13px] text-critical sm:col-span-3">{err}</p>}
        <Button type="submit" className="sm:col-span-3" disabled={!old || !p1}>Change PIN</Button>
      </form>
    </Card>
  );
}
