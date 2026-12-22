import { test, expect, type Page } from "@playwright/test";
import { admin, PASSWORD, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, PIN, readDevice, setupThroughUi, waitSynced } from "./support";
import { addProduct, ids, ledgerAndBalances, move, sell, syncNow } from "./workflow";

const TEA = { search: "Tea", option: /Assam Tea/, label: "Assam Tea" };

/** An online-only page: opens it and confirms the password (the online session lives only until the next page load). */
async function openOnline(page: Page, path: string, password: string) {
  await page.goto(path);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Continue" }).click();
}
async function enrol(page: Page, email: string, pin: string) {
  if (!(await page.getByRole("button", { name: /Add a person to this device/ }).isVisible())) await page.getByRole("button", { name: "Lock", exact: true }).click();
  await page.getByRole("button", { name: /Add a person to this device/ }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("New PIN (4-8 digits)").fill(pin);
  await page.getByLabel("Repeat PIN").fill(pin);
  await page.getByRole("button", { name: "Sign in and set PIN" }).click();
  await expect(page.getByRole("radio", { name: "Ravi Staff" })).toBeVisible();
}
async function unlockAs(page: Page, name: string, pin: string) {
  await page.getByRole("radio", { name }).click();
  await page.getByTestId("pin-input").fill(pin);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByTestId("sync-indicator")).toBeVisible();
}

test("Owner manages shops, role permissions and the people on a device; removed people are locked out (D66)", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("adm");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);
  const a = admin(), org = dev.organizationId;

  // ---- shops: a second one, and a new name for this one
  await openOnline(page, "/admin/shops", owner.password);
  await expect(page.getByTestId("shop-row")).toHaveCount(1);
  await page.getByRole("button", { name: "Add shop" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByLabel("Shop name").fill("Station branch");
  await dlg.getByLabel("Shop code").fill("bad code");
  await expect(dlg.getByText("Use up to 12 capital letters, digits or hyphens.")).toBeVisible();
  await dlg.getByLabel("Shop code").fill("ST1");
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("shop-row")).toHaveCount(2);
  await expect(page.getByTestId("shop-row").filter({ hasText: "Station branch" })).toContainText("no device yet");
  await page.getByRole("button", { name: "Edit Main shop" }).click();
  await dlg.getByLabel("Shop name").fill("Bazaar shop");
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("aside").getByText("Bazaar shop")).toBeVisible();      // this device has synced the new name
  const { data: shops } = await a.from("shops").select("code,name").eq("organization_id", org).order("code");
  expect(shops!.map((s) => s.name).sort()).toEqual(["Bazaar shop", "Station branch"]);

  // ---- what the sales role may do
  await openOnline(page, "/admin/roles", owner.password);
  const box = page.getByRole("checkbox", { name: "Sales staff: Sales return / exchange" });
  await expect(box).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Owner: Sell", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await box.check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Role permissions saved.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await expect(box).toBeChecked();
  const { data: roles } = await a.from("roles").select("id,code").eq("organization_id", org);
  const sales = roles!.find((r) => r.code === "sales")!.id;
  expect((await a.from("role_permissions").select("permission_code").eq("role_id", sales)).data!.map((r) => r.permission_code)).toContain("sale.return");

  // ---- a staff member on this device, removed again on the Devices page
  const email = `adm-staff-${Date.now().toString(36)}@test.local`;
  const { data: su } = await a.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: "Ravi Staff" } });
  const api = await signIn(owner.email, PASSWORD);
  expect((await api.rpc("add_member", { p_org: org, p_email: email, p_role_id: sales, p_shop: null })).error).toBeNull();
  await enrol(page, email, "5937");
  await unlockAs(page, "Owner Test", PIN);
  await openOnline(page, "/admin/devices", owner.password);
  const row = page.getByRole("row", { name: /Counter laptop/ });
  await expect(row).toContainText("Ravi Staff");
  await row.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("Ravi Staff removed from Counter laptop.").first()).toBeVisible();
  await expect(row).not.toContainText("Ravi Staff");
  await syncNow(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Owner Test" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Ravi Staff" })).toHaveCount(0);

  // ---- enrolled again, then disabled in the business while using the app: locked at the next sync
  await enrol(page, email, "6148");
  await unlockAs(page, "Ravi Staff", "6148");
  expect((await api.rpc("set_member_status", { p_org: org, p_user: su.user!.id, p_status: "disabled" })).error).toBeNull();
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(page.getByRole("radio", { name: "Owner Test" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Ravi Staff" })).toHaveCount(0);
  await ctx.close();
});

test("Owner checks stock against the movements and corrects it; a retired device stops working but keeps its unsent work (D67)", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("rec");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);
  await addProduct(page, "Assam Tea", "100");
  await move(page, "in", { to: "RCV", opening: true, lines: [{ ...TEA, qty: "10" }] });
  await syncNow(page);
  const { variant } = await ids(dev.organizationId, dev.shopId);
  const a = admin(), tea = variant("Assam Tea");

  await openOnline(page, "/admin/reconcile", owner.password);
  await page.getByRole("button", { name: "Run check now" }).click();
  await expect(page.getByText("Check finished: 0 finding(s).").first()).toBeVisible();
  // damage the stored balance behind the app's back
  expect((await a.from("inventory_balances").update({ qty: 6 }).eq("shop_id", dev.shopId).eq("variant_id", tea)).error).toBeNull();
  await page.getByRole("button", { name: "Run check now" }).click();
  const finding = page.getByTestId("finding");
  await expect(finding).toHaveCount(1);
  await expect(finding).toContainText("Assam Tea");
  await expect(finding.getByRole("button", { name: "Approve fix" })).toBeDisabled();
  await finding.getByLabel("Note").fill("Counted the shelf");
  await finding.getByRole("button", { name: "Approve fix" }).click();
  await expect(page.getByText("Fix applied and audited.").first()).toBeVisible();
  await expect(page.getByText("No open findings")).toBeVisible();
  const after = await ledgerAndBalances(dev.shopId);
  expect(after.balances).toEqual(after.ledger);
  expect(Object.values(after.balances)).toEqual([10]);

  // the staff report shows who did what
  await openOnline(page, "/reports", owner.password);
  await page.getByRole("tab", { name: "Staff activity" }).click();
  await expect(page.getByRole("row", { name: /Owner Test.*stock\.in.*applied/ })).toBeVisible();

  // revoke this device; a sale made after that is kept, and can be exported
  await openOnline(page, "/admin/devices", owner.password);
  await page.getByRole("row", { name: /Counter laptop/ }).getByRole("button", { name: "Revoke" }).click();
  const dlg = page.getByRole("dialog");
  await expect(dlg.getByRole("button", { name: "Revoke" })).toBeDisabled();
  await dlg.getByLabel("Reason").fill("Replaced by a new laptop");
  await ctx.route(/rest\/v1\/rpc\/(sync_|apply_|device_status)/, (r) => r.abort());    // the device does not hear of it yet
  await dlg.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Device revoked.").first()).toBeVisible();
  await sell(page, { ...TEA, qty: "1", total: "₹100.00" });
  await ctx.unroute(/rest\/v1\/rpc\/(sync_|apply_|device_status)/);
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(page.getByRole("heading", { name: "This device has been revoked" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "This device has been revoked" })).toBeVisible();
  expect((await readDevice(page)).outbox.filter((o) => o.type === "sale.complete")).toHaveLength(1);
  await page.getByLabel(/Export passphrase/).fill("long export passphrase");
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download recovery export" }).click();
  await file;
  await expect(page.getByText("Exported 1 unsynced operations.")).toBeVisible();
  expect((await a.from("devices").select("status").eq("id", dev.deviceId).single()).data!.status).toBe("retired");
  await ctx.close();
});
