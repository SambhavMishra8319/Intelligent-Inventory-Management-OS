import { test, expect, type Page, type Route } from "@playwright/test";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitForServiceWorker, waitSynced } from "./support";

/**
 * TESTING.md failure injection and D14, in a real browser on the production build:
 *  - reply lost after the server committed: the resend is a duplicate, nothing doubled;
 *  - browser killed in the middle of a push: after restart everything syncs exactly once;
 *  - an offline sale larger than the server's stock is preserved, a discrepancy is opened, and a resend adds nothing.
 */
test("lost replies, a killed browser mid-sync and an oversold offline sale lose nothing and double nothing", async () => {
  const dir = newProfileDir();
  const owner = await createOwner("fail");
  let { ctx, page } = await launch(dir);
  await setupThroughUi(page, owner);
  await waitForServiceWorker(page);

  await page.goto("/locations");
  await page.getByRole("button", { name: "Add location" }).first().click();
  await page.getByLabel("Code").fill("S1");
  await page.getByLabel("Name", { exact: true }).fill("Shelf 1");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("link", { name: /S1\s*Shelf 1/ })).toBeVisible();
  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Rice Bag");
  await page.getByLabel("Selling price (₹)").fill("50");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Rice Bag" })).toBeVisible();
  await stockMove(page, "in", "10");
  await waitSynced(page);

  const { dev } = await readDevice(page);
  const a = admin();
  const { data: prod } = await a.from("products").select("id").eq("organization_id", dev.organizationId).eq("name", "Rice Bag").single();
  const { data: variant } = await a.from("product_variants").select("id").eq("product_id", prod!.id).single();
  const vid = variant!.id as string;
  expect(await serverQty(vid)).toBe(10);

  // ---- reply lost after the server committed
  let lost = 0;
  await page.route("**/rest/v1/rpc/apply_operation", async (route: Route) => {
    if (lost++ === 0) { await route.fetch(); await route.abort("failed"); } else await route.continue();
  });
  await stockMove(page, "out", "1");
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect.poll(() => lost).toBeGreaterThan(0);
  await expect.poll(() => serverQty(vid)).toBe(9);           // the server did apply it
  await page.unroute("**/rest/v1/rpc/apply_operation");
  await waitSynced(page);                                    // the resend is answered "duplicate"
  expect(await serverQty(vid)).toBe(9);
  expect(await ledgerSum(vid)).toBe(9);
  const { data: lostOp } = await a.from("sync_operations").select("op_id,status").eq("device_id", dev.deviceId).eq("type", "stock.out");
  expect(lostOp).toHaveLength(1);

  // ---- browser killed while a push is in flight
  await ctx.setOffline(true);
  await stockMove(page, "out", "1");
  await stockMove(page, "out", "1");
  await expect(page.getByTestId("pending-count")).toContainText("2 pending");
  let reached = 0;
  await page.route("**/rest/v1/rpc/apply_operation", async (route: Route) => {
    reached++;
    await route.fetch().catch(() => null);                   // the server commits the first one...
    await new Promise(() => {});                             // ...and the browser dies before the answer arrives
  });
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => reached, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(() => serverQty(vid)).toBe(8);
  await ctx.close().catch(() => null);

  ({ ctx, page } = await launch(dir));
  await page.goto("/");
  await unlock(page);
  await waitSynced(page);
  expect(await serverQty(vid)).toBe(7);
  expect(await ledgerSum(vid)).toBe(7);
  const { data: outs } = await a.from("sync_operations").select("op_id").eq("device_id", dev.deviceId).eq("type", "stock.out");
  expect(outs).toHaveLength(3);

  // ---- D14: a second device sells 5 first; this device, offline, sells 4 of the 7 it believes it has
  const ownerClient = await signIn(owner.email, "Test-password-123");
  const { data: locs } = await a.from("locations").select("id,code").eq("shop_id", dev.shopId);
  const s1 = locs!.find((l) => l.code === "S1")!.id;
  await ctx.setOffline(true);
  await page.goto("/sell");
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("Quantity").fill("4");
  await page.getByLabel("Quantity").blur();
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByTestId("complete-sale").click();
  await expect(page.getByRole("button", { name: "New bill (Enter)" })).toBeVisible();

  // meanwhile a second till (made primary for one operation) removes 5 on the server: it now holds 2
  await removeFromSecondDevice(ownerClient, dev, vid, s1, "5");
  expect(await serverQty(vid)).toBe(2);

  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("pending-count")).toContainText("0 pending", { timeout: 60_000 });
  const { data: sale } = await a.from("sales").select("id,status,document_no").eq("organization_id", dev.organizationId).single();
  expect(sale).toBeTruthy();                                   // the sale is kept
  expect(await serverQty(vid)).toBe(0);                        // never negative
  const { data: disc } = await a.from("stock_discrepancies").select("qty_short,status").eq("sale_id", sale!.id);
  expect(disc).toHaveLength(1);
  expect(Number(disc![0].qty_short)).toBe(2);
  expect(disc![0].status).toBe("open");

  // resend of the sale adds nothing; a later stock-in does not silently close the discrepancy
  const { outbox } = await readDevice(page);
  const saleOp = outbox.find((o) => o.type === "sale.complete")!;
  const devClient = await signIn(dev.email, dev.secret);
  const again = await devClient.rpc("apply_operation", { p_op: saleOp.envelope, p_device_secret: dev.secret });
  expect((again.data as { status: string }).status).toBe("duplicate");
  const { count } = await a.from("sales").select("id", { count: "exact", head: true }).eq("organization_id", dev.organizationId);
  expect(count).toBe(1);
  await stockMove(page, "in", "10");
  await waitSynced(page);
  const { data: disc2 } = await a.from("stock_discrepancies").select("status").eq("sale_id", sale!.id);
  expect(disc2![0].status).toBe("open");
  await page.goto("/stock/discrepancies");
  await expect(page.getByText("Rice Bag").first()).toBeVisible();
  await ctx.close();
});

async function stockMove(page: Page, mode: "in" | "out", qty: string) {
  await page.goto(`/stock/move?mode=${mode}`);
  const select = page.getByLabel(mode === "in" ? "Into location" : "Location");
  await select.selectOption((await select.locator("option", { hasText: "S1 — " }).first().getAttribute("value"))!);
  if (mode === "out") await page.getByLabel(/Reason/).fill("Used in shop");
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("Quantity of Rice Bag").fill(qty);
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
}

async function removeFromSecondDevice(ownerClient: Awaited<ReturnType<typeof signIn>>, dev: Record<string, string>, vid: string, loc: string, qty: string) {
  const { provisionDeviceIdentity, deviceEmail } = await import("@/lib/supabase/device-identity");
  const { makeEnvelope } = await import("@/offline/envelope");
  const { uuidv7 } = await import("@/lib/ids");
  const r = await ownerClient.rpc("register_device", { p_shop: dev.shopId, p_name: "Second till" });
  const d2 = r.data as { deviceId: string; secret: string };
  await provisionDeviceIdentity(admin(), d2.deviceId, d2.secret);
  const c2 = await signIn(deviceEmail(d2.deviceId), d2.secret);
  await ownerClient.rpc("enroll_on_device", { p_device: d2.deviceId, p_secret: d2.secret });
  await ownerClient.rpc("set_primary_device", { p_shop: dev.shopId, p_device: d2.deviceId });
  const { data: me } = await ownerClient.auth.getUser();
  const env = await makeEnvelope({ type: "stock.out", organizationId: dev.organizationId, shopId: dev.shopId, deviceId: d2.deviceId, deviceSeq: 1,
    actorUserId: me.user!.id, payload: { documentId: uuidv7(), reason: "Sold at second till", lines: [{ variantId: vid, batchId: null, locationId: loc, condition: "sellable", qty }] } });
  const res = await c2.rpc("apply_operation", { p_op: env, p_device_secret: d2.secret });
  expect((res.data as { status: string }).status).toBe("applied");
  await ownerClient.rpc("set_primary_device", { p_shop: dev.shopId, p_device: dev.deviceId });
}

async function serverQty(variantId: string) {
  const { data } = await admin().from("inventory_balances").select("qty").eq("variant_id", variantId);
  return (data ?? []).reduce((t, r) => t + Number(r.qty), 0);
}
async function ledgerSum(variantId: string) {
  const { data } = await admin().from("inventory_transactions").select("qty,from_location_id,to_location_id").eq("variant_id", variantId);
  return (data ?? []).reduce((t, r) => t + (r.to_location_id ? Number(r.qty) : 0) - (r.from_location_id ? Number(r.qty) : 0), 0);
}
