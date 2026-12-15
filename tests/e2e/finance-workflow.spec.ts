import { test, expect, type Page } from "@playwright/test";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { addProduct, ids, key, ledgerAndBalances, move, pickLocation, pickProduct, sell, syncNow } from "./workflow";

/**
 * Phase 2 QA, financial correctness, as a shop owner — offline, then synced:
 * order with two partial receipts, cash / credit / paise sales, a cash refund, a customer payment and an expense
 * (both saved with a double-click), then the device's Money screen, the server's reports and the ledger must all agree.
 */
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

async function party(page: Page, path: string, button: string, name: string, credit?: string) {
  await page.goto(path);
  await page.getByRole("button", { name: button }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  if (credit) await page.getByLabel("Credit limit (₹)").fill(credit);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(name).first()).toBeVisible();
}

test("a trading day offline: partial receipts, cash/credit/paise sales, refund, dues, expense — device, reports and ledger agree", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("fin");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await ctx.setOffline(true);

  await party(page, "/suppliers", "Add supplier", "Fresh Foods Wholesale");
  await party(page, "/customers", "Add customer", "Ravi Kumar", "5000");
  await addProduct(page, "Basmati 5kg", "650");
  await addProduct(page, "Biscuit Pack", "33.33");
  await move(page, "in", { to: "RCV", opening: true, lines: [{ search: "Biscuit", option: /Biscuit Pack/, label: "Biscuit Pack", qty: "10" }] });

  // order 10, approve, receive 6 now and 4 later
  await page.goto("/purchases/edit");
  await page.getByLabel("Supplier").selectOption({ label: "Fresh Foods Wholesale" });
  await pickProduct(page, "Basmati", /Basmati 5kg/);
  await page.getByLabel("Quantity").fill("10");
  await page.getByRole("button", { name: "Save order" }).click();
  await expect(page.getByRole("heading", { name: /^Order PO-/ })).toBeVisible();
  const poUrl = page.url();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("approved").first()).toBeVisible();
  for (const [qty, left, status] of [["6", "10", "partially_received"], ["4", "4", "received"]] as const) {
    await page.goto(poUrl);
    await page.getByRole("link", { name: "Receive goods" }).click();
    await expect(page.getByText(`${left} still expected`)).toBeVisible();
    await page.getByLabel("Quantity").fill(qty);
    await page.getByRole("button", { name: "Save receipt" }).click();
    await page.waitForURL(/\/purchases\/view\?id=/);
    await expect(page.getByText(status.replace("_", " "), { exact: false }).first()).toBeVisible();
  }

  await sell(page, { search: "Basmati", option: /Basmati 5kg/, qty: "2", total: "₹1,300.00" });                               // cash
  await sell(page, { search: "Basmati", option: /Basmati 5kg/, qty: "3", customer: "Ravi Kumar", method: "credit", total: "₹1,950.00" });
  await sell(page, { search: "Biscuit", option: /Biscuit Pack/, qty: "3", total: "₹99.99" });                                  // paise

  // one bag from the first (cash) sale comes back; cash refund
  await page.goto("/sales");
  await page.getByRole("row", { name: /₹1,300\.00/ }).getByRole("link").click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Basmati 5kg").fill("1");
  await pickLocation(page, "Restock location", "RCV");
  await page.getByLabel("Reason").fill("Bag torn");
  await page.getByRole("button", { name: "Save return" }).dblclick();
  await expect(page.getByText("Return saved. Refund ₹650.00.").first()).toBeVisible();

  // Ravi pays 1000 by UPI; the cashier double-clicks Save
  await page.goto("/customers");
  await page.getByRole("link", { name: /Ravi Kumar/ }).first().click();
  await page.getByRole("button", { name: "Receive payment" }).click();
  await page.getByLabel("Amount (₹)").fill("1000");
  await page.getByLabel("Method").selectOption("upi");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).dblclick();
  await expect(page.getByText("₹950.00").first()).toBeVisible();

  // tea for the staff, 250 cash; again a double-click
  await page.goto("/money");
  await page.getByRole("tab", { name: "Expenses" }).click();
  await page.getByRole("button", { name: "Add expense" }).click();
  await page.getByLabel("New category").fill("Refreshments");
  await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
  await page.getByLabel("Amount (₹)").fill("250");
  await page.getByLabel("Paid to").fill("Tea stall");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).dblclick();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // the device's day summary (before sync): received money only, credit is not money received
  await checkDaySummary(page, "before sync");

  await ctx.setOffline(false);
  await syncNow(page);
  // after sync the device holds the server's rows: the same figures, nothing counted twice
  await checkDaySummary(page, "after sync");

  // ---- server: the records, exactly once each
  const { dev } = await readDevice(page);
  const a = admin();
  const org = dev.organizationId, shop = dev.shopId;
  const count = async (t: string) => (await a.from(t).select("id", { count: "exact", head: true }).eq("organization_id", org)).count;
  expect(await count("sales")).toBe(3);
  expect(await count("sales_returns")).toBe(1);
  expect(await count("customer_payments")).toBe(1);
  expect(await count("expenses")).toBe(1);
  expect(await count("goods_receipts")).toBe(2);
  const { data: po } = await a.from("purchase_orders").select("status").eq("organization_id", org).single();
  expect(po!.status).toBe("received");

  // ---- stock: Basmati 10 received − 2 − 3 + 1 returned = 6; biscuits 10 − 3 = 7, all in Receiving
  const { loc, variant } = await ids(org, shop);
  const rcv = loc("RCV");
  const stock = await ledgerAndBalances(shop);
  expect(stock.balances).toEqual(Object.fromEntries([[key(rcv, variant("Basmati 5kg"), "sellable"), 6], [key(rcv, variant("Biscuit Pack"), "sellable"), 7]].sort()));
  expect(stock.ledger).toEqual(stock.balances);

  // ---- server reports for today equal the hand-worked figures and the underlying rows
  const oc = await signIn(owner.email, owner.password);
  const day = today();
  const rpc = async <T,>(fn: string, args: Record<string, unknown>) => { const { data, error } = await oc.rpc(fn, args); expect(error).toBeNull(); return data as T; };
  const [daily] = await rpc<{ bills: number; gross_sales: number; revenue: number; tax: number; refunds: number; discounts: number }[]>("report_sales_daily", { p_shop: shop, p_from: day, p_to: day });
  expect({ ...daily, gross_sales: Number(daily.gross_sales), revenue: Number(daily.revenue), tax: Number(daily.tax), refunds: Number(daily.refunds), discounts: Number(daily.discounts) })
    .toMatchObject({ bills: 3, gross_sales: 3349.99, revenue: 2699.99, tax: 0, refunds: 650, discounts: 0 });
  const cash = await rpc<Record<string, number>>("report_cash_flow", { p_shop: shop, p_from: day, p_to: day });
  expect(Object.fromEntries(Object.entries(cash).map(([k, v]) => [k, Number(v)]))).toEqual(
    { salesReceived: 1399.99, refundsPaid: 650, customerDuesReceived: 1000, expensesPaid: 250, supplierPayments: 0, net: 1499.99 });
  const top = await rpc<{ name: string; qty: number; revenue: number }[]>("report_top_products", { p_shop: shop, p_from: day, p_to: day });
  expect(top.map((t) => [t.name, Number(t.qty), Number(t.revenue)])).toEqual([["Basmati 5kg", 4, 2600], ["Biscuit Pack", 3, 99.99]]);
  const dues = await rpc<{ customers: { name: string; due: number }[] }>("report_dues", { p_org: org });
  expect(dues.customers.map((c) => [c.name, Number(c.due)])).toEqual([["Ravi Kumar", 950]]);

  // ---- the Reports screen shows the same server figures
  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("row", { name: new RegExp(`^${day} 3 ₹3,349\\.99 ₹2,699\\.99`) })).toBeVisible();
  await page.getByRole("tab", { name: "Cash flow" }).click();
  await expect(page.locator("div", { has: page.getByText("Net", { exact: true }) }).last()).toContainText("₹1,499.99");
  await ctx.close();
});

/** Money → Day summary on the device: 3 bills; cash 1300 + 99.99 − 650 refund; UPI 1000 from Ravi; 250 cash expense. */
async function checkDaySummary(page: Page, when: string) {
  await page.goto("/money");
  const stat = (label: string) => page.locator("div", { has: page.getByText(label, { exact: true }) }).last();
  await expect(stat("Sales"), when).toContainText("₹3,349.99");
  await expect(stat("Sales"), when).toContainText("3 bill(s)");
  await expect(stat("Cash received (net)"), when).toContainText("₹749.99");
  await expect(stat("Expenses"), when).toContainText("₹250.00");
  await expect(stat("Expected cash change"), when).toContainText("₹499.99");
  const received = page.locator("li", { hasText: /^(cash|upi|card|credit|bank)/i });
  await expect(received, when).toHaveText([/^cash₹749\.99$/i, /^upi₹1,000\.00$/i]);
}
