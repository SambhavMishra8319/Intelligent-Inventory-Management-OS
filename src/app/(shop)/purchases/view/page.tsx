"use client";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, PackageCheck, XCircle } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { ApproverPrompt } from "@/components/approve";
import { Badge, Button, Card, ConfirmButton, LinkButton, Loading, Notice, PageHeader, Table, toast } from "@/components/ui";
import { useCatalog, useRow, useRows } from "@/modules/data";
import { useCosts } from "@/modules/costs";
import { poApprove, poCancel } from "@/modules/ops";
import { formatINR, formatQty, fromUnits, toUnits } from "@/lib/money";

export default function OrderView() { return <Suspense><View /></Suspense>; }

function View() {
  const id = useSearchParams().get("id") ?? "";
  const can = useCan();
  const { commit } = useShop();
  const po = useRow("purchase_orders", id);
  const items = (useRows("purchase_order_items") ?? []).filter((i) => i.po_id === id);
  const supplier = useRow("suppliers", po?.supplier_id as string);
  const cat = useCatalog();
  const prices = useCosts<{ id: string; unit_cost: string }>("purchase_order_item_costs");
  const [ask, setAsk] = useState(false);
  if (po === undefined) return <Loading />;
  if (!po) return <Notice tone="critical" title="Order not found" />;
  const price = (iid: string) => prices?.find((p) => p.id === iid)?.unit_cost;
  const value = prices ? fromUnits(items.reduce((t, i) => t + (price(i.id) ? toUnits(price(i.id)!) * toUnits(String(i.qty_ordered)) / 10000n : 0n), 0n)) : null;
  const approve = async (approver: string | null) => { await commit(poApprove(po, approver)); toast.ok("Saved on this device."); };
  const status = po.status as string;
  return (
    <div>
      <PageHeader title={`Order ${po.po_no}`} subtitle={<span className="flex gap-2"><span>{supplier?.name as string}</span><Badge>{status.replace("_", " ")}</Badge>
        {po.expected_date ? <span>expected {String(po.expected_date)}</span> : null}</span>}
        actions={<>
          {status === "draft" && can("po.create") && <Button variant="primary" onClick={() => (can("po.approve") ? approve(null) : setAsk(true))}><CheckCircle2 className="size-4" />Approve</Button>}
          {(status === "approved" || status === "partially_received") && can("po.create") && <LinkButton variant="primary" href={`/purchases/receive?po=${id}`}><PackageCheck className="size-4" />Receive goods</LinkButton>}
          {["draft", "approved", "partially_received"].includes(status) && can("po.approve") &&
            <ConfirmButton needReason confirm={status === "partially_received" ? "Close this order? Items not yet received will not be expected any more." : "Cancel this order?"}
              onConfirm={async (r) => { await commit(poCancel(po, r)); toast.ok("Saved on this device."); }}><XCircle className="size-4" />{status === "partially_received" ? "Close" : "Cancel"}</ConfirmButton>}
        </>} />
      {po.notes ? <p className="mb-3 text-muted">{po.notes as string}</p> : null}
      <Card pad={false}>
        <Table head={["Product", "Ordered", "Received", ...(prices ? ["Price", "Value"] : [])]}>
          {items.map((i) => { const p = price(i.id); return (
            <tr key={i.id}><td>{cat.byVariant.get(i.variant_id as string)?.label}</td><td className="num">{formatQty(String(i.qty_ordered))}</td>
              <td className="num">{formatQty(String(i.qty_received))} {toUnits(String(i.qty_received)) >= toUnits(String(i.qty_ordered)) && <Badge tone="ok">done</Badge>}</td>
              {prices && <><td className="num">{p ? formatINR(p) : "—"}</td><td className="num">{p ? formatINR(fromUnits(toUnits(p) * toUnits(String(i.qty_ordered)) / 10000n)) : ""}</td></>}</tr>); })}
        </Table>
        {value && <p className="border-t border-line px-3 py-2 text-right font-medium">Order value {formatINR(value)}</p>}
      </Card>
      <ApproverPrompt open={ask} onClose={() => setAsk(false)} perm="po.approve" reason="A manager approves purchase orders."
        check={(g) => value && Number(value) > g.approval ? `Order value is above this approver's limit (${formatINR(String(g.approval))}).` : null}
        onApproved={(u) => { setAsk(false); void approve(u); }} />
    </div>
  );
}
