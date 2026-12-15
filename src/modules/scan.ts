/**
 * What a scanned or typed code means, from data already on the device (works offline).
 * Order: a location QR label (any URL carrying ?l=<location id>; the host is ignored, so labels printed from another
 * address still open in the app), then an exact product barcode or SKU (case and surrounding spaces ignored), then a
 * location code path such as "R1/S2", "R1 · S2" or "r1 s2".
 */
export type ScanResult =
  | { kind: "location"; id: string }
  | { kind: "product"; productId: string; variantId: string }
  | { kind: "unknown_location"; id: string }
  | { kind: "none"; text: string };

export interface ScanData {
  locationIds: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  /** id → code chain from the root, e.g. ["R1", "S2"] */
  locationCodes: Iterable<[string, string[]]>;
  exactCode: (code: string) => { product: { id: string }; variant: { id: string } } | undefined;
}

const normPath = (s: string) => s.trim().toLowerCase().replace(/\s*[·/>]\s*|\s+/g, "/");

export function resolveScan(raw: string, d: ScanData): ScanResult {
  const text = raw.trim();
  if (!text) return { kind: "none", text };
  let locId: string | null = null;
  try { locId = new URL(text).searchParams.get("l"); } catch { /* not a URL */ }
  if (locId) return d.locationIds.has(locId) ? { kind: "location", id: locId } : { kind: "unknown_location", id: locId };
  const it = d.exactCode(text);
  if (it) return { kind: "product", productId: it.product.id, variantId: it.variant.id };
  const want = normPath(text);
  for (const [id, codes] of d.locationCodes) if (codes.join("/").toLowerCase() === want) return { kind: "location", id };
  return { kind: "none", text };
}
