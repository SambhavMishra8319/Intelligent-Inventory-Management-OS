import { test, expect } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitForServiceWorker, waitSynced } from "./support";
import { ledgerAndBalances, pickLocation, pickProduct, sell, syncNow } from "./workflow";

const MILK = { search: "Milk", option: /Milk 1L/ };

/** D63: a batch-tracked product offline — a known batch number is reused, a sale lowers the stock shown, the server agrees. */
test("batches offline: typed batch numbers, first expiry first at the till, damaged stock by batch", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("batch");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await waitForServiceWorker(page);
  const { dev } = await readDevice(page);
  await ctx.setOffline(true);

  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Milk 1L");
  await page.getByLabel("Track batches").check();
  await page.getByLabel("Track expiry dates").check();
  await page.getByLabel("Selling price (₹)").first().fill("30");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Milk 1L" })).toBeVisible();

  // B2 (later expiry) 7, then B1 (earlier) 2, then B1 typed again 1
  for (const [no, expiry, qty] of [["B2", "2030-06-30", "7"], ["B1", "2030-01-31", "2"], ["B1", "", "1"]]) {
    await page.goto("/stock/move?mode=in");
    await pickLocation(page, "Into location", "RCV");
    await pickProduct(page, MILK.search, MILK.option);
    await page.getByLabel("New batch number").fill(no);
    await page.getByLabel("Quantity of Milk 1L").fill(qty);
    if (no === "B2") {   // D64: a new batch cannot be saved without its date; B1 typed again needs none
      await expect(page.getByText(/batch B2: enter the expiry date/).first()).toBeVisible();
      await expect(page.getByTestId("save-movement")).toBeDisabled();
    }
    if (expiry) await page.getByLabel("Expiry date").fill(expiry);
    await page.getByTestId("save-movement").click();
    await expect(page.getByText("Saved on this device").first()).toBeVisible();
  }

  await sell(page, { ...MILK, qty: "4", total: "₹120.00" });
  await page.goto("/sell");
  await page.getByTestId("product-search").fill("Milk");
  await expect(page.getByRole("option", { name: MILK.option })).toContainText("6 in stock");

  await page.goto("/stock/move?mode=condition");
  await pickLocation(page, "Location", "RCV");
  await page.getByLabel("Reason").fill("Leaking");
  await pickProduct(page, MILK.search, MILK.option);
  await page.getByLabel("Batch").selectOption({ label: "B2 (exp 2030-06-30) — 6 here" });
  await page.getByLabel("Quantity of Milk 1L").fill("1");
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
  await page.goto("/stock/write-off");
  await pickLocation(page, "Location", "RCV");
  await pickProduct(page, MILK.search, MILK.option);
  await expect(page.getByLabel("Batch").locator("option", { hasText: "B2" })).toHaveText("B2 (exp 2030-06-30) — 1 damaged here");

  // D64: the date of a recorded batch can be corrected offline
  await page.goto("/products");
  await page.getByRole("link", { name: "Milk 1L" }).click();
  await page.getByRole("button", { name: "Change expiry date of batch B2" }).click();
  await page.getByLabel("Expiry date of batch B2").fill("2030-07-31");
  await page.getByRole("button", { name: "Save date" }).click();
  await expect(page.getByTestId("batches")).toContainText("2030-07-31");

  await ctx.setOffline(false);
  await syncNow(page);
  const { data: batches } = await admin().from("batches").select("id,batch_no,expiry_date").eq("organization_id", dev.organizationId).order("batch_no");
  expect(batches!.map((b) => b.batch_no)).toEqual(["B1", "B2"]);
  expect(batches!.map((b) => b.expiry_date)).toEqual(["2030-01-31", "2030-07-31"]);
  const { ledger, balances } = await ledgerAndBalances(dev.shopId);
  expect(balances).toEqual(ledger);
  expect(Object.entries(balances).map(([k, q]) => [k.split("|")[2], k.split("|")[3], q]).sort()).toEqual([[batches![1].id, "damaged", 1], [batches![1].id, "sellable", 5]].sort());

  // D65: a returned pack goes back into its batch; a count tells batches apart and accepts a batch found there
  await ctx.setOffline(true);
  await page.goto("/sales");
  await page.getByRole("link", { name: /000001$/ }).first().click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Milk 1L").fill("1");
  await page.getByLabel("Reason").fill("Not needed");
  await expect(page.getByText("Choose the batch printed on the returned pack.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save return" })).toBeDisabled();
  await page.getByLabel("Batch of returned Milk 1L").selectOption({ label: "B1 (exp 2030-01-31)" });
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved").first()).toBeVisible();

  await page.goto("/stock/count");
  await pickLocation(page, "Location", "RCV");
  await expect(page.getByLabel("Counted Milk 1L batch B1", { exact: true })).toBeVisible();
  await page.getByLabel("Counted Milk 1L batch B2", { exact: true }).fill("4");
  await page.getByRole("button", { name: /Save count \(1 line, 1 difference\)/ }).click();
  await expect(page.getByText("Count saved on this device.").first()).toBeVisible();

  await ctx.setOffline(false);
  await syncNow(page);
  const after = await ledgerAndBalances(dev.shopId);
  expect(after.balances).toEqual(after.ledger);
  expect(Object.entries(after.balances).map(([k, q]) => [k.split("|")[2], k.split("|")[3], q]).sort())
    .toEqual([[batches![0].id, "sellable", 1], [batches![1].id, "damaged", 1], [batches![1].id, "sellable", 4]].sort());
  await ctx.close();
});
