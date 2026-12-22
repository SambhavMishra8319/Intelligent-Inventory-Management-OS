"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Button, Card, Loading, Notice, PageHeader, Table, toast } from "@/components/ui";
import { friendlyError, type UserSession } from "@/lib/supabase/browser";

interface Role { id: string; code: string; name: string }
interface Perm { code: string; description: string }
const ORDER = ["owner", "admin", "manager", "inventory", "sales"];
const rank = (r: Role) => (ORDER.indexOf(r.code) + 1) || 99;

/** What each role may do. The server enforces it on every operation; devices follow after their next sync. */
export default function RolesPage() {
  const can = useCan();
  if (!can("org.manage")) return <Notice tone="critical">Only the Owner changes what roles may do.</Notice>;
  return <div><PageHeader title="Role permissions" subtitle="Tick what each role may do. The Owner role always has everything." />
    <OnlineGate purpose="Role management">{(s) => <Roles s={s} />}</OnlineGate></div>;
}

function Roles({ s }: { s: UserSession }) {
  const { device, runSync } = useShop();
  const org = device.organizationId;
  const [data, setData] = useState<{ roles: Role[]; perms: Perm[]; has: Map<string, Set<string>> } | null>(null);
  const [draft, setDraft] = useState<Map<string, Set<string>>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [r, p, rp] = await Promise.all([s.client.from("roles").select("id,code,name").eq("organization_id", org),
      s.client.from("permissions").select("code,description").order("code"),
      s.client.from("role_permissions").select("role_id,permission_code").eq("organization_id", org)]);
    const e = r.error ?? p.error ?? rp.error;
    if (e) { setErr(friendlyError(e)); return; }
    const has = new Map<string, Set<string>>((r.data as Role[]).map((x) => [x.id, new Set<string>()]));
    for (const x of rp.data as { role_id: string; permission_code: string }[]) has.get(x.role_id)?.add(x.permission_code);
    setData({ roles: (r.data as Role[]).sort((a, b) => rank(a) - rank(b)), perms: p.data as Perm[], has });
    setDraft(new Map());
  }, [s, org]);
  useEffect(() => { void load(); }, [load]);
  const changed = useMemo(() => [...draft].filter(([id, set]) => {
    const now = data?.has.get(id) ?? new Set<string>();
    return now.size !== set.size || [...set].some((c) => !now.has(c));
  }), [draft, data]);
  if (err) return <Notice tone="critical">{err}</Notice>;
  if (!data) return <Loading />;
  const of = (id: string) => draft.get(id) ?? data.has.get(id)!;
  const toggle = (id: string, code: string) => { const n = new Set(of(id)); if (n.has(code)) n.delete(code); else n.add(code); setDraft(new Map(draft).set(id, n)); };
  return (
    <>
      <Card pad={false}>
        <Table all head={["May do", ...data.roles.map((r) => r.name)]}>
          {data.perms.map((p) => <tr key={p.code}><td>{p.description}</td>
            {data.roles.map((r) => <td key={r.id}><input type="checkbox" className="size-4" aria-label={`${r.name}: ${p.description}`} checked={of(r.id).has(p.code)}
              disabled={r.code === "owner" || busy} onChange={() => toggle(r.id, p.code)} /></td>)}</tr>)}
        </Table>
      </Card>
      <div className="mt-3 flex items-center justify-end gap-3">
        <span className="mr-auto text-[13px] text-muted">People on other devices get the change after their next sync. The change is recorded with your name.</span>
        {changed.length > 0 && <Button disabled={busy} onClick={() => setDraft(new Map())}>Undo</Button>}
        <Button variant="primary" busy={busy} disabled={!changed.length} onClick={async () => {
          setBusy(true);
          for (const [id, set] of changed) {
            const { error } = await s.client.rpc("set_role_permissions", { p_role: id, p_codes: [...set] });
            if (error) { toast.error(friendlyError(error)); setBusy(false); void load(); return; }
          }
          toast.ok("Role permissions saved."); setBusy(false); void load(); void runSync("roles");
        }}>Save changes</Button>
      </div>
    </>
  );
}
