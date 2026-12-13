import { test, expect, type Page } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitForServiceWorker, waitSynced } from "./support";

/**
 * Reservations in a real browser: made offline, kept across a browser restart, synced through a lost reply
 * (no duplicate), enforced at the till (reserved stock cannot go to another customer), fulfilled by a sale,
 * and cancelled with a reason.
 */
test("offline reservation survives restart and a lost reply, blocks other sales, and is fulfilled by the customer's sale", async () => {
  const dir = newProfileDir();
  const owner = await createOwner("resv");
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
  await page.goto("/customers");
  await page.getByRole("button", { name: "Add customer" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Asha Rao");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Asha Rao").first()).toBeVisible();
  await page.goto("/stock/move?mode=in");
  const into = page.getByLabel("Into location");
  await into.selectOption((await into.locator("option", { hasText: "S1 — " }).first().getAttribute("value"))!);
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("Quantity of Rice Bag").fill("10");
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
  await waitSynced(page);
  const { dev } = await readDevice(page);
  const a = admin();

  // ---- offline: reserve 4 for Asha
  await ctx.setOffline(true);
  await page.goto("/stock/reservations");
  await page.getByRole("button", { name: "New reservation" }).click();
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  const from = page.getByLabel("From location");
  await from.selectOption((await from.locator("option", { hasText: "S1 — " }).first().getAttribute("value"))!);
  await expect(page.getByTestId("reserve-availability")).toContainText("Free to reserve10");
  await page.getByLabel("Quantity").fill("11");
  await page.getByLabel("Customer").selectOption({ label: "Asha Rao" });
  await page.getByRole("button", { name: "Reserve" }).click();
  await expect(page.getByText("Only 10 is free to reserve here.")).toBeVisible();          // checked on the device too
  await page.getByLabel("Quantity").fill("4");
  await page.getByRole("button", { name: "Reserve" }).click();
  await expect(page.getByText("Reserved. Saved on this device.")).toBeVisible();
  await expect(page.getByTestId("reservation-row")).toHaveCount(1);
  await expect(page.getByTestId("reservation-row")).toContainText("pending");

  // ---- browser restart while offline: the reservation and its operation are still there
  await ctx.close();
  ({ ctx, page } = await launch(dir, true));
  await page.goto("/");
  await unlock(page);
  let { outbox } = await readDevice(page);
  expect(outbox.filter((o) => o.type === "reservation.create" && o.status === "pending")).toHaveLength(1);
  await page.goto("/stock");
  const row = page.getByRole("row", { name: /Rice Bag/ });
  await expect(row).toContainText("10");        // physical
  await expect(row.getByRole("link", { name: "4" })).toBeVisible();   // reserved
  await expect(row).toContainText("6");         // available

  // ---- the till: reserved stock is not for other customers
  await page.goto("/sell");
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("Quantity").fill("7");
  await page.getByLabel("Quantity").blur();
  await expect(page.getByText("Reserved for other customers")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pay (F9)" })).toBeDisabled();
  await page.getByLabel("Quantity").fill("6");
  await page.getByLabel("Quantity").blur();
  await expect(page.getByText("Reserved for other customers")).toBeHidden();
  // Asha collects her reserved order in the same bill
  await page.getByRole("button", { name: /Reserved orders/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("cart-line")).toHaveCount(2);
  await expect(page.getByText("reserved order", { exact: true })).toBeVisible();
  await expect(page.getByText("Reserved for other customers")).toBeHidden();
  await expect(page.getByTestId("cart-total")).toHaveText("₹500.00");
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByTestId("complete-sale").click();
  await expect(page.getByText("This is a bill, not a tax invoice.")).toBeVisible();

  // ---- reconnect; the first reply for the reservation is lost after the server saved it
  let lost = 0;
  await page.route("**/rest/v1/rpc/apply_operation", async (route) => {
    const body = route.request().postDataJSON() as { p_op: { type: string } };
    if (body.p_op.type === "reservation.create" && lost === 0) {
      lost++;
      await route.fetch();          // the server applies it…
      await route.abort("failed");  // …but the device never hears back
      return;
    }
    await route.continue();
  });
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Synced", { timeout: 90_000 });
  expect(lost).toBe(1);
  ({ outbox } = await readDevice(page));
  expect(outbox.filter((o) => o.status !== "synced")).toEqual([]);

  const { data: rs } = await a.from("stock_reservations").select("id,status,qty,fulfilled_qty,customer_id").eq("shop_id", dev.shopId);
  expect(rs).toHaveLength(1);                                       // exactly one, despite the resend
  expect([rs![0].status, Number(rs![0].qty), Number(rs![0].fulfilled_qty)]).toEqual(["fulfilled", 0, 4]);
  const { data: sale } = await a.from("sales").select("issues,grand_total").eq("shop_id", dev.shopId).single();
  expect(sale!.issues).toEqual([]);
  expect(Number(sale!.grand_total)).toBe(500);
  const { data: bal } = await a.from("inventory_balances").select("qty").eq("shop_id", dev.shopId);
  expect(bal!.reduce((t, r) => t + Number(r.qty), 0)).toBe(0);
  const { data: ev } = await a.from("stock_reservation_events").select("event").eq("reservation_id", rs![0].id).order("created_at");
  expect(ev!.map((e) => e.event)).toEqual(["created", "fulfilled"]);

  // ---- online: reserve again, then cancel with a reason
  await page.unroute("**/rest/v1/rpc/apply_operation");
  await addStock(page, "3");
  await page.goto("/stock/reservations?new=1");
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("From location").selectOption((await page.getByLabel("From location").locator("option", { hasText: "S1 — " }).first().getAttribute("value"))!);
  await page.getByLabel("Quantity").fill("2");
  await page.getByLabel("Order reference").fill("PHONE-17");
  await page.getByRole("button", { name: "Reserve" }).click();
  await page.getByRole("link", { name: "Rice Bag" }).click();
  await expect(page.getByTestId("stock-split")).toContainText("3");
  await page.getByRole("button", { name: "Cancel reservation" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Cancel reservation" })).toBeDisabled();
  await page.getByLabel("Reason").fill("Customer changed mind");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel reservation" }).click();
  await expect(page.getByText("Cancelled. Saved on this device.")).toBeVisible();
  await waitSynced(page);
  const { data: r2 } = await a.from("stock_reservations").select("status,close_reason").eq("shop_id", dev.shopId).eq("reference", "PHONE-17").single();
  expect(r2).toEqual({ status: "cancelled", close_reason: "Customer changed mind" });
  await ctx.close();
});

async function addStock(page: Page, qty: string) {
  await page.goto("/stock/move?mode=in");
  const into = page.getByLabel("Into location");
  await into.selectOption((await into.locator("option", { hasText: "S1 — " }).first().getAttribute("value"))!);
  await page.getByTestId("product-search").fill("Rice Bag");
  await page.getByRole("option", { name: /Rice Bag/ }).click();
  await page.getByLabel("Quantity of Rice Bag").fill(qty);
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
}
