import { test, expect } from "@playwright/test";
import { OFFLINE_ROUTES } from "@/app/routes";
import { createOwner, launch, newProfileDir, setupThroughUi, unlock, waitSynced } from "./support";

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

  // wrong device clock: a warning, and work still saves and syncs (server order does not depend on the clock)
  await page.clock.install({ time: new Date(Date.now() + 3 * 3600_000) });
  await page.goto("/");
  // three hours later the 10-minute auto-lock applies: the PIN screen must appear first
  await expect(page.getByTestId("pin-input").or(page.getByTestId("sync-indicator")).first()).toBeVisible();
  await expect(page.getByTestId("pin-input")).toBeVisible();
  await unlock(page);
  await waitSynced(page);
  await expect(page.getByTestId("clock-warning")).toContainText("minutes ahead");
  await ctx.close();
});
