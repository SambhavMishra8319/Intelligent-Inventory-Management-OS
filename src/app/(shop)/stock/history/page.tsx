"use client";
import { useLiveQuery } from "dexie-react-hooks";
import { useApp } from "@/components/app";
import { Badge, Card, Empty, PageHeader, Table } from "@/components/ui";
import { useProfiles } from "@/modules/data";

const LABEL: Record<string, string> = { stock_in: "Stock in", opening: "Opening stock", stock_out: "Stock out", write_off: "Write-off", transfer: "Move", adjustment: "Adjustment",
  condition: "Condition change", count: "Count", receipt: "Goods receipt", purchase_return: "Return to supplier", sale: "Sale", sale_return: "Customer return",
  discrepancy: "Discrepancy resolution" };

/** Recent stock documents on this device. Full item history (the ledger) is an online report (Reports → Item history). */
export default function HistoryPage() {
  const { db } = useApp();
  const people = useProfiles();
  const docs = useLiveQuery(async () => {
    const synced = (await db!.entity("stock_documents").orderBy("occurred_at").reverse().limit(300).toArray());
    const pending = (await db!.outbox.where("status").anyOf("pending", "syncing", "failed").toArray())
      .filter((o) => o.type.startsWith("stock.") || o.type === "purchase.receive" || o.type === "sale.complete");
    return { synced, pending };
  }, [db]);
  return (
    <div>
      <PageHeader title="Stock history" subtitle="Recent movements. For the full ledger of one product, use Reports → Item history (online)." />
      {docs?.pending.length ? <Card className="mb-3" title="Not yet synced"><ul className="divide-y divide-line">{docs.pending.map((o) =>
        <li key={o.opId} className="flex justify-between py-1.5"><span>{o.summary}</span><Badge tone={o.status === "failed" ? "critical" : "info"}>{o.status}</Badge></li>)}</ul></Card> : null}
      <Card pad={false}>
        <Table head={["When", "Type", "Reference", "Reason", "By"]} empty={!docs?.synced.length && <Empty title="No movements synced yet" />}>
          {docs?.synced.map((d) => (
            <tr key={d.id}>
              <td>{new Date(d.occurred_at as string).toLocaleString("en-IN")}</td>
              <td>{LABEL[d.type as string] ?? (d.type as string)}{d.reason_code ? ` (${d.reason_code as string})` : ""}</td>
              <td>{(d.reference as string) ?? ""}</td>
              <td className="text-muted">{(d.reason as string) ?? ""}</td>
              <td>{people.get(d.created_by as string) ?? ""}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}
