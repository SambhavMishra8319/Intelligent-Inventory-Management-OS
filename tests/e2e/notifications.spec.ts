import { test, expect } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitForServiceWorker, waitSynced } from "./support";
import { addLocation, syncNow } from "./workflow";

/**
 * Phase 6 in-app notifications (D57) through the screens: a product imported offline with a minimum above its stock
 * becomes a low-stock notification once synced (the server derives it during the device's own sync, no help from the
 * test); the badge counts it; Open goes to the product; it stays readable offline; dismiss offline is saved once on the
 * server; switching the kind off in Settings is saved and resolves it. Nothing here changes stock.
 */
test("notifications: raised by sync, readable and dismissable offline, linked to the record, configurable per shop", async () => {
  test.setTimeout(360_000);
  const owner = await createOwner("notif");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitForServiceWorker(page);
  await waitSynced(page);
  await ctx.setOffline(true);
  await addLocation(page, "S1", "Shelf 1");
  await page.goto("/products/import");
  const csv = "name,sku,barcode,price,mrp,category,brand,unit,hsn,min_stock,reorder_qty,opening_qty,location\r\nClay cup,CUP-N,,40,,,,,,10,24,4,S1\r\n";
  await page.locator('input[type="file"]').setInputFiles({ name: "p.csv", mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") });
  await page.getByRole("button", { name: "Import 1 product(s)" }).click();
  await expect(page.getByText("1 product(s) saved on this device.")).toBeVisible();
  await ctx.setOffline(false);
  const { dev } = await readDevice(page);

  // the device's own sync asks the server to refresh (at most once a minute per shop), then pulls the result
  await page.goto("/notifications");
  const low = page.getByTestId("notification").filter({ hasText: "Clay cup is running low" });
  await expect.poll(async () => {
    await syncNow(page);
    return low.count();
  }, { timeout: 150_000, intervals: [5_000, 10_000, 15_000] }).toBe(1);
  await expect(low).toContainText("4 left (minimum 10).");
  await expect(low).toHaveAttribute("data-read", "no");
  await expect(page.getByTestId("notification").filter({ hasText: "Reorder Clay cup" })).toContainText("Suggested order: 24");
  await expect(page.getByTestId("unread-count").first()).toHaveText("2");
  const balances = async () => (await admin().from("inventory_balances").select("variant_id,location_id,condition,qty")
    .eq("organization_id", dev.organizationId).order("id")).data;
  const before = await balances();
  expect(before!.map((b) => Number(b.qty))).toEqual([4]);

  // Open goes to the product and marks it read
  await low.getByRole("link", { name: "Open" }).click();
  await expect(page).toHaveURL(/\/products\/view\?id=/);
  await expect(page.getByTestId("unread-count").first()).toHaveText("1");

  // offline: still there after a reload; dismiss is saved on the device
  await ctx.setOffline(true);
  await page.goto("/notifications");
  await expect(low).toHaveAttribute("data-read", "yes");
  await low.getByRole("button", { name: "Dismiss" }).click();
  await expect(low).toHaveCount(0);
  await page.getByLabel("Show").selectOption("dismissed");
  await expect(low).toHaveCount(1);
  await page.getByLabel("Show").selectOption("active");

  // settings: switch low stock off for this shop (offline, saved on the device)
  await page.getByRole("tab", { name: "Settings" }).click();
  const lowBox = page.locator('[data-testid="notification-setting"][data-kind="stock_low"]').getByRole("checkbox");
  await lowBox.click();                                       // shows the saved state once it is on the device
  await expect(lowBox).not.toBeChecked();
  await expect(page.getByText("Saved on this device.")).toBeVisible();
  await page.locator('[data-testid="notification-setting"][data-kind="po_overdue"]').getByRole("textbox").fill("2");
  await page.locator('[data-testid="notification-setting"][data-kind="po_overdue"]').getByRole("button", { name: "Save" }).click();

  // back online: the person's state and the settings reach the server once each
  await ctx.setOffline(false);
  await syncNow(page);
  const { data: n } = await admin().from("notifications").select("id,episode,resolved_at").eq("organization_id", dev.organizationId).eq("kind", "stock_low").single();
  const { data: st } = await admin().from("notification_states").select("user_id,read_episode,dismissed_episode").eq("notification_id", n!.id);
  expect(st).toEqual([{ user_id: owner.id, read_episode: 1, dismissed_episode: 1 }]);
  const { data: set } = await admin().from("notification_settings").select("kind,shop_id,enabled,threshold").eq("organization_id", dev.organizationId).order("kind");
  expect(set).toEqual([{ kind: "po_overdue", shop_id: dev.shopId, enabled: true, threshold: 2 }, { kind: "stock_low", shop_id: dev.shopId, enabled: false, threshold: null }]);
  const { data: ops } = await admin().from("sync_operations").select("type").eq("organization_id", dev.organizationId).like("type", "notification.%");
  expect(ops!.map((o) => o.type).sort()).toEqual(["notification.mark", "notification.mark", "notification.settings_set", "notification.settings_set"]);

  // the next refresh resolves it (low stock is off); the device shows it as resolved; the device's local rows were replaced
  await expect.poll(async () => {
    await syncNow(page);
    return (await admin().from("notifications").select("resolved_at").eq("id", n!.id).single()).data!.resolved_at !== null;
  }, { timeout: 150_000, intervals: [5_000, 10_000, 15_000] }).toBe(true);
  await syncNow(page);
  await page.getByRole("tab", { name: /Notifications/ }).click();
  await page.getByLabel("Show").selectOption("all");
  await expect(low.getByText("Resolved")).toBeVisible();
  const local = await page.evaluate(async (org) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(`smartshop_${org}`); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = (s: string) => new Promise<{ _op?: string }[]>((res) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); });
    const out = { states: await all("notification_states"), settings: await all("notification_settings") };
    db.close();
    return { states: out.states.length, provisional: [...out.states, ...out.settings].filter((x) => x._op).length, settings: out.settings.length };
  }, dev.organizationId);
  expect(local).toEqual({ states: 1, provisional: 0, settings: 2 });

  // notifications never changed stock
  expect(await balances()).toEqual(before);
  await ctx.close();
});
