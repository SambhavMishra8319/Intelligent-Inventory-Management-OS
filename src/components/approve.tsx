"use client";
import { useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "./app";
import { Button, Field, Input, Modal, Select } from "./ui";
import { checkPin } from "@/offline/pin";
import type { ShopDB } from "@/offline/db";

/** Permissions and limits of any enrolled user, from synced role data (enrolment snapshot as fallback). */
export async function userGrants(db: ShopDB, userId: string, shopId: string, fallback: string[] = []) {
  const urs = (await db.entity("user_roles").where("user_id").equals(userId).toArray()).filter((u) => !u.shop_id || u.shop_id === shopId);
  const perms = new Set<string>();
  let discount = 0, approval = 0;
  for (const ur of urs) {
    const rps = await db.entity("role_permissions").where("role_id").equals(ur.role_id as string).toArray();
    const codes = rps.map((r) => r.permission_code as string);
    codes.forEach((c) => perms.add(c));
    if (codes.includes("sale.discount")) discount = Math.max(discount, Number(ur.discount_limit_pct ?? 0));
    if (codes.includes("po.approve")) approval = Math.max(approval, Number(ur.approval_limit ?? 0));
  }
  // the enrolment snapshot counts only until this person's records have synced; afterwards no role means no permission (D66)
  const member = await db.entity("memberships").where("user_id").equals(userId).first();
  if (member && member.status !== "active") return { perms: new Set<string>(), discount: 0, approval: 0 };
  if (!urs.length && !member) fallback.forEach((c) => perms.add(c));
  return { perms, discount, approval };
}

/**
 * A second enrolled person approves on this device with their own PIN (Q12). The server re-checks the approver's
 * permission when the operation syncs; this prompt only records who approved.
 */
export function ApproverPrompt({ open, onClose, perm, reason, onApproved, check, canSkip }: {
  open: boolean; onClose: () => void; perm: string; reason: string;
  /** the screen also offers to save without approval, for review after sync */ canSkip?: boolean;
  onApproved: (userId: string) => void; check?: (g: { perms: Set<string>; discount: number; approval: number }) => string | null;
}) {
  const { db, device, actor } = useApp();
  const users = useLiveQuery(() => db!.local_users.toArray(), [db]) ?? [];
  const [who, setWho] = useState("");
  const [pin, setPin] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const others = users.filter((u) => u.userId !== actor?.userId);
  async function approve() {
    setBusy(true); setErr(null);
    try {
      const r = await checkPin(db!, who, pin);
      setPin("");
      if (!r.ok) { setErr(r.reason === "locked" ? "Too many attempts; try later." : "Wrong PIN."); return; }
      const g = await userGrants(db!, who, device!.shopId, r.user.permissions);
      if (!g.perms.has(perm)) { setErr(`${r.user.name} cannot approve this.`); return; }
      const extra = check?.(g);
      if (extra) { setErr(extra); return; }
      onApproved(who);
    } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onClose={onClose} title="Manager approval"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!who || pin.length < 4} onClick={approve}>Approve</Button></>}>
      <p className="mb-3">{reason}</p>
      {others.length === 0 ? <p className="text-muted">No other person is enrolled on this device. A manager must add themselves first (lock screen → Add a person).{canSkip && " You can also save it for review: it will wait in the Sync Centre."}</p> : (
        <div className="flex flex-col gap-3">
          <Field label="Approver">{(id) => <Select id={id} value={who} onChange={(e) => setWho(e.target.value)}><option value="">Choose</option>
            {others.map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}</Select>}</Field>
          <Field label="Approver's PIN" error={err}>{(id) => <Input id={id} type="password" inputMode="numeric" value={pin} maxLength={8}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} />}</Field>
        </div>
      )}
    </Modal>
  );
}
