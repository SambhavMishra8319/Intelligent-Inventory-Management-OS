import { describe, expect, it } from "vitest";
import { resolveScan, type ScanData } from "@/modules/scan";

const L1 = "0190a000-0000-7000-8000-000000000001", L2 = "0190a000-0000-7000-8000-000000000002";
const products: Record<string, { product: { id: string }; variant: { id: string } }> = {
  "8901234567890": { product: { id: "p1" }, variant: { id: "v1" } },
  "cup-01": { product: { id: "p2" }, variant: { id: "v2" } },
};
const data: ScanData = {
  locationIds: new Set([L1, L2]),
  locationCodes: [[L1, ["R1"]], [L2, ["R1", "S2"]]],
  exactCode: (c) => products[c.trim().toLowerCase()],
};

describe("scan resolution (offline, from device data)", () => {
  it("a location QR label opens the location, whatever address the label was printed from", () => {
    expect(resolveScan(`https://shop.example.in/scan?l=${L2}`, data)).toEqual({ kind: "location", id: L2 });
    expect(resolveScan(`http://localhost:3000/scan?l=${L1}`, data)).toEqual({ kind: "location", id: L1 });
    expect(resolveScan(`  https://x/scan?l=${L1}\n`, data)).toEqual({ kind: "location", id: L1 });
  });

  it("a label of a location not on this device is reported, not guessed", () => {
    expect(resolveScan("https://shop.example.in/scan?l=0190a000-0000-7000-8000-0000000000ff", data))
      .toEqual({ kind: "unknown_location", id: "0190a000-0000-7000-8000-0000000000ff" });
  });

  it("a product barcode or SKU opens the product: exact match, case and spaces ignored", () => {
    expect(resolveScan("8901234567890", data)).toEqual({ kind: "product", productId: "p1", variantId: "v1" });
    expect(resolveScan(" CUP-01 ", data)).toEqual({ kind: "product", productId: "p2", variantId: "v2" });
    expect(resolveScan("890123456789", data)).toEqual({ kind: "none", text: "890123456789" });   // no partial matches
  });

  it("a typed location code path opens the location", () => {
    for (const t of ["R1/S2", "r1 · s2", "R1 S2", "R1 / S2", "R1>S2"]) expect(resolveScan(t, data)).toEqual({ kind: "location", id: L2 });
    expect(resolveScan("r1", data)).toEqual({ kind: "location", id: L1 });
  });

  it("a product code wins over a location code of the same text; unknown text and blanks find nothing", () => {
    const clash: ScanData = { ...data, locationCodes: [[L1, ["CUP-01"]]] };
    expect(resolveScan("cup-01", clash).kind).toBe("product");
    expect(resolveScan("nothing-here", data)).toEqual({ kind: "none", text: "nothing-here" });
    expect(resolveScan("   ", data)).toEqual({ kind: "none", text: "" });
    expect(resolveScan("https://shop.example.in/products", data)).toEqual({ kind: "none", text: "https://shop.example.in/products" });
  });
});
