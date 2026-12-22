import { test, expect, type Page } from "@playwright/test";
import { createOwner, launch, newProfileDir, setupThroughUi } from "./support";

/**
 * Regression (CI run 49467689878): "Add" for a new expense category, product category or brand saves it on the
 * device and then selects it. It used to write back the whole form as it was when "Add" was clicked, so anything
 * typed while that save was running was lost (the expense amount emptied and Save stayed disabled). A slow
 * laptop shows it; here the save is held deterministically by keeping the device database busy until released.
 */

/** Starts a read-write transaction over every store of the shop database and keeps it open until release(). */
async function holdDeviceDatabase(page: Page) {
  await page.evaluate(async () => {
    const name = (await indexedDB.databases()).map((d) => d.name ?? "").find((n) => n.startsWith("smartshop_") && n !== "smartshop_registry");
    if (!name) throw new Error("no shop database");
    const db = await new Promise<IDBDatabase>((ok, fail) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
    const w = window as unknown as { __hold: boolean };
    w.__hold = true;
    const tx = db.transaction(Array.from(db.objectStoreNames), "readwrite");
    const store = tx.objectStore(db.objectStoreNames[0]);
    const spin = () => { if (w.__hold) store.count().onsuccess = spin; };
    spin();
    tx.oncomplete = () => db.close();
  });
}
const release = (page: Page) => page.evaluate(() => { (window as unknown as { __hold: boolean }).__hold = false; });

test("typing while a new category or brand is being saved keeps what was typed", async () => {
  test.setTimeout(180_000);
  const owner = await createOwner("race");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await ctx.setOffline(true);

  // expense: new category, amount and payee typed while the category is still being saved
  await page.goto("/money");
  await page.getByRole("tab", { name: "Expenses" }).click();
  await page.getByRole("button", { name: "Add expense" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("New category").fill("Refreshments");
  await holdDeviceDatabase(page);
  await dialog.getByRole("button", { name: "Add" }).click();
  await dialog.getByLabel("Amount (₹)").fill("250");
  await dialog.getByLabel("Paid to").fill("Tea stall");
  await release(page);
  await expect(dialog.getByLabel("New category")).toHaveValue("");
  await expect(dialog.getByLabel("Category", { exact: true }).locator("option:checked")).toHaveText("Refreshments");
  await expect(dialog.getByLabel("Amount (₹)")).toHaveValue("250");
  await expect(dialog.getByLabel("Paid to")).toHaveValue("Tea stall");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Tea stall" })).toBeVisible();

  // product: name typed while a new category is saved, description typed while a new brand is saved
  await page.goto("/products/edit");
  await page.getByLabel("New category").fill("Cups");
  await holdDeviceDatabase(page);
  await page.getByRole("button", { name: "Add" }).first().click();
  await page.getByLabel("Name", { exact: true }).fill("Glass tumbler");
  await release(page);
  await expect(page.getByLabel("New category")).toHaveValue("");
  await expect(page.getByLabel("Category", { exact: true }).locator("option:checked")).toHaveText("Cups");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Glass tumbler");

  await page.getByLabel("New brand").fill("Clearware");
  await holdDeviceDatabase(page);
  await page.getByRole("button", { name: "Add" }).nth(1).click();
  await page.getByLabel("Description (optional)").fill("Set of six");
  await release(page);
  await expect(page.getByLabel("New brand")).toHaveValue("");
  await expect(page.getByLabel("Brand", { exact: true }).locator("option:checked")).toHaveText("Clearware");
  await expect(page.getByLabel("Category", { exact: true }).locator("option:checked")).toHaveText("Cups");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Glass tumbler");
  await expect(page.getByLabel("Description (optional)")).toHaveValue("Set of six");

  await page.getByLabel("Selling price (₹)").first().fill("80");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Glass tumbler" })).toBeVisible();
  await ctx.close();
});

test("typing between a finished category save and the next render keeps the category", async () => {
  test.setTimeout(180_000);
  const owner = await createOwner("race2");
  const { ctx, page } = await launch(newProfileDir());
  // React schedules renders through MessagePort: holding its messages fixes the order "saved, typed, rendered" (CI run 49565434022)
  await page.addInitScript(() => {
    const post = MessagePort.prototype.postMessage as (this: MessagePort, ...a: unknown[]) => void;
    const held: [MessagePort, unknown[]][] = [];
    let on = false;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...a: unknown[]) { if (on) held.push([this, a]); else post.apply(this, a); };
    (window as unknown as { __holdRenders: (v: boolean) => void }).__holdRenders = (v) => { on = v; if (!v) for (const [p, a] of held.splice(0)) post.apply(p, a); };
  });
  await setupThroughUi(page, owner);
  await page.goto("/money");
  await page.getByRole("tab", { name: "Expenses" }).click();
  await page.getByRole("button", { name: "Add expense" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("New category").fill("Refreshments");
  const add = await dialog.getByRole("button", { name: "Add" }).elementHandle();
  const amount = await dialog.getByLabel("Amount (₹)").elementHandle();
  await page.evaluate(async ([addEl, amountEl]) => {
    const hold = (window as unknown as { __holdRenders: (v: boolean) => void }).__holdRenders;
    const saved = new Promise((r) => window.addEventListener("smartshop:saved", r, { once: true }));
    hold(true);
    (addEl as HTMLButtonElement).click();
    await saved;
    await new Promise((r) => setTimeout(r, 100));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(amountEl, "250");
    amountEl!.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    hold(false);
  }, [add, amount]);
  await expect(dialog.getByLabel("Category", { exact: true }).locator("option:checked")).toHaveText("Refreshments");
  await expect(dialog.getByLabel("Amount (₹)")).toHaveValue("250");
  await expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
  await ctx.close();
});
