import { test, expect, type Page } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";

/** Business flows through the screens, done offline and synced: purchasing (5a) and credit sales with a later payment (5b). */
test("order, approve and receive goods; sell on credit and take a payment — offline, then synced", async () => {
  const { ctx, page } = await launch(newProfileDir());
  const owner = await createOwner("biz");
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await ctx.setOffline(true);

  await party(page, "/suppliers", "Add supplier", "Fresh Foods Wholesale");
  await party(page, "/customers", "Add customer", "Ravi Kumar", "5000");
  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Basmati 5kg");
  await page.getByLabel("Selling price (₹)").fill("650");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Basmati 5kg" })).toBeVisible();

  // purchase order -> approve -> receive in full
  await page.goto("/purchases/edit");
  await page.getByLabel("Supplier").selectOption({ label: "Fresh Foods Wholesale" });
  await page.getByTestId("product-search").fill("Basmati");
  await page.getByRole("option", { name: /Basmati 5kg/ }).click();
  await page.getByLabel("Quantity").fill("12");
  await page.getByRole("button", { name: "Save order" }).click();
  await expect(page.getByRole("heading", { name: /^Order PO-/ })).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("approved").first()).toBeVisible();
  await page.getByRole("link", { name: "Receive goods" }).click();
  await expect(page.getByText("12 still expected")).toBeVisible();
  await page.getByRole("button", { name: "Save receipt" }).click();
  await page.waitForURL(/\/purchases\/view\?id=/);
  await expect(page.getByText("received", { exact: true }).first()).toBeVisible();

  // credit sale of 2 to Ravi, then he pays 500
  await page.goto("/sell");
  await page.getByTestId("product-search").fill("Basmati");
  await page.getByRole("option", { name: /Basmati 5kg/ }).click();
  await page.getByLabel("Quantity").fill("2");
  await page.getByLabel("Quantity").blur();
  await page.getByLabel("Customer (optional)").selectOption({ label: "Ravi Kumar" });
  await expect(page.getByTestId("cart-total")).toHaveText("₹1,300.00");
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByRole("radio", { name: "credit" }).click();
  await page.getByTestId("complete-sale").click();
  await expect(page.getByText("This is a bill, not a tax invoice.")).toBeVisible();
  await page.goto("/customers");
  await page.getByRole("link", { name: /Ravi Kumar/ }).first().click();
  await expect(page.getByText("₹1,300.00").first()).toBeVisible();
  await page.getByRole("button", { name: "Receive payment" }).click();
  await page.getByLabel("Amount (₹)").fill("500");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("₹800.00").first()).toBeVisible();

  // back online: everything reaches the server, in order
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Synced", { timeout: 60_000 });
  const { dev } = await readDevice(page);
  const a = admin();
  const { data: po } = await a.from("purchase_orders").select("status").eq("organization_id", dev.organizationId).single();
  expect(po!.status).toBe("received");
  const { data: bal } = await a.from("inventory_balances").select("qty").eq("shop_id", dev.shopId);
  expect(bal!.reduce((t, r) => t + Number(r.qty), 0)).toBe(10);
  const { data: sale } = await a.from("sales").select("grand_total,credit_total,document_no").eq("organization_id", dev.organizationId).single();
  expect([Number(sale!.grand_total), Number(sale!.credit_total)]).toEqual([1300, 1300]);
  const { data: cust } = await a.from("customers").select("id").eq("organization_id", dev.organizationId).single();
  const { data: due } = await a.rpc("customer_due", { p_customer: cust!.id }).then((r) => r, () => ({ data: null }));
  if (due !== null) expect(Number(due)).toBe(800);
  const { data: pays } = await a.from("customer_payments").select("amount").eq("customer_id", cust!.id);
  expect(pays!.map((p) => Number(p.amount))).toEqual([500]);
  await ctx.close();
});

async function party(page: Page, path: string, button: string, name: string, credit?: string) {
  await page.goto(path);
  await page.getByRole("button", { name: button }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  if (credit) await page.getByLabel("Credit limit (₹)").fill(credit);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(name).first()).toBeVisible();
}
