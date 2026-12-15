import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, PIN, readDevice, setupThroughUi, waitSynced } from "./support";
import { addProduct, ids, key, ledgerAndBalances, move } from "./workflow";

/**
 * Phase 2 QA, recovery through the screens (BKP-2): a laptop holding unsynced work exports an encrypted recovery file
 * from the Sync Centre and is then lost. On a replacement laptop the Owner imports the file (twice), reviews and approves.
 * The work arrives exactly once.
 */
test("recovery export on the old laptop, import and approval on a new one: applied once, a second import changes nothing", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("rec");
  const a = await launch(newProfileDir());
  await setupThroughUi(a.page, owner);
  await waitSynced(a.page);
  const { dev } = await readDevice(a.page);

  await a.ctx.setOffline(true);
  await addProduct(a.page, "Recovered Tea", "40");
  await move(a.page, "in", { to: "RCV", lines: [{ search: "Recovered", option: /Recovered Tea/, label: "Recovered Tea", qty: "7" }] });
  await expect(a.page.getByTestId("pending-count")).toContainText("2 pending");

  await a.page.goto("/sync");
  await a.page.getByRole("button", { name: "Recovery export" }).click();
  await a.page.getByLabel("Passphrase (at least 10 characters)").fill("blue shelf 2026");
  const [download] = await Promise.all([a.page.waitForEvent("download"), a.page.getByRole("button", { name: "Download" }).click()]);
  const file = join(newProfileDir(), download.suggestedFilename());
  await download.saveAs(file);
  const text = await (await import("node:fs/promises")).readFile(file, "utf8");
  expect(text).not.toContain("Recovered Tea");            // encrypted
  await a.ctx.close();                                     // the laptop is gone, nothing synced

  const oc = await signIn(owner.email, owner.password);
  expect((await oc.rpc("revoke_device", { p_device: dev.deviceId, p_status: "lost", p_reason: "Laptop stolen" })).error).toBeNull();

  // replacement laptop: register it for the existing shop
  const b = await launch(newProfileDir());
  await b.page.goto("/setup");
  await b.page.getByLabel("Email").fill(owner.email);
  await b.page.getByLabel("Password").fill(owner.password);
  await b.page.getByRole("button", { name: "Sign in" }).click();
  await b.page.getByLabel("Device name").fill("Replacement laptop");
  await b.page.getByRole("button", { name: "Register" }).click();
  await b.page.getByLabel("PIN", { exact: true }).fill(PIN);
  await b.page.getByLabel("Repeat PIN").fill(PIN);
  await b.page.getByRole("button", { name: "Save PIN" }).click();
  await expect(b.page.getByTestId("sync-indicator")).toBeVisible();

  // the Owner's online session lives in page memory only (D7): a full page load asks for the password again
  const confirmPassword = async () => {
    await b.page.getByLabel("Password").fill(owner.password);
    await b.page.getByRole("button", { name: "Continue" }).click();
  };
  const importOnce = async (expected: string) => {
    await b.page.goto("/admin/import");
    await confirmPassword();
    await b.page.getByLabel("Recovery file").setInputFiles(file);
    await b.page.getByLabel("Passphrase").fill("wrong passphrase");
    await b.page.getByRole("button", { name: "Open" }).click();
    await expect(b.page.getByText(/Wrong passphrase/)).toBeVisible();
    await b.page.getByLabel("Passphrase").fill("blue shelf 2026");
    await b.page.getByRole("button", { name: "Open" }).click();
    await expect(b.page.getByText(/^2 operation\(s\) from device A/)).toBeVisible();
    await b.page.getByRole("button", { name: "Import all for review" }).click();
    await expect(b.page.getByText(expected, { exact: true })).toHaveCount(2);
  };
  await importOnce("quarantined");
  await importOnce("duplicate");

  // nothing applied until the Owner approves
  const products = async () => (await admin().from("products").select("id", { count: "exact", head: true })
    .eq("organization_id", dev.organizationId).eq("name", "Recovered Tea")).count;
  expect(await products()).toBe(0);

  await b.page.goto("/admin/review");
  await confirmPassword();
  // a note is required for every decision, so Approve waits for it (regression: it was enabled and then refused)
  await expect(b.page.getByRole("button", { name: "Approve" }).first()).toBeDisabled();
  for (let i = 0; i < 2; i++) {
    await b.page.getByLabel("Note").first().fill("Checked against the paper day book");
    await b.page.getByRole("button", { name: "Approve" }).first().click();
    await expect(b.page.getByRole("button", { name: "Approve" })).toHaveCount(1 - i);
  }

  const { loc, variant: v } = await ids(dev.organizationId, dev.shopId);
  const stock = await ledgerAndBalances(dev.shopId);
  expect(stock.balances).toEqual({ [key(loc("RCV"), v("Recovered Tea"), "sellable")]: 7 });
  expect(stock.ledger).toEqual(stock.balances);
  expect(await products()).toBe(1);

  // the replacement device downloads the recovered work
  await b.page.goto("/stock");
  await b.page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(b.page.getByRole("row", { name: /^Recovered Tea/ })).toContainText("7");
  await b.ctx.close();
});
