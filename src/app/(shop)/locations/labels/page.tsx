"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import QRCode from "qrcode";
import { Printer } from "lucide-react";
import { Button, Card, PageHeader, Select } from "@/components/ui";
import { useLocations } from "@/modules/data";

/** QR labels: a URL with the opaque location id, resolved from local data by the Scan screen. Generated offline. */
export default function LabelsPage() { return <Suspense><Labels /></Suspense>; }

function Labels() {
  const sp = useSearchParams();
  const locs = useLocations();
  const [root, setRoot] = useState("");
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  const ids = sp.get("ids")?.split(",") ?? (root ? locs.subtree(root) : locs.list.map((l) => l.id));
  const chosen = ids.map((id) => locs.info.get(id)).filter((i) => i && !i.loc.archived_at && i.loc.kind === "storage");
  const key = chosen.map((c) => c!.loc.id).join(",");
  useEffect(() => {
    let live = true;
    void (async () => {
      const out: Record<string, string> = {};
      for (const c of chosen) out[c!.loc.id] = await QRCode.toString(`${location.origin}/scan?l=${c!.loc.id}`, { type: "svg", margin: 0, errorCorrectionLevel: "M" });
      if (live) setSvgs(out);
    })();
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return (
    <div>
      <div className="print:hidden">
        <PageHeader title="Location labels" subtitle="Print on A4 and stick on racks and shelves. Scanning opens the location, also offline."
          actions={<Button variant="primary" onClick={() => window.print()}><Printer className="size-4" />Print</Button>} />
        {!sp.get("ids") && <Card className="mb-3"><Select value={root} onChange={(e) => setRoot(e.target.value)} aria-label="Labels for" className="max-w-sm">
          <option value="">All locations</option>
          {locs.list.filter((l) => !l.archived_at).map((l) => <option key={l.id} value={l.id}>{locs.info.get(l.id)!.label} and everything inside</option>)}
        </Select></Card>}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 print:grid-cols-3 print:gap-2">
        {chosen.map((c) => (
          <div key={c!.loc.id} className="flex items-center gap-3 rounded border border-line bg-white p-3 text-black break-inside-avoid">
            <div className="size-24 shrink-0" dangerouslySetInnerHTML={{ __html: svgs[c!.loc.id] ?? "" }} />
            <div className="min-w-0"><p className="font-mono text-[15px] font-semibold">{c!.label}</p><p className="truncate text-[12px]">{c!.names.join(" › ")}</p></div>
          </div>
        ))}
      </div>
    </div>
  );
}
