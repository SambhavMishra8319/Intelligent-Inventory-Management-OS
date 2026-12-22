import { test, expect } from "@playwright/test";
import { createOwner, launch, newProfileDir, setupThroughUi, waitForServiceWorker, waitSynced } from "./support";

/**
 * Regression (D62): when Next's request for page data failed, links and "save, then open the record" stayed on the
 * old screen (CI run 49565434022), and the "Saved" message was lost when the browser did load the next page.
 */
for (const [name, offline] of [["browser offline", true], ["browser online but the server does not answer", false]] as const) {
  test(`screens open and the saved message stays: ${name}`, async () => {
    test.setTimeout(180_000);
    const owner = await createOwner("nav");
    const { ctx, page } = await launch(newProfileDir());
    await setupThroughUi(page, owner);
    await waitSynced(page);
    await waitForServiceWorker(page);
    if (offline) await ctx.setOffline(true);
    else await ctx.route((u) => u.searchParams.has("_rsc"), (r) => r.abort());

    await page.goto("/");
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Purchases" }).click();
    await expect(page.getByRole("heading", { name: "Purchases", level: 1 })).toBeVisible();

    await page.goto("/products/edit");
    await page.getByLabel("Name", { exact: true }).fill("Offline lamp");
    await page.getByLabel("Selling price (₹)").first().fill("80");
    await page.getByTestId("save-product").click();
    await expect(page.getByRole("heading", { name: "Offline lamp" })).toBeVisible();
    if (offline) await expect(page.getByText("Saved on this device.").first()).toBeVisible();
    await ctx.close();
  });
}
