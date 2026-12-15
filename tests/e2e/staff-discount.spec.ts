import { test, expect, type Page } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, PIN, readDevice, setupThroughUi, waitSynced } from "./support";
import { addLocation, addProduct, move, pickProduct, syncNow } from "./workflow";

/**
 * Staff and discounts at the counter (Q12):
 * the Owner creates a sales person and a manager in Admin → Users (default limits: sales 5 %, manager 20 %); both are
 * added to the shop laptop from the lock screen; the sales person sells offline with a 3 % discount (no approval), 15 %
 * (the manager approves with their PIN) and 30 % (above the manager's limit too: refused for the manager, approved by the
 * Owner). After sync the server holds the three sales by the sales person, with their approvers and no rule breach.
 */
const SCARF = /^Silk Scarf/;
const TEMP = "Temp-password-123";
const SALES_PIN = "5937", MGR_PIN = "6148";
const approval = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Manager approval" }) });

async function addStaffUi(page: Page, email: string, name: string, role: string) {
  await page.getByRole("button", { name: "Add staff member" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByLabel("Email").fill(email);
  await dlg.getByLabel("Full name").fill(name);
  await dlg.getByLabel("Temporary password").fill(TEMP);
  await dlg.getByLabel("Role").selectOption({ label: role });
  await dlg.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText(/^Account created\./).last()).toBeVisible();
  await expect(dlg).toHaveCount(0);
}

async function enrol(page: Page, email: string, pin: string) {
  if (!(await page.getByTestId("pin-input").isVisible())) await page.getByRole("button", { name: "Lock", exact: true }).click();
  await page.getByRole("button", { name: /Add a person to this device/ }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(TEMP);
  await page.getByLabel("New PIN (4-8 digits)").fill(pin);
  await page.getByLabel("Repeat PIN").fill(pin);
  await page.getByRole("button", { name: "Sign in and set PIN" }).click();
  await expect(page.getByTestId("pin-input")).toBeVisible();
}

async function unlockAs(page: Page, name: string, pin: string) {
  if (!(await page.getByTestId("pin-input").isVisible())) await page.getByRole("button", { name: "Lock", exact: true }).click();
  await page.getByRole("radio", { name }).click();
  await page.getByTestId("pin-input").fill(pin);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByTestId("sync-indicator")).toBeVisible();
}

async function startSale(page: Page, discount: string) {
  await page.goto("/sell");
  await pickProduct(page, "Silk", SCARF);
  await page.getByLabel("Discount").fill(discount);
  await page.getByLabel("Discount").blur();
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByTestId("complete-sale").click();
}

async function approve(page: Page, who: string, pin: string) {
  const dlg = approval(page);
  await dlg.getByLabel("Approver", { exact: true }).selectOption({ label: who });
  await dlg.getByLabel("Approver's PIN").fill(pin);
  await dlg.getByRole("button", { name: "Approve" }).click();
}

test("staff created in Admin → Users, enrolled on the laptop; discounts approved by someone whose limit covers them", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("disc");
  const stamp = Date.now().toString(36);
  const salesEmail = `sales-${stamp}@test.local`, mgrEmail = `mgr-${stamp}@test.local`;
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await addLocation(page, "R1", "Rack 1");
  await addProduct(page, "Silk Scarf", "1000");
  await move(page, "in", { to: "R1", opening: true, lines: [{ search: "Silk", option: SCARF, label: "Silk Scarf", qty: "10" }] });
  await syncNow(page);

  // Admin → Users: two new accounts with their roles
  await page.goto("/admin/users");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await addStaffUi(page, salesEmail, "Sana Sales", "Sales staff");
  await addStaffUi(page, mgrEmail, "Manu Manager", "Manager");
  await expect(page.getByText("Sana Sales")).toBeVisible();
  await expect(page.getByText("Manu Manager")).toBeVisible();
  const { dev } = await readDevice(page);
  const a = admin();
  const { data: people } = await a.from("profiles").select("id,email").in("email", [salesEmail, mgrEmail]);
  const salesId = people!.find((p) => p.email === salesEmail)!.id, mgrId = people!.find((p) => p.email === mgrEmail)!.id;
  const { data: roles } = await a.from("user_roles").select("user_id,discount_limit_pct,roles(code)").eq("organization_id", dev.organizationId).in("user_id", [salesId, mgrId]);
  expect(Object.fromEntries(roles!.map((r) => [(r.roles as unknown as { code: string }).code, Number(r.discount_limit_pct)]))).toEqual({ sales: 5, manager: 20 });
  await waitSynced(page);                                                         // roles and limits reach the laptop

  // both are added to the laptop from the lock screen (online once), then everything else is offline
  await enrol(page, salesEmail, SALES_PIN);
  await enrol(page, mgrEmail, MGR_PIN);
  await unlockAs(page, "Sana Sales", SALES_PIN);
  await ctx.setOffline(true);
  // the sales person cannot open staff administration
  await page.goto("/admin/users");
  await expect(page.getByText("You do not have permission to manage users.")).toBeVisible();

  // 3 %: within the sales person's 5 %: no approval
  await startSale(page, "30");
  await expect(page.getByTestId("receipt")).toBeVisible();
  await expect(approval(page)).toHaveCount(0);
  const r1 = page.getByTestId("receipt");
  await expect(r1).toContainText("Discount-₹30.00");
  await expect(r1).toContainText("TOTAL₹970.00");

  // 15 %: above 5 %, within the manager's 20 %: the manager approves with their PIN
  await page.getByRole("button", { name: /New bill/ }).click();
  await page.goto("/sell");
  await pickProduct(page, "Silk", SCARF);
  await page.getByLabel("Discount").fill("150");
  await page.getByLabel("Discount").blur();
  await expect(page.getByText("A discount is above your limit (5%). A manager approves at payment.")).toBeVisible();
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByTestId("complete-sale").click();
  await approve(page, "Manu Manager", "1111");                                   // wrong PIN first
  await expect(page.getByText("Wrong PIN.")).toBeVisible();
  await approve(page, "Manu Manager", MGR_PIN);
  await expect(page.getByTestId("receipt")).toContainText("TOTAL₹850.00");

  // 30 %: above the manager's 20 % too: the manager is refused, the Owner (100 %) approves
  await page.getByRole("button", { name: /New bill/ }).click();
  await startSale(page, "300");
  await approve(page, "Manu Manager", MGR_PIN);
  await expect(page.getByText("The discount is above this person's limit too (20%).")).toBeVisible();
  await expect(page.getByTestId("receipt")).toHaveCount(0);
  await approve(page, "Owner Test", PIN);
  await expect(page.getByTestId("receipt")).toContainText("TOTAL₹700.00");

  // online: the server holds the three sales by the sales person, with the approvers, and no discount breach
  await ctx.setOffline(false);
  await syncNow(page);
  const { data: sales } = await a.from("sales").select("op_id,discount_total,grand_total,issues,created_by").eq("shop_id", dev.shopId).order("grand_total", { ascending: false });
  expect(sales!.map((s) => [Number(s.discount_total), Number(s.grand_total), s.created_by, s.issues])).toEqual([
    [30, 970, salesId, []], [150, 850, salesId, []], [300, 700, salesId, []]]);
  const { data: ops } = await a.from("sync_operations").select("op_id,actor_user_id,approver_user_id,status").in("op_id", sales!.map((s) => s.op_id));
  const byOp = new Map(ops!.map((o) => [o.op_id, o]));
  expect(sales!.map((s) => { const o = byOp.get(s.op_id)!; return [o.status, o.actor_user_id, o.approver_user_id]; })).toEqual([
    ["applied", salesId, null], ["applied", salesId, mgrId], ["applied", salesId, owner.id]]);
  await ctx.close();
});
