import { test, expect } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { syncNow } from "./workflow";

/**
 * D61: an uncaught error in the app, while offline, is kept on the laptop, reaches the database with the next sync
 * (repeats counted, query string removed), and shows in Admin → Devices → App errors. No outside service is involved.
 */
test("app errors: recorded offline, sent with the sync, shown to the Owner", async () => {
  test.setTimeout(180_000);
  const owner = await createOwner("cerr");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);

  await ctx.setOffline(true);
  await page.goto("/stock?probe=secret-ish");
  // the errors must belong to the signed-in person: wait until the page has loaded and the app knows who is working
  // (on a slow machine an error thrown earlier is rightly recorded without a user; CI run 49467689878)
  await expect(page.getByRole("heading", { name: "Stock", exact: true })).toBeVisible();
  await expect(page.getByText("Owner Test", { exact: true }).first()).toBeVisible();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))); // effects after that render have run
  await page.evaluate(() => { for (let i = 0; i < 3; i++) setTimeout(() => { throw new Error("E2E probe failure"); }, 0); });
  await page.evaluate(() => { void Promise.reject(new Error("E2E probe rejection")); });
  await expect.poll(async () => (await admin().from("client_errors").select("id").eq("device_id", dev.deviceId)).data!.length).toBe(0);

  await ctx.setOffline(false);
  await syncNow(page);
  await expect.poll(async () => (await admin().from("client_errors").select("message,kind,count,path,user_id").eq("device_id", dev.deviceId)
    .order("message")).data, { timeout: 30_000 }).toEqual([
    { message: "Error: E2E probe failure", kind: "error", count: 3, path: "/stock", user_id: owner.id },
    { message: "Error: E2E probe rejection", kind: "unhandledrejection", count: 1, path: "/stock", user_id: owner.id }]);

  await page.goto("/admin/devices");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  const rows = page.getByTestId("app-error");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "E2E probe failure" })).toContainText("3");
  await ctx.close();
});
