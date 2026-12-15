import { test, expect, type Route } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, PIN, readDevice } from "./support";

/**
 * D41: device registration never leaves the Register button busy for ever, and pressing it again after a failure
 * reconnects the same device instead of registering a second one. Also records that setup logs no warning about
 * several Supabase auth clients or IndexedDB upgrades.
 */
test("a stalled device sign-in ends with a message, and Register again reconnects the same device", async () => {
  test.setTimeout(180_000);
  const owner = await createOwner("reg");
  const { ctx, page } = await launch(newProfileDir());
  const warnings: string[] = [];
  page.on("console", (m) => { if (m.type() === "warning" || m.type() === "error") warnings.push(m.text()); });

  let registerCalls = 0;
  page.on("request", (r) => { if (r.url().endsWith("/api/devices/register") && r.method() === "POST") registerCalls++; });
  // the device's own sign-in (not the Owner's) gets no answer: the network drops it
  const held: Route[] = [];
  let stall = true;
  await ctx.route("**/auth/v1/token?grant_type=password", async (route) => {
    if (stall && (route.request().postData() ?? "").includes("@devices.smartshop.invalid")) { held.push(route); return; }
    await route.continue();
  });

  await page.goto("/setup");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Business name").fill("Reg Traders");
  await page.getByLabel("Shop name").fill("Main shop");
  await page.getByRole("button", { name: "Create" }).click();
  const register = page.getByRole("button", { name: "Register" });
  await register.click();

  // the wait ends with an explanation and a usable button (30 s deadline in the page)
  await expect(page.getByText("The server did not answer in time")).toBeVisible({ timeout: 60_000 });
  await expect(register).toBeEnabled();
  expect(held.length).toBe(1);
  expect(registerCalls).toBe(1);

  // the connection comes back; pressing Register again does not register a second device
  stall = false;
  for (const r of held) await r.abort().catch(() => undefined);
  await register.click();
  await page.getByLabel("PIN", { exact: true }).fill(PIN);
  await page.getByLabel("Repeat PIN").fill(PIN);
  await page.getByRole("button", { name: "Save PIN" }).click();
  await expect(page.getByTestId("sync-indicator")).toBeVisible();
  expect(registerCalls).toBe(1);

  const { dev } = await readDevice(page);
  const { data: devices } = await admin().from("devices").select("id,status,auth_user_id").eq("organization_id", dev.organizationId);
  expect(devices).toHaveLength(1);
  expect(devices![0]).toMatchObject({ id: dev.deviceId, status: "active" });
  expect(devices![0].auth_user_id).not.toBeNull();
  const { data: shop } = await admin().from("shops").select("primary_device_id").eq("id", dev.shopId).single();
  expect(shop!.primary_device_id).toBe(dev.deviceId);

  expect(warnings.filter((w) => /Multiple GoTrueClient|upgrade/i.test(w))).toEqual([]);
  await ctx.close();
});
