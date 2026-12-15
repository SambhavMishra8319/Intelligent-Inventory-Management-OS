import { beforeAll, describe, expect, it } from "vitest";
import { admin, id, op, rpc, setupOrg, type Org } from "./helpers";

/**
 * D50: a business date taken from an operation's time is the date in India (Asia/Kolkata), as in the reports.
 * 00:30 in India on 25 November is 19:00 UTC on 24 November. Regression: the server took the UTC date.
 */
const DAY = "2026-11-25", PREV = "2026-11-24";
const AT = "2026-11-24T19:00:00Z";
let O: Org; let category: string;

beforeAll(async () => {
  O = await setupOrg("bizdate");
  const { data } = await O.owner.client.from("expense_categories").select("id").limit(1);
  category = data![0].id;
});

const cash = (day: string) => rpc<Record<string, number>>(O.owner.client, "report_cash_flow", { p_shop: O.shopId, p_from: day, p_to: day });

describe("business dates from an operation's time are dates in India", () => {
  it("an expense reversed at 00:30 is reversed on the same day as the expense: that day nets to zero, the day before is untouched", async () => {
    const exp = id();
    expect((await op(O, "expense.create", { id: exp, categoryId: category, amount: "80.00", paidVia: "cash", expenseDate: DAY, payee: "Tea", note: "" },
      { occurredAt: AT })).status).toBe("applied");
    expect((await op(O, "expense.reverse", { id: id(), reversalOf: exp, reason: "Wrong shop" }, { occurredAt: AT })).status).toBe("applied");
    const { data } = await admin().from("expenses").select("amount,expense_date").eq("shop_id", O.shopId).order("amount");
    expect(data).toEqual([{ amount: -80, expense_date: DAY }, { amount: 80, expense_date: DAY }]);
    expect(Number((await cash(DAY)).expensesPaid)).toBe(0);
    expect(Number((await cash(PREV)).expensesPaid)).toBe(0);
  });

  it("with no date sent, an expense and a supplier payment made at 00:30 take that day", async () => {
    const exp = id();
    expect((await op(O, "expense.create", { id: exp, categoryId: category, amount: "15.00", paidVia: "cash", payee: "Auto", note: "" },
      { occurredAt: AT })).status).toBe("applied");
    expect((await admin().from("expenses").select("expense_date").eq("id", exp).single()).data!.expense_date).toBe(DAY);
    const supplier = id();
    expect((await op(O, "supplier.upsert", { id: supplier, fields: { name: "Night supplier " + supplier.slice(-4) } })).status).toBe("applied");
    const pay = id();
    expect((await op(O, "cost.supplier_payment", { id: pay, supplierId: supplier, amount: "40.00", method: "cash", allocations: [] },
      { occurredAt: AT, client: O.owner.client })).status).toBe("applied");
    expect((await admin().from("supplier_payments").select("paid_at").eq("id", pay).single()).data!.paid_at).toBe(DAY);
    expect(Number((await cash(DAY)).supplierPayments)).toBe(40);
  });

  it("a tax rate changed at 00:30 without a start date starts that day", async () => {
    const cat = id();
    expect((await op(O, "tax_category.upsert", { id: cat, fields: { name: "GST 5 " + cat.slice(-4) }, rate: "5" }, { occurredAt: AT })).status).toBe("applied");
    const { data } = await admin().from("tax_rates").select("valid_from").eq("tax_category_id", cat).single();
    expect(data!.valid_from).toBe(DAY);
  });
});
