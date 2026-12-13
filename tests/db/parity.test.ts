import { beforeAll, describe, expect, it } from "vitest";
import { admin, location, op, product, setupOrg, stockIn, type Org } from "./helpers";
import { saleComplete, type CartItem } from "@/modules/ops";
import { uuidv7 } from "@/lib/ids";

/** The device computes sale totals offline; the server recomputes them. They must agree to the paisa (no totals_mismatch). */
describe("sale arithmetic parity between the device and the server", () => {
  let O: Org; let loc: string;
  beforeAll(async () => {
    O = await setupOrg("parity");
    const a = admin();
    await a.from("shop_tax_profiles").update({ registration: "regular", gstin: "27AAAAA0000A1Z5", state_code: "27" }).eq("shop_id", O.shopId);
    loc = await location(O, "P1");
  });

  for (const mode of ["inclusive", "exclusive"] as const) {
    it(`${mode} prices, mixed rates, fractions and discounts`, async () => {
      await admin().from("shop_tax_profiles").update({ price_mode: mode }).eq("shop_id", O.shopId);
      const rates = ["0", "5", "12", "18", "28"];
      const items: CartItem[] = [];
      for (const [i, rate] of rates.entries()) {
        const { data: cat } = await admin().from("tax_categories").insert({ organization_id: O.orgId, name: `GST ${rate} ${mode}` }).select("id").single();
        await admin().from("tax_rates").insert({ organization_id: O.orgId, tax_category_id: cat!.id, rate, valid_from: "2020-01-01" });
        const price = ["33.33", "99.99", "0.07", "1234.56", "17.50"][i];
        const { variantId } = await product(O, `Parity ${mode} ${rate}`, price, { tax_category_id: cat!.id });
        await stockIn(O, variantId, loc, "10");
        items.push({ lineId: uuidv7(), variantId, batchId: null, locationId: loc, name: "x", sku: "x", hsn: null,
          qty: ["3", "0.333", "7", "1", "2.5"][i], unitPrice: price, listPrice: price, discount: ["0.99", "0.00", "0.01", "12.34", "0.00"][i], taxRate: rate });
      }
      const { input } = saleComplete({ seriesCode: O.device.series, actor: O.owner.id, customerId: null, priceMode: mode, items, payments: [] });
      const payload = { ...input.payload };
      await input.prepare!({ payload, nextCounter: async () => Math.floor(Math.random() * 900000) + 1 });
      const grand = (payload.totals as { grandTotal: string }).grandTotal;
      (payload as { payments: unknown[] }).payments = [{ method: "cash", amount: grand, reference: null }];
      const r = await op(O, "sale.complete", payload);
      expect(r.status, JSON.stringify(r)).toBe("applied");
      const { data: sale } = await admin().from("sales").select("subtotal,discount_total,taxable_total,tax_total,grand_total").eq("id", payload.saleId as string).single();
      const t = payload.totals as Record<string, string>;
      expect(Number(sale!.grand_total)).toBe(Number(t.grandTotal));
      expect(Number(sale!.tax_total)).toBe(Number(t.taxTotal));
      expect(Number(sale!.taxable_total)).toBe(Number(t.taxableTotal));
      expect(Number(sale!.discount_total)).toBe(Number(t.discountTotal));
      const { data: lines } = await admin().from("sale_items").select("id,taxable_value,tax_amount,line_total").eq("sale_id", payload.saleId as string);
      for (const l of (payload.lines as { id: string; taxableValue: string; taxAmount: string; lineTotal: string }[])) {
        const s = lines!.find((x) => x.id === l.id)!;
        expect([Number(s.taxable_value), Number(s.tax_amount), Number(s.line_total)]).toEqual([Number(l.taxableValue), Number(l.taxAmount), Number(l.lineTotal)]);
      }
    });
  }
});
