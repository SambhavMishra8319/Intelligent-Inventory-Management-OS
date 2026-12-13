"use client";
import { useState } from "react";
import Link from "next/link";
import { PackageCheck, Plus, Undo2 } from "lucide-react";
import { useCan } from "@/components/app";
import { Badge, Card, Empty, LinkButton, PageHeader, Table, Tabs } from "@/components/ui";
import { useRows } from "@/modules/data";

const TONE: Record<string, "neutral" | "info" | "ok" | "low" | "critical"> = { draft: "neutral", approved: "info", partially_received: "low", received: "ok", cancelled: "critical", closed: "neutral" };

export default function PurchasesPage() {
  const can = useCan();
  const pos = useRows("purchase_orders");
  const items = useRows("purchase_order_items");
  const suppliers = useRows("suppliers");
  const receipts = useRows("goods_receipts");
  const [tab, setTab] = useState<"open" | "all" | "receipts">("open");
  const name = (id: unknown) => suppliers?.find((s) => s.id === id)?.name as string;
  const list = (pos ?? []).filter((p) => tab === "all" || ["draft", "approved", "partially_received"].includes(p.status as string))
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  return (
    <div>
      <PageHeader title="Purchases" actions={<>
        {can("po.create") && <LinkButton href="/purchases/edit" variant="primary"><Plus className="size-4" />New order</LinkButton>}
        {can("po.create") && <LinkButton href="/purchases/receive"><PackageCheck className="size-4" />Receive without order</LinkButton>}
        {can("po.create") && <LinkButton href="/purchases/receive?return=1"><Undo2 className="size-4" />Return to supplier</LinkButton>}
        <LinkButton href="/suppliers">Suppliers</LinkButton></>} />
      <Tabs value={tab} onChange={setTab} items={[{ value: "open", label: "Open orders" }, { value: "all", label: "All orders" }, { value: "receipts", label: "Goods received" }]} />
      <Card pad={false}>
        {tab === "receipts" ? (
          <Table head={["Date", "Supplier", "Order", "Reference"]} empty={!receipts?.length && <Empty title="Nothing received yet" />}>
            {(receipts ?? []).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at))).map((r) => <tr key={r.id}>
              <td>{new Date(r.occurred_at as string).toLocaleDateString("en-IN")}</td><td>{name(r.supplier_id)}</td>
              <td>{r.po_id ? <Link className="hover:underline" href={`/purchases/view?id=${r.po_id}`}>{pos?.find((p) => p.id === r.po_id)?.po_no as string}</Link> : "—"}</td>
              <td>{r.reference as string}</td></tr>)}
          </Table>
        ) : (
          <Table head={["Order", "Supplier", "Date", "Expected", "Lines", "Status"]} empty={!list.length && <Empty title="No orders" />}>
            {list.map((p) => <tr key={p.id}><td><Link className="font-medium hover:underline" href={`/purchases/view?id=${p.id}`}>{p.po_no as string}</Link></td>
              <td>{name(p.supplier_id)}</td><td>{new Date(p.occurred_at as string).toLocaleDateString("en-IN")}</td><td>{(p.expected_date as string) ?? ""}</td>
              <td className="num">{(items ?? []).filter((i) => i.po_id === p.id).length}</td>
              <td><Badge tone={TONE[p.status as string]}>{String(p.status).replace("_", " ")}</Badge></td></tr>)}
          </Table>
        )}
      </Card>
    </div>
  );
}
