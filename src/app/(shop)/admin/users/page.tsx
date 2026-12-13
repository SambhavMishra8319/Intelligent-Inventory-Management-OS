"use client";
import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Badge, Button, Card, ConfirmButton, Field, Input, Loading, Modal, Notice, PageHeader, Select, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Member { id: string; user_id: string; status: string }
interface Role { id: string; code: string; name: string; is_system: boolean }
interface UserRole { id: string; user_id: string; role_id: string; shop_id: string | null; discount_limit_pct: string; approval_limit: string }

export default function UsersPage() {
  const can = useCan();
  if (!can("users.manage")) return <Notice tone="critical">You do not have permission to manage users.</Notice>;
  return <div><PageHeader title="Users and roles" /><OnlineGate purpose="User management">{(s) => <Users s={s} />}</OnlineGate></div>;
}

function Users({ s }: { s: UserSession }) {
  const { device } = useShop();
  const org = device.organizationId;
  const [data, setData] = useState<{ members: Member[]; profiles: Map<string, { full_name: string; email: string }>; roles: Role[]; urs: UserRole[];
    mfa: Map<string, boolean> | null; mfaErr: string | null } | null>(null);
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [add, setAdd] = useState(false);
  const load = useCallback(async () => {
    const [m, p, r, ur] = await Promise.all([s.client.from("memberships").select("id,user_id,status").eq("organization_id", org),
      s.client.from("profiles").select("id,full_name,email"), s.client.from("roles").select("id,code,name,is_system").eq("organization_id", org),
      s.client.from("user_roles").select("id,user_id,role_id,shop_id,discount_limit_pct,approval_limit").eq("organization_id", org)]);
    const e = m.error ?? p.error ?? r.error ?? ur.error;
    if (e) { setErr(friendlyError(e)); return; }
    const mf = await s.client.rpc("member_mfa_status", { p_org: org });
    setData({ members: m.data as Member[], profiles: new Map((p.data ?? []).map((x) => [x.id, x])), roles: r.data as Role[], urs: ur.data as UserRole[],
      mfa: mf.error ? null : new Map((mf.data as { user_id: string; enrolled: boolean }[]).map((x) => [x.user_id, x.enrolled])),
      mfaErr: mf.error ? friendlyError(mf.error) : null });
  }, [s, org]);
  useEffect(() => { void load(); }, [load]);
  const rpc = async (fn: string, args: Record<string, unknown>, ok: string) => {
    const { error } = await s.client.rpc(fn, args);
    if (error) toast.error(friendlyError(error)); else { toast.ok(ok); void load(); }
  };
  if (err) return <Notice tone="critical">{err}</Notice>;
  if (!data) return <Loading />;
  return (
    <>
      <div className="mb-3 flex justify-end"><Button variant="primary" onClick={() => setAdd(true)}><Plus className="size-4" />Add staff member</Button></div>
      <Card pad={false}>
        {data.mfaErr && <div className="p-3"><Notice tone="low">{data.mfaErr}</Notice></div>}
        <Table head={["Person", "Status", "Two-factor", "Roles", ""]}>
          {data.members.map((m) => {
            const p = data.profiles.get(m.user_id);
            const mine = data.urs.filter((u) => u.user_id === m.user_id);
            return (
              <tr key={m.id}>
                <td><p className="font-medium">{p?.full_name}</p><p className="text-[12px] text-muted">{p?.email}</p></td>
                <td><Badge tone={m.status === "active" ? "ok" : "critical"}>{m.status}</Badge></td>
                <td data-testid="member-mfa">{data.mfa?.get(m.user_id) ? <><Badge tone="ok">on</Badge>{m.user_id !== s.userId &&
                  <button className="ml-2 text-[13px] text-critical hover:underline" onClick={() => setResetFor(m.user_id)}>reset</button>}</> : <Badge>off</Badge>}</td>
                <td><ul className="flex flex-col gap-1">{mine.map((u) => <li key={u.id} className="flex flex-wrap items-center gap-2 text-[13px]">
                  <Badge tone="info">{data.roles.find((r) => r.id === u.role_id)?.name}</Badge>
                  <span className="text-muted">discount ≤ {u.discount_limit_pct}% · approves ≤ ₹{u.approval_limit}{u.shop_id ? " · this shop only" : ""}</span>
                  <RoleLimits u={u} onSave={(d, a) => rpc("set_user_role", { p_org: org, p_user: m.user_id, p_role_id: u.role_id, p_shop: u.shop_id, p_discount_limit: d, p_approval_limit: a }, "Limits saved.")} />
                  <button className="text-critical hover:underline" onClick={() => rpc("remove_user_role", { p_user_role: u.id }, "Role removed.")}>remove</button></li>)}</ul>
                  <AddRole roles={data.roles} onAdd={(roleId) => rpc("set_user_role", { p_org: org, p_user: m.user_id, p_role_id: roleId, p_shop: null }, "Role added.")} /></td>
                <td className="text-right">{m.user_id !== s.userId && (m.status === "active"
                  ? <ConfirmButton confirm={`Disable ${p?.full_name}? They can no longer sign in to this business; their offline work is held for review.`} onConfirm={() => rpc("set_member_status", { p_org: org, p_user: m.user_id, p_status: "disabled" }, "Disabled.")}>Disable</ConfirmButton>
                  : <Button size="sm" onClick={() => rpc("set_member_status", { p_org: org, p_user: m.user_id, p_status: "active" }, "Enabled.")}>Enable</Button>)}</td>
              </tr>
            );
          })}
        </Table>
      </Card>
      {resetFor && <ResetMfa s={s} org={org} name={data.profiles.get(resetFor)?.full_name ?? ""} userId={resetFor} onClose={() => setResetFor(null)} onDone={load} />}
      {add && <AddStaff s={s} roles={data.roles} onClose={() => setAdd(false)} onDone={load} />}
    </>
  );
}

function RoleLimits({ u, onSave }: { u: UserRole; onSave: (d: string, a: string) => void }) {
  const [open, setOpen] = useState(false); const [d, setD] = useState(u.discount_limit_pct); const [a, setA] = useState(u.approval_limit);
  return <>
    <button className="text-primary hover:underline" onClick={() => setOpen(true)}>limits</button>
    <Modal open={open} onClose={() => setOpen(false)} title="Limits" footer={<><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" onClick={() => { onSave(d, a); setOpen(false); }}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Maximum discount (%)">{(i) => <Input id={i} value={d} onChange={(e) => setD(e.target.value)} inputMode="decimal" />}</Field>
        <Field label="Approval limit (₹)" hint="Highest purchase order value they may approve">{(i) => <Input id={i} value={a} onChange={(e) => setA(e.target.value)} inputMode="decimal" />}</Field>
      </div>
    </Modal></>;
}

function AddRole({ roles, onAdd }: { roles: Role[]; onAdd: (id: string) => void }) {
  const [v, setV] = useState("");
  return <div className="mt-1 flex gap-1"><Select aria-label="Add role" className="h-8 w-40" value={v} onChange={(e) => setV(e.target.value)}><option value="">+ role</option>
    {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</Select>{v && <Button size="sm" onClick={() => { onAdd(v); setV(""); }}>Add</Button>}</div>;
}

function AddStaff({ s, roles, onClose, onDone }: { s: UserSession; roles: Role[]; onClose: () => void; onDone: () => void }) {
  const { device } = useShop();
  const [f, setF] = useState({ email: "", fullName: "", password: "", roleId: roles.find((r) => r.code === "sales")?.id ?? "" });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  return (
    <Modal open onClose={onClose} title="Add staff member" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!f.email || !f.roleId} onClick={async () => {
      setBusy(true); setErr(null);
      try {
        const token = (await s.client.auth.getSession()).data.session?.access_token;
        const res = await fetch("/api/admin/users", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ orgId: device.organizationId, email: f.email, fullName: f.fullName, password: f.password, roleId: f.roleId }) });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error);
        toast.ok(j.created ? "Account created. Give them the temporary password; they enrol on the device with it." : "Existing account added.");
        onDone(); onClose();
      } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
    }}>Add</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Email">{(i) => <Input id={i} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />}</Field>
        <Field label="Full name">{(i) => <Input id={i} value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} />}</Field>
        <Field label="Temporary password" hint="At least 10 characters; for a new account only">{(i) => <Input id={i} type="text" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="off" />}</Field>
        <Field label="Role">{(i) => <Select id={i} value={f.roleId} onChange={(e) => setF({ ...f, roleId: e.target.value })}>{roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</Select>}</Field>
      </div>
      {err && <p className="mt-3 text-[13px] text-critical">{err}</p>}
    </Modal>
  );
}

/** Lost phone: removes another person's authenticators after the database authorizes and records it (D39). */
function ResetMfa({ s, org, userId, name, onClose, onDone }: { s: UserSession; org: string; userId: string; name: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal open onClose={onClose} title={`Reset two-factor sign-in for ${name}`} footer={<><Button onClick={onClose}>Cancel</Button>
      <Button variant="danger" busy={busy} disabled={!reason.trim()} onClick={async () => {
        setBusy(true); setErr(null);
        try {
          const token = (await s.client.auth.getSession()).data.session?.access_token;
          const res = await fetch("/api/admin/mfa-reset", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify({ orgId: org, userId, reason }) });
          const j = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(j.error ?? "Reset failed");
          toast.ok(`Reset. ${name} can set up two-factor sign-in again.`); onClose(); onDone();
        } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
      }}>Reset</Button></>}>
      <p className="mb-3 text-[13px]">Use this only when {name} has lost every authenticator. Confirm who they are first (in person or by a known phone number). Their authenticators are removed and the reset is recorded with your name and reason.</p>
      <Field label="Reason" error={err}>{(id) => <Input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} autoFocus />}</Field>
    </Modal>
  );
}
