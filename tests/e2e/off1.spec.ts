import { test, expect, type Page } from "@playwright/test";
import { admin, signIn, PASSWORD } from "../db/helpers";
import { OFFLINE_ROUTES } from "@/app/routes";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitForServiceWorker, waitSynced } from "./support";
import { provisionDeviceIdentity, deviceEmail } from "@/lib/supabase/device-identity";
import { uuidv7 } from "@/lib/ids";
import { makeEnvelope } from "@/offline/envelope";

/**
 * TESTING.md OFF-1 (13 steps) and the service worker acceptance (D15), on the production build with a real
 * on-disk Chromium profile: real disconnection, full browser restart, reconnection, duplicate sends and a conflict.
 */
test("OFF-1: offline work survives restart and syncs exactly once; conflicts are explained and resolvable", async () => {
  const dir = newProfileDir();
  const owner = await createOwner("off1");
  let { ctx, page } = await launch(dir);

  // ---- 1. open online, set up, sync
  await setupThroughUi(page, owner);
  await waitForServiceWorker(page);
  await addLocation(page, "S1", "Shelf 1");
  await addLocation(page, "S2", "Shelf 2");
  await waitSynced(page);
  const { dev } = await readDevice(page);

  // ---- 2. disconnect
  await ctx.setOffline(true);
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", /Offline|Pending/);

  // ---- 3. add a product offline
  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Offline Soap");
  await page.getByLabel("Selling price (₹)").fill("40");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Offline Soap" })).toBeVisible();
  await expect(page.getByTestId("pending-count")).toContainText("1 pending");

  // ---- 4. stock in 20 at Shelf 1
  await moveStock(page, "in", { to: "S1", product: "Offline Soap", qty: "20" });
  await expect(page.getByTestId("pending-count")).toContainText("2 pending");

  // ---- 5. transfer 5 to Shelf 2
  await moveStock(page, "transfer", { from: "S1", to: "S2", product: "Offline Soap", qty: "5" });
  await expect(page.getByTestId("pending-count")).toContainText("3 pending");
  await expectStock(page, "Offline Soap", { S1: "15", S2: "5" });

  // ---- 6. close the browser fully and reopen offline
  await ctx.close();
  ({ ctx, page } = await launch(dir, true));
  const first = await page.goto("/");
  expect(first?.fromServiceWorker()).toBe(true);
  await unlock(page);

  // ---- 7. everything is still there
  await expect(page.getByTestId("pending-count")).toContainText("3 pending");
  await expectStock(page, "Offline Soap", { S1: "15", S2: "5" });

  // D15: every operational route opens directly while offline, including query-string ids
  for (const route of [...OFFLINE_ROUTES.filter((r) => r !== "/setup"), "/products/view?id=" + uuidv7(), "/locations/view?id=" + uuidv7()]) {
    const r = await page.goto(route);
    expect(r?.status(), route).toBe(200);
    expect(r?.fromServiceWorker(), route).toBe(true);
    await expect(page.getByTestId("sync-indicator"), route).toBeVisible();
  }

  // ---- 8/9. restore the connection: sync starts by itself and finishes
  await page.goto("/stock");
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Synced", { timeout: 60_000 });
  await expect(page.getByTestId("pending-count")).toContainText("0 pending");

  // ---- 10. the server agrees; the ledger sums to the balances
  const a = admin();
  const { data: prod } = await a.from("products").select("id").eq("organization_id", dev.organizationId).eq("name", "Offline Soap").single();
  const { data: variant } = await a.from("product_variants").select("id").eq("product_id", prod!.id).single();
  const { data: locs } = await a.from("locations").select("id,code").eq("shop_id", dev.shopId);
  const loc = (code: string) => locs!.find((l) => l.code === code)!.id;
  expect(await serverQty(variant!.id, loc("S1"))).toBe(15);
  expect(await serverQty(variant!.id, loc("S2"))).toBe(5);
  expect(await ledgerQty(variant!.id, loc("S1"))).toBe(15);
  expect(await ledgerQty(variant!.id, loc("S2"))).toBe(5);
  const ledgerRows = await countLedger(variant!.id);

  // ---- 11. re-send all three: duplicate, no new ledger rows
  const { outbox } = await readDevice(page);
  const devClient = await signIn(dev.email, dev.secret);
  const resent = outbox.filter((o) => ["product.create", "stock.in", "stock.transfer"].includes(o.type));
  expect(resent).toHaveLength(3);
  for (const o of resent) {
    const { data, error } = await devClient.rpc("apply_operation", { p_op: o.envelope, p_device_secret: dev.secret });
    expect(error).toBeNull();
    expect((data as { status: string }).status).toBe("duplicate");
  }
  expect(await countLedger(variant!.id)).toBe(ledgerRows);

  // ---- 12. a second device removes 12 from Shelf 1 while this one has a queued removal of 10
  await ctx.setOffline(true);
  await moveStock(page, "out", { from: "S1", product: "Offline Soap", qty: "10", reason: "Damaged in storage" });
  const ownerClient = await signIn(owner.email, PASSWORD);
  const second = await ownerClient.rpc("register_device", { p_shop: dev.shopId, p_name: "Test device 2" });
  const d2 = second.data as { deviceId: string; secret: string };
  await provisionDeviceIdentity(a, d2.deviceId, d2.secret);
  const d2Client = await signIn(deviceEmail(d2.deviceId), d2.secret);
  await ownerClient.rpc("enroll_on_device", { p_device: d2.deviceId, p_secret: d2.secret });
  expect((await ownerClient.rpc("set_primary_device", { p_shop: dev.shopId, p_device: d2.deviceId })).error).toBeNull();
  const env = await makeEnvelope({ type: "stock.out", organizationId: dev.organizationId, shopId: dev.shopId, deviceId: d2.deviceId, deviceSeq: 1,
    actorUserId: owner.id, payload: { documentId: uuidv7(), reason: "Second device", lines: [{ variantId: variant!.id, batchId: null, locationId: loc("S1"), condition: "sellable", qty: "12" }] } });
  const r12 = await d2Client.rpc("apply_operation", { p_op: env, p_device_secret: d2.secret });
  expect((r12.data as { status: string }).status).toBe("applied");
  expect((await ownerClient.rpc("set_primary_device", { p_shop: dev.shopId, p_device: dev.deviceId })).error).toBeNull();

  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Needs attention", { timeout: 60_000 });
  expect(await serverQty(variant!.id, loc("S1"))).toBe(3);

  // ---- 13. Sync Centre explains it; retry, correct and discard all work
  await page.goto("/sync");
  await expect(page.getByText("The server had less stock at the source than this entry needs.")).toBeVisible();
  await expect(page.getByText("Server has 3")).toBeVisible();
  await page.getByRole("button", { name: "Retry as is" }).click();
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(page.getByText("The server had less stock at the source than this entry needs.")).toBeVisible();
  expect(await serverQty(variant!.id, loc("S1"))).toBe(3);
  await page.getByRole("button", { name: "Change quantities" }).click();
  await page.getByLabel("Line 1 (qty)").fill("3");
  await page.getByRole("button", { name: "Resubmit" }).click();
  await waitSynced(page);
  expect(await serverQty(variant!.id, loc("S1"))).toBe(0);

  await ctx.setOffline(true);
  await moveStock(page, "out", { from: "S2", product: "Offline Soap", qty: "6", reason: "Expired" });
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Needs attention", { timeout: 60_000 });
  await page.goto("/sync");
  await page.getByRole("button", { name: "Discard" }).click();
  await page.getByLabel("Reason").fill("Counted wrongly");
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("tab", { name: "Recently synced" }).click();
  await expect(page.getByText("discarded").first()).toBeVisible();
  expect(await serverQty(variant!.id, loc("S2"))).toBe(5);
  expect(await ledgerQty(variant!.id, loc("S1"))).toBe(await serverQty(variant!.id, loc("S1")));
  expect(await ledgerQty(variant!.id, loc("S2"))).toBe(await serverQty(variant!.id, loc("S2")));
  await ctx.close();
});

async function addLocation(page: Page, code: string, name: string) {
  await page.goto("/locations");
  await page.getByRole("button", { name: "Add location" }).first().click();
  await page.getByLabel("Code").fill(code);
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("link", { name: new RegExp(`${code}\\s*${name}`) })).toBeVisible();
}

async function pickLocation(page: Page, label: string, code: string) {
  const select = page.getByLabel(label);
  const value = await select.locator("option", { hasText: `${code} — ` }).first().getAttribute("value");
  await select.selectOption(value!);
}

async function moveStock(page: Page, mode: "in" | "transfer" | "out", o: { from?: string; to?: string; product: string; qty: string; reason?: string }) {
  await page.goto(`/stock/move?mode=${mode}`);
  if (mode === "in") await pickLocation(page, "Into location", o.to!);
  if (mode === "transfer") { await pickLocation(page, "From", o.from!); await pickLocation(page, "To", o.to!); }
  if (mode === "out") await pickLocation(page, "Location", o.from!);
  if (o.reason) await page.getByLabel(/Reason/).fill(o.reason);
  await page.getByTestId("product-search").fill(o.product);
  await page.getByRole("option", { name: new RegExp(o.product) }).click();
  await page.getByLabel(`Quantity of ${o.product}`).fill(o.qty);
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
}

async function expectStock(page: Page, product: string, byCode: Record<string, string>) {
  await page.goto("/stock");
  await page.getByRole("tab", { name: "By location" }).click();
  for (const [code, qty] of Object.entries(byCode)) {
    const row = page.getByRole("row").filter({ hasText: product }).filter({ hasText: code });
    await expect(row.locator("td").nth(3)).toContainText(qty);
  }
}

async function serverQty(variantId: string, locationId: string) {
  const { data } = await admin().from("inventory_balances").select("qty").eq("variant_id", variantId).eq("location_id", locationId);
  return (data ?? []).reduce((t, r) => t + Number(r.qty), 0);
}
async function ledgerQty(variantId: string, locationId: string) {
  const { data } = await admin().from("inventory_transactions").select("qty,from_location_id,to_location_id").eq("variant_id", variantId);
  return (data ?? []).reduce((t, r) => t + (r.to_location_id === locationId ? Number(r.qty) : 0) - (r.from_location_id === locationId ? Number(r.qty) : 0), 0);
}
async function countLedger(variantId: string) {
  const { count } = await admin().from("inventory_transactions").select("id", { count: "exact", head: true }).eq("variant_id", variantId);
  return count ?? 0;
}
