import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { add, cmp, formatQty, fromUnits, parseMoney, parseQty, parseQtyOrZero, toUnits } from "@/lib/money";
import { cartTotals, documentNumber, financialYear, lineAmounts } from "@/lib/tax";
import { csvCell, parseCsv, toCsv } from "@/lib/csv";
import { sha256HexSync } from "@/lib/sha256";
import { uuidv7 } from "@/lib/ids";
import { canonicalJson } from "@/offline/envelope";

describe("money", () => {
  it("is exact and rounds half away from zero", () => {
    expect(add("0.10", "0.20")).toBe("0.30");
    expect(fromUnits(toUnits("2.345"), 2)).toBe("2.35");
    expect(fromUnits(toUnits("-2.345"), 2)).toBe("-2.35");
    expect(fromUnits(toUnits("2.344"), 2)).toBe("2.34");
    expect(cmp("10.00", "9.999")).toBe(1);
    expect(formatQty("12.500")).toBe("12.5");
    expect(() => toUnits("1e5")).toThrow();
  });
  it("validates user input", () => {
    expect(parseQty("1.5")).toBe("1.500");
    expect(parseQty("1.5", false)).toBeNull();
    expect(parseQty("0")).toBeNull();
    expect(parseQty("-1")).toBeNull();
    expect(parseQty("1.2345")).toBeNull();
    // stock settings and opening quantities (CSV import): zero means none and is valid; movements still need > 0
    expect(parseQtyOrZero("0")).toBe("0.000");
    expect(parseQtyOrZero("0.000")).toBe("0.000");
    expect(parseQtyOrZero("12.5")).toBe("12.500");
    expect(parseQtyOrZero("-1")).toBeNull();
    expect(parseQtyOrZero("abc")).toBeNull();
    expect(parseQtyOrZero("1.2345")).toBeNull();
    expect(parseMoney("10.5")).toBe("10.50");
    expect(parseMoney("10.555")).toBeNull();
    expect(parseMoney("0", false)).toBeNull();
  });
});

describe("tax", () => {
  it("inclusive and exclusive line amounts", () => {
    expect(lineAmounts("1", "118.00", "0", "18", "inclusive")).toEqual({ gross: "118.00", taxable: "100.00", tax: "18.00", total: "118.00" });
    expect(lineAmounts("2", "50.00", "10.00", "5", "exclusive")).toEqual({ gross: "100.00", taxable: "90.00", tax: "4.50", total: "94.50" });
    expect(lineAmounts("3", "33.33", "0", "0", "inclusive").total).toBe("99.99");
  });
  it("cart totals add up exactly", () => {
    const t = cartTotals([{ qty: "3", unitPrice: "0.10", discount: "0", taxRate: "0" }, { qty: "1", unitPrice: "0.20", discount: "0", taxRate: "0" }], "inclusive");
    expect(t.grandTotal).toBe("0.50");
  });
  it("financial year and document numbers", () => {
    expect(financialYear(new Date("2027-03-31T18:00:00Z"))).toBe("26-27"); // 1 April IST already
    expect(financialYear(new Date("2027-03-31T10:00:00Z"))).toBe("26-27");
    expect(financialYear(new Date("2026-04-01T00:00:00+05:30"))).toBe("26-27");
    expect(financialYear(new Date("2026-03-31T23:00:00+05:30"))).toBe("25-26");
    expect(documentNumber("A", "26-27", 123)).toBe("A/26-27/000123");
    expect(() => documentNumber("ABC", "26-27", 1234567)).toThrow();
  });
});

describe("csv", () => {
  it("neutralizes formula injection and round-trips", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    const text = toCsv(["name", "qty"], [["Soap, large", 3], ['He said "hi"', 4]]);
    expect(parseCsv(text)).toEqual([["name", "qty"], ["Soap, large", "3"], ['He said "hi"', "4"]]);
  });
});

describe("ids and hashing", () => {
  it("uuidv7 is time ordered and valid", () => {
    const a = uuidv7(1000), b = uuidv7(2000);
    expect(a < b).toBe(true);
    expect(a[14]).toBe("7");
  });
  it("sha256 matches node", () => {
    for (const s of ["", "abc", "x".repeat(1000), "₹ ünïcödé"]) {
      expect(sha256HexSync(s)).toBe(createHash("sha256").update(s).digest("hex"));
    }
  });
  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 }));
  });
});

describe("business date (D50)", () => {
  it("is the date in India, not the UTC date, on both sides of midnight", async () => {
    const { businessDate } = await import("@/lib/dates");
    expect(businessDate(new Date("2026-11-24T18:29:59Z"))).toBe("2026-11-24");   // 23:59:59 in India
    expect(businessDate(new Date("2026-11-24T18:30:00Z"))).toBe("2026-11-25");   // 00:00 in India, still the 24th in UTC
    expect(businessDate(new Date("2026-11-25T18:29:59Z"))).toBe("2026-11-25");
  });
});
