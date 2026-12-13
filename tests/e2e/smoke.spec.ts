import { test, expect } from "@playwright/test";
import { OFFLINE_ROUTES } from "@/app/routes";
import { createOwner, launch, newProfileDir, setupThroughUi, waitSynced } from "./support";

/** Every screen renders for the Owner without a runtime error (online). Offline rendering is covered by OFF-1. */
test("every screen renders without errors", async () => {
  const { ctx, page } = await launch(newProfileDir());
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`${page.url()}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon/.test(m.text())) errors.push(`${page.url()}: ${m.text()}`); });
  const owner = await createOwner("smoke");
  await setupThroughUi(page, owner);
  await waitSynced(page);
  for (const route of OFFLINE_ROUTES.filter((r) => r !== "/setup")) {
    await page.goto(route);
    await expect(page.getByTestId("sync-indicator"), route).toBeVisible();
    await expect(page.locator("main"), route).not.toBeEmpty();
    await expect(page.getByText(/Application error|Something went wrong/i), route).toHaveCount(0);
    await page.waitForTimeout(300);
  }
  expect(errors).toEqual([]);
  await ctx.close();
});
