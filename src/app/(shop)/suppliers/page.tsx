"use client";
import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { useCan } from "@/components/app";
import { PartyForm } from "@/components/party";
import { Button, Card, Empty, Input, PageHeader, Table } from "@/components/ui";
import { useRows } from "@/modules/data";

export default function SuppliersPage() {
  const can = useCan();
  const rows = useRows("suppliers");
  const [q, setQ] = useState("");
  const [add, setAdd] = useState(false);
  const list = (rows ?? []).filter((s) => !s.archived_at && String(s.name).toLowerCase().includes(q.toLowerCase())).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return (
    <div>
      <PageHeader title="Suppliers" actions={can("supplier.edit") && <Button variant="primary" onClick={() => setAdd(true)}><Plus className="size-4" />Add supplier</Button>} />
      <Card pad={false}>
        <div className="border-b border-line p-3"><Input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search suppliers" /></div>
        <Table head={["Name", "Contact", "Phone", "Lead time"]} empty={!list.length && <Empty title="No suppliers yet" />}>
          {list.map((s) => <tr key={s.id}><td><Link className="font-medium hover:underline" href={`/suppliers/view?id=${s.id}`}>{s.name as string}</Link></td>
            <td>{s.contact_name as string}</td><td>{s.phone as string}</td><td>{String(s.lead_time_days)} days</td></tr>)}
        </Table>
      </Card>
      {add && <PartyForm kind="supplier" open onClose={() => setAdd(false)} />}
    </div>
  );
}
