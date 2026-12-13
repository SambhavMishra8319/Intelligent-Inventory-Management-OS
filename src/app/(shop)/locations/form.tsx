"use client";
import { useState } from "react";
import { useShop } from "@/components/app";
import { Button, Field, Input, Modal, Select, toast } from "@/components/ui";
import { useLocations, useRows, type Loc } from "@/modules/data";
import { locationUpsert } from "@/modules/ops";
import { uuidv7 } from "@/lib/ids";
import { parseQty } from "@/lib/money";

/** Add or edit a storage location. Codes are unique among siblings (checked here and on the server). */
export function LocationForm({ open, onClose, current, parentId }: { open: boolean; onClose: () => void; current?: Loc | null; parentId?: string | null }) {
  const { device, commit } = useShop();
  const locs = useLocations();
  const types = useRows("location_types");
  const [code, setCode] = useState(current?.code ?? "");
  const [name, setName] = useState(current?.name ?? "");
  const [parent, setParent] = useState<string>(current ? current.parent_id ?? "" : parentId ?? "");
  const [typeId, setTypeId] = useState(current?.type_id ?? "");
  const [holds, setHolds] = useState(current?.holds_stock ?? true);
  const [capacity, setCapacity] = useState(current?.capacity ? String(current.capacity) : "");
  const [desc, setDesc] = useState(current?.description ?? "");
  const [busy, setBusy] = useState(false);
  const forbidden = current ? new Set(locs.subtree(current.id)) : new Set<string>();
  const siblings = locs.list.filter((l) => !l.archived_at && (l.parent_id ?? "") === parent && l.id !== current?.id);
  const err = !/^[A-Za-z0-9._-]{1,16}$/.test(code) ? "Code: 1-16 letters, digits, dot, dash or underscore." :
    siblings.some((s) => s.code.toLowerCase() === code.toLowerCase()) ? "Another location here already uses this code." :
    !name.trim() ? "Give a name." : capacity && !parseQty(capacity) ? "Capacity must be a number." : null;
  async function save() {
    setBusy(true);
    try {
      const input = locationUpsert(device.shopId, current ?? null, current?.id ?? uuidv7(), { parent_id: parent || null, code: code.trim(), name: name.trim(),
        description: desc.trim() || null, holds_stock: holds, capacity: capacity ? parseQty(capacity) : null, type_id: typeId || null,
        sort_order: current?.sort_order ?? siblings.length });
      if (input) await commit(input);
      toast.ok("Saved on this device.");
      onClose();
    } catch (e) { toast.error(String((e as Error).message ?? e)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onClose={onClose} title={current ? `Edit ${current.code}` : "Add location"}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!!err} onClick={save}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code" hint="Printed on the label, e.g. A1">{(id) => <Input id={id} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} autoFocus />}</Field>
        <Field label="Name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="Rack A, shelf 2…" />}</Field>
        <Field label="Inside">{(id) => <Select id={id} value={parent} onChange={(e) => setParent(e.target.value)}>
          <option value="">Top level (the shop)</option>
          {locs.list.filter((l) => !l.archived_at && l.kind === "storage" && !forbidden.has(l.id)).sort((a, b) => locs.info.get(a.id)!.label.localeCompare(locs.info.get(b.id)!.label))
            .map((l) => <option key={l.id} value={l.id}>{locs.info.get(l.id)!.label} — {l.name}</option>)}
        </Select>}</Field>
        <Field label="Type">{(id) => <Select id={id} value={typeId} onChange={(e) => setTypeId(e.target.value)}><option value="">—</option>
          {(types ?? []).filter((t) => !t.archived_at).sort((a, b) => Number(a.rank) - Number(b.rank)).map((t) => <option key={t.id} value={t.id}>{t.name as string}</option>)}</Select>}</Field>
        <Field label="Capacity (optional)" hint="Units it can hold">{(id) => <Input id={id} value={capacity} onChange={(e) => setCapacity(e.target.value)} inputMode="decimal" />}</Field>
        <label className="flex items-center gap-2 self-end pb-2 text-[13px]"><input type="checkbox" checked={holds} onChange={(e) => setHolds(e.target.checked)} />Stock can be kept here</label>
        <Field label="Description (optional)" className="sm:col-span-2">{(id) => <Input id={id} value={desc} onChange={(e) => setDesc(e.target.value)} />}</Field>
      </div>
      {err && code && <p className="mt-3 text-[13px] text-critical" role="alert">{err}</p>}
    </Modal>
  );
}
