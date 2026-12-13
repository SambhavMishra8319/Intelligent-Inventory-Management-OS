"use client";
import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { useCan } from "@/components/app";
import { PartyForm } from "@/components/party";
import { Button, Card, Empty, Input, LinkButton, PageHeader, Table } from "@/components/ui";
import { useCustomerDues, useRows } from "@/modules/data";
import { formatINR, toUnits } from "@/lib/money";

export default function CustomersPage() {
  const can = useCan();
  const rows = useRows("customers");
  const dues = useCustomerDues();
  const [q, setQ] = useState("");
  const [add, setAdd] = useState(false);
  const [onlyDue, setOnlyDue] = useState(false);
  const s = q.toLowerCase();
  const list = (rows ?? []).filter((c) => !c.archived_at && (String(c.name).toLowerCase().includes(s) || String(c.phone ?? "").includes(s))
    && (!onlyDue || toUnits(dues.get(c.id) ?? "0") > 0n)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return (
    <div>
      <PageHeader title="Customers" actions={<>{can("customer.edit") && <Button variant="primary" onClick={() => setAdd(true)}><Plus className="size-4" />Add customer</Button>}
        <LinkButton href="/suppliers">Suppliers</LinkButton></>} />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-3 border-b border-line p-3"><Input placeholder="Search name or phone" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search customers" />
          <label className="flex items-center gap-1.5 text-[13px]"><input type="checkbox" checked={onlyDue} onChange={(e) => setOnlyDue(e.target.checked)} />Only with dues</label></div>
        <Table head={["Name", "Phone", "Due", "Credit limit"]} empty={!list.length && <Empty title="No customers" />}>
          {list.map((c) => <tr key={c.id}><td><Link className="font-medium hover:underline" href={`/customers/view?id=${c.id}`}>{c.name as string}</Link></td>
            <td>{c.phone as string}</td><td className="num">{toUnits(dues.get(c.id) ?? "0") !== 0n ? formatINR(dues.get(c.id)!) : ""}</td><td className="num">{formatINR(c.credit_limit as string)}</td></tr>)}
        </Table>
      </Card>
      {add && <PartyForm kind="customer" open onClose={() => setAdd(false)} />}
    </div>
  );
}
