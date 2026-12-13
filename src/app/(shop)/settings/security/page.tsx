"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, KeyRound, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { CodeInput, MfaChallenge } from "@/components/mfa";
import { Badge, Button, Card, Field, Input, Loading, Modal, Notice, PageHeader, Select, toast } from "@/components/ui";
import { useShopInfo } from "@/modules/data";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";
import { cancelEnrolment, groupKey, mfaState, needsStepUp, removeFactor, startEnrolment, verifyCode, type Enrolment, type MfaState } from "@/lib/supabase/mfa";

export default function SecurityPage() {
  return (
    <div>
      <PageHeader title="Two-factor sign-in" subtitle="A code from an authenticator app on your phone, asked when you sign in online for administration." />
      <OnlineGate purpose="Two-factor sign-in">{(s) => <Security s={s} />}</OnlineGate>
    </div>
  );
}

function Security({ s }: { s: UserSession }) {
  const [st, setSt] = useState<MfaState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setSt(await mfaState(s.client)); setErr(null); } catch (e) { setErr((e as Error).message); }
  }, [s]);
  useEffect(() => { void load(); }, [load]);
  if (err) return <Notice tone="critical" title="Could not load two-factor settings">{err} <Button size="sm" onClick={load}>Try again</Button></Notice>;
  if (!st) return <Loading />;
  // someone with factors whose session has no code yet must verify before changing anything
  if (needsStepUp(st)) return <MfaChallenge client={s.client} onDone={load} intro="Enter a code to change your two-factor settings." />;
  const on = st.factors.length > 0;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Status" actions={on ? <ShieldCheck className="size-5 text-ok" /> : <ShieldOff className="size-5 text-muted" />}>
        <p className="mb-3" data-testid="mfa-status">{on ? <><Badge tone="ok">On</Badge> Sign-ins for administration ask for a code from your authenticator app.</>
          : <><Badge tone="low">Off</Badge> Only your password protects administration.</>}</p>
        {on && <ul className="mb-3 divide-y divide-line" data-testid="mfa-factors">{st.factors.map((f) => (
          <li key={f.id} className="flex items-center justify-between py-2"><span><Smartphone className="mr-1 inline size-4" />{f.name}
            <span className="ml-2 text-[12px] text-muted">added {new Date(f.createdAt).toLocaleDateString("en-IN")}</span></span>
            <Button size="sm" variant="danger" onClick={() => setRemoving(f.id)}>Remove</Button></li>))}</ul>}
        {!adding && <Button variant={on ? "secondary" : "primary"} onClick={() => setAdding(true)} disabled={st.factors.length >= 3}>
          <KeyRound className="size-4" />{on ? "Add a backup authenticator" : "Set up two-factor sign-in"}</Button>}
        {st.factors.length >= 3 && <p className="mt-2 text-[12px] text-muted">At most 3 authenticators. Remove one to add another.</p>}
      </Card>
      <Card title="If you lose your phone">
        <ul className="list-disc pl-5 text-[13px]">
          <li>Add a <b>backup authenticator</b> now (a second phone, or a password manager that shows codes). Either one can sign you in.</li>
          <li>Recovery codes are not offered: the sign-in service does not support them.</li>
          <li>Without any authenticator, the Owner (or an Admin, for non-Owners) can reset your two-factor sign-in under Administration → Users. They must verify their own code to do it, and the reset is recorded.</li>
          <li>Daily work on the shop laptop (PIN unlock, selling, stock) is not affected.</li>
        </ul>
      </Card>
      {adding && <EnrolCard s={s} first={!on} onClose={() => setAdding(false)} onDone={async () => { setAdding(false); await load(); }} />}
      <OrgRequirement s={s} enrolled={on} />
      {removing && <RemoveDialog s={s} st={st} factorId={removing} onClose={() => setRemoving(null)} onDone={async () => { setRemoving(null); await load(); }} />}
    </div>
  );
}

function EnrolCard({ s, first, onClose, onDone }: { s: UserSession; first: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState(first ? "My phone" : "Backup");
  const [en, setEn] = useState<Enrolment | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  // leaving without finishing removes the unverified factor (on unmount only); the setup key is dropped with the component
  const unfinished = useRef<string | null>(null);
  useEffect(() => () => { if (unfinished.current) void cancelEnrolment(s.client, unfinished.current); }, [s]);
  if (!en) return (
    <Card title={first ? "Set up two-factor sign-in" : "Add a backup authenticator"} className="lg:col-span-2">
      <ol className="mb-3 list-decimal pl-5 text-[13px]"><li>Install an authenticator app on your phone (for example Google Authenticator, Microsoft Authenticator or 2FAS).</li>
        <li>Give this authenticator a name, then scan the code that appears.</li><li>Enter the 6-digit code the app shows to finish.</li></ol>
      <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr(null);
        try { const x = await startEnrolment(s.client, name); unfinished.current = x.factorId; setEn(x); } catch (e2) { setErr((e2 as Error).message); } finally { setBusy(false); }
      }}>
        <Field label="Name for this authenticator" error={err}>{(id) => <Input id={id} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />}</Field>
        <Button variant="primary" type="submit" busy={busy} disabled={!name.trim()}>Continue</Button>
        <Button type="button" onClick={onClose}>Cancel</Button>
      </form>
    </Card>
  );
  return (
    <Card title="Scan with your authenticator app" className="lg:col-span-2">
      <div className="grid gap-4 md:grid-cols-[220px_1fr]">
        {/* the QR image is an inline SVG data URL made by the sign-in server; nothing is fetched or cached */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={en.qr} alt="QR code for your authenticator app" className="size-[220px] rounded border border-line bg-white p-2" data-testid="mfa-qr" />
        <div className="flex flex-col gap-3">
          <div>
            <p className="text-[13px] text-muted">Cannot scan? Type this setup key into the app instead (time-based, 6 digits).</p>
            {showKey ? <p className="mt-1 flex flex-wrap items-center gap-2"><code className="rounded bg-surface px-2 py-1 font-mono text-[14px]" data-testid="mfa-secret">{groupKey(en.secret)}</code>
              <Button size="sm" onClick={async () => { await navigator.clipboard.writeText(en.secret).catch(() => undefined); toast.info("Setup key copied."); }}><Copy className="size-3.5" />Copy</Button></p>
              : <Button size="sm" className="mt-1" onClick={() => setShowKey(true)}>Show setup key</Button>}
            <p className="mt-1 text-[12px] text-muted">Keep it private: anyone with this key can make your codes. It is not stored on this computer.</p>
          </div>
          <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => {
            e.preventDefault(); setBusy(true); setErr(null);
            try {
              await verifyCode(s.client, en.factorId, code);
              unfinished.current = null;     // verified: keep the factor
              setEn(null);
              toast.ok("Two-factor sign-in is on.");
              await onDone();
            } catch (e2) { setErr((e2 as Error).message); setCode(""); } finally { setBusy(false); }
          }}>
            <Field label="Code from the app" error={err}>{(id) => <CodeInput id={id} value={code} onChange={setCode} autoFocus />}</Field>
            <Button variant="primary" type="submit" busy={busy} disabled={code.length !== 6}>Verify and turn on</Button>
            <Button type="button" onClick={onClose}>Cancel</Button>
          </form>
        </div>
      </div>
    </Card>
  );
}

function RemoveDialog({ s, st, factorId, onClose, onDone }: { s: UserSession; st: MfaState; factorId: string; onClose: () => void; onDone: () => Promise<void> }) {
  const [withId, setWithId] = useState(factorId);
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = st.factors.length === 1;
  return (
    <Modal open onClose={onClose} title="Remove authenticator" footer={<><Button onClick={onClose}>Keep it</Button>
      <Button variant="danger" busy={busy} disabled={code.length !== 6} onClick={async () => {
        setBusy(true); setErr(null);
        try {
          await verifyCode(s.client, withId, code);       // a fresh code proves the person is present
          await removeFactor(s.client, factorId);
          toast.ok(last ? "Two-factor sign-in is off." : "Authenticator removed.");
          await onDone();
        } catch (e) { setErr((e as Error).message); setCode(""); } finally { setBusy(false); }
      }}>Remove</Button></>}>
      {last && <div className="mb-3"><Notice tone="low">This is your only authenticator: two-factor sign-in will be off. If your organization requires it, administration will stop working for you until you set it up again.</Notice></div>}
      {st.factors.length > 1 && <Field label="Confirm with">{(id) => <Select id={id} value={withId} onChange={(e) => setWithId(e.target.value)}>
        {st.factors.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</Select>}</Field>}
      <Field label="Current code" error={err} className="mt-2">{(id) => <CodeInput id={id} value={code} onChange={setCode} autoFocus />}</Field>
    </Modal>
  );
}

function OrgRequirement({ s, enrolled }: { s: UserSession; enrolled: boolean }) {
  const can = useCan();
  const { device } = useShop();
  const info = useShopInfo();
  const required = !!(info?.org?.settings as { mfa_required?: boolean } | undefined)?.mfa_required;
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<boolean | null>(null);
  const shown = pending ?? required;
  if (!can("org.manage")) return required ? <Card title="Organization rule"><p className="text-[13px]">Your organization requires two-factor sign-in for administration (users, devices, organization settings).</p></Card> : null;
  return (
    <Card title="Organization rule">
      <p className="mb-2 text-[13px]">Require two-factor sign-in for everyone who manages users, devices or the organization. Selling and stock work on the shop laptop are not affected.</p>
      <p className="mb-3" data-testid="org-mfa-required">{shown ? <Badge tone="ok">Required</Badge> : <Badge>Not required</Badge>}</p>
      {!enrolled && !shown && <p className="mb-2 text-[12px] text-muted">Set up your own authenticator first.</p>}
      <Button busy={busy} disabled={!enrolled && !shown} onClick={async () => {
        setBusy(true);
        const { error } = await s.client.rpc("update_org_settings", { p_org: device.organizationId, p_settings: { mfa_required: !shown } });
        setBusy(false);
        if (error) toast.error(friendlyError(error));
        else { setPending(!shown); toast.ok(!shown ? "Two-factor sign-in is now required for administration." : "No longer required."); }
      }}>{shown ? "Stop requiring it" : "Require it"}</Button>
    </Card>
  );
}
