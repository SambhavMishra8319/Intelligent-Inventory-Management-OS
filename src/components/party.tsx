"use client";
import { useState } from "react";
import { useCan, useShop } from "./app";
import { Button, Field, Input, Modal, Textarea, toast } from "./ui";
import { upsertEntity } from "@/modules/ops";
import { uuidv7 } from "@/lib/ids";
import { fromUnits, parseMoney, toUnits } from "@/lib/money";
import type { Row } from "@/offline/db";

/** Supplier or customer form (field-level merge on edit). */
export function PartyForm({ kind, current, open, onClose, onSaved }: { kind: "supplier" | "customer"; current?: Row | null; open: boolean; onClose: () => void; onSaved?: (id: string) => void }) {
  const { commit } = useShop();
  const can = useCan();
  const s = (k: string) => (current?.[k] as string | null) ?? "";
  const [f, setF] = useState({ name: s("name"), contact_name: s("contact_name"), phone: s("phone"), email: s("email"), address: s("address"), gstin: s("gstin"), notes: s("notes"),
    lead_time_days: current?.lead_time_days !== undefined ? String(current.lead_time_days) : "7", credit_limit: current?.credit_limit !== undefined ? fromUnits(toUnits(String(current.credit_limit))) : "0.00" });
  const [busy, setBusy] = useState(false);
  const err = !f.name.trim() ? "Name is required." : f.phone && !/^[0-9+ -]{6,20}$/.test(f.phone) ? "Phone: 6-20 digits." :
    f.gstin && !/^[0-9]{2}[A-Z0-9]{13}$/.test(f.gstin) ? "GSTIN must be 15 characters (2 digits then letters/digits)." :
    kind === "supplier" && !/^\d{1,3}$/.test(f.lead_time_days) ? "Lead time: whole days." : kind === "customer" && parseMoney(f.credit_limit) === null ? "Credit limit must be an amount." : null;
  async function save() {
    setBusy(true);
    try {
      const id = (current?.id as string) ?? uuidv7();
      const base = { name: f.name.trim(), phone: f.phone.trim() || null, email: f.email.trim() || null, address: f.address.trim() || null, gstin: f.gstin.trim() || null, notes: f.notes.trim() || null };
      const next: Record<string, unknown> = kind === "supplier" ? { ...base, contact_name: f.contact_name.trim() || null, lead_time_days: Number(f.lead_time_days) }
        : { ...base, ...(can("finance.view") ? { credit_limit: parseMoney(f.credit_limit) } : {}) };
      const cur = current ? { ...current, ...(kind === "customer" && current.credit_limit !== undefined ? { credit_limit: fromUnits(toUnits(String(current.credit_limit))) } : {}) } : null;
      const input = upsertEntity(`${kind}.upsert`, kind === "supplier" ? "suppliers" : "customers", cur, id, next, `${current ? "Edit" : "Add"} ${kind} ${f.name}`, { archived_at: null });
      if (input) await commit(input);
      toast.ok("Saved on this device.");
      onSaved?.(id);
      onClose();
    } catch (e) { toast.error(String((e as Error).message ?? e)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onClose={onClose} title={`${current ? "Edit" : "Add"} ${kind}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!!err} onClick={save}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" className="sm:col-span-2">{(i) => <Input id={i} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />}</Field>
        {kind === "supplier" && <Field label="Contact person">{(i) => <Input id={i} value={f.contact_name} onChange={(e) => setF({ ...f, contact_name: e.target.value })} />}</Field>}
        <Field label="Phone">{(i) => <Input id={i} value={f.phone} inputMode="tel" onChange={(e) => setF({ ...f, phone: e.target.value })} />}</Field>
        <Field label="Email">{(i) => <Input id={i} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />}</Field>
        <Field label="GSTIN (optional)">{(i) => <Input id={i} value={f.gstin} onChange={(e) => setF({ ...f, gstin: e.target.value.toUpperCase() })} />}</Field>
        {kind === "supplier" && <Field label="Delivery lead time (days)">{(i) => <Input id={i} value={f.lead_time_days} inputMode="numeric" onChange={(e) => setF({ ...f, lead_time_days: e.target.value })} />}</Field>}
        {kind === "customer" && <Field label="Credit limit (₹)" hint={can("finance.view") ? "0 = no credit" : "Set by a manager"}>{(i) => <Input id={i} value={f.credit_limit} disabled={!can("finance.view")} inputMode="decimal" onChange={(e) => setF({ ...f, credit_limit: e.target.value })} />}</Field>}
        <Field label="Address" className="sm:col-span-2">{(i) => <Textarea id={i} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />}</Field>
        <Field label="Notes" className="sm:col-span-2">{(i) => <Input id={i} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />}</Field>
      </div>
      {err && f.name && <p className="mt-3 text-[13px] text-critical" role="alert">{err}</p>}
    </Modal>
  );
}
