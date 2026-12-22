"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useNavigate } from "@/components/navigate";
import { ScanLine } from "lucide-react";
import { CameraScanner } from "@/components/pickers";
import { Button, Card, Input, Notice, PageHeader } from "@/components/ui";
import { useCatalog, useLocations } from "@/modules/data";
import { resolveScan } from "@/modules/scan";

/** Resolves a scanned code from local data: a location QR label (URL with ?l=<id>) or a product barcode/SKU. Works offline. */
export default function ScanPage() { return <Suspense><Scan /></Suspense>; }

function Scan() {
  const sp = useSearchParams();
  const navigate = useNavigate();
  const cat = useCatalog();
  const locs = useLocations();
  const [cam, setCam] = useState(false);
  const [code, setCode] = useState("");
  const [miss, setMiss] = useState<string | null>(null);
  function resolve(raw: string) {
    const r = resolveScan(raw, { locationIds: locs.byId, locationCodes: [...locs.info].map(([id, i]) => [id, i.codes] as [string, string[]]), exactCode: cat.exactCode });
    if (r.kind === "location") return navigate(`/locations/view?id=${r.id}`);
    if (r.kind === "product") return navigate(`/products/view?id=${r.productId}`);
    if (r.kind === "unknown_location") return setMiss("This location label is not known on this device (another shop, or not synced yet).");
    setMiss(`Nothing found for “${r.text}”.`);
  }
  const l = sp.get("l");
  useEffect(() => { if (l && !locs.loading) resolve(`https://x/?l=${l}`); }, [l, locs.loading]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="mx-auto max-w-md">
      <PageHeader title="Scan" subtitle="A location label or a product barcode" />
      <Card>
        <Button variant="primary" className="h-12 w-full" onClick={() => setCam(true)}><ScanLine className="size-5" />Scan with camera</Button>
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); resolve(code); }}>
          <Input value={code} onChange={(e) => { setCode(e.target.value); setMiss(null); }} placeholder="…or type / use a USB scanner" autoFocus aria-label="Code" />
          <Button type="submit" disabled={!code.trim()}>Find</Button>
        </form>
        {miss && <div className="mt-3"><Notice tone="low">{miss}</Notice></div>}
      </Card>
      <CameraScanner open={cam} onClose={() => setCam(false)} onCode={(c) => { setCam(false); resolve(c); }} />
    </div>
  );
}
