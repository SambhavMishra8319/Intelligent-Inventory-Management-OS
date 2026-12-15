import { test, expect, type Page } from "@playwright/test";
import { createOwner, launch, newProfileDir, setupThroughUi, waitSynced } from "./support";
import { addLocation, addProduct, move, pickProduct, syncNow } from "./workflow";

/**
 * Counter receipt for an 80 mm thermal roll (Q7): printed offline straight after the sale, and reprinted from the bill.
 * window.print is replaced by a counter (headless Chromium has no print dialog); the print layout is then rendered to PDF
 * with the page size the app sets: one page, 80 mm wide, only the receipt. A4 label printing is not affected.
 */
const MM = 72 / 25.4;                                         // PDF points per millimetre

async function printedPdf(page: Page) {
  await page.emulateMedia({ media: "print" });
  const pdf = (await page.pdf({ preferCSSPageSize: true, printBackground: true })).toString("latin1");
  await page.emulateMedia({ media: "screen" });
  const boxes = [...pdf.matchAll(/\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
  return { pages: (pdf.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length, boxes };
}

test("receipt: offline sale prints one 80 mm page with only the receipt; reprint from the bill; labels unaffected", async () => {
  test.setTimeout(240_000);
  const owner = await createOwner("rcpt");
  const { ctx, page } = await launch(newProfileDir());
  await ctx.addInitScript(() => { (window as unknown as { __prints: number }).__prints = 0; window.print = () => { (window as unknown as { __prints: number }).__prints++; }; });
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await addLocation(page, "R1", "Rack 1");
  await addProduct(page, "Clay Cup", "40");
  await addProduct(page, "Terracotta Planter With A Rather Long Descriptive Name", "125.50");
  await move(page, "in", { to: "R1", opening: true, lines: [
    { search: "Clay", option: /^Clay Cup/, label: "Clay Cup", qty: "10" },
    { search: "Terracotta", option: /^Terracotta Planter/, label: "Terracotta Planter With A Rather Long Descriptive Name", qty: "5" }] });
  await syncNow(page);

  // offline at the counter: 3 cups and 1 planter, cash 300 given
  await ctx.setOffline(true);
  await page.goto("/sell");
  await pickProduct(page, "Clay", /^Clay Cup/);
  await page.getByLabel("Quantity").fill("3");
  await page.getByLabel("Quantity").blur();
  await pickProduct(page, "Terracotta", /^Terracotta Planter/);
  await expect(page.getByTestId("cart-total")).toHaveText("₹245.50");
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByLabel("Cash received (optional)").fill("300");
  await page.getByTestId("complete-sale").click();

  const r = page.getByTestId("receipt");
  await expect(r).toBeVisible();
  await expect(r).toContainText("BILL ");
  await expect(r.getByTestId("receipt-line")).toHaveCount(2);
  await expect(r.getByTestId("receipt-line").nth(0)).toContainText("3 × ₹40.00");
  await expect(r.getByTestId("receipt-line").nth(0)).toContainText("₹120.00");
  await expect(r.getByTestId("receipt-line").nth(1)).toContainText("Terracotta Planter With A Rather Long Descriptive Name");
  for (const t of ["TOTAL₹245.50", "CASH₹245.50", "Cash given₹300.00", "Change₹54.50", "This is a bill, not a tax invoice."])
    await expect(r).toContainText(t);
  await expect(r).not.toContainText("REPRINT");
  const width = (await r.boundingBox())!.width;
  expect(Math.abs(width - 72 * 96 / 25.4)).toBeLessThan(2);                     // 72 mm printable width

  await page.getByRole("button", { name: "Print" }).click();
  expect(await page.evaluate(() => (window as unknown as { __prints: number }).__prints)).toBe(1);
  expect(await page.evaluate(() => document.documentElement.dataset.print)).toBe("receipt");
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("#print-root")).toBeVisible();
  await expect(page.locator("#print-root")).toContainText("Change₹54.50");
  await expect(page.getByTestId("sync-indicator")).toBeHidden();                 // the app shell is not printed
  await expect(page.getByRole("button", { name: /New bill/ })).toBeHidden();
  await page.emulateMedia({ media: "screen" });
  const sale = await printedPdf(page);
  expect(sale.pages).toBe(1);
  expect(sale.boxes).toHaveLength(1);
  expect(Math.abs(sale.boxes[0][0] - 80 * MM)).toBeLessThan(1);
  expect(sale.boxes[0][1]).toBeGreaterThan(60 * MM);                            // as long as the receipt, not A4
  expect(sale.boxes[0][1]).toBeLessThan(200 * MM);
  // after printing the page is back to normal
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  expect(await page.evaluate(() => [document.documentElement.dataset.print ?? null, !!document.getElementById("print-root"), !!document.getElementById("receipt-page")]))
    .toEqual([null, false, false]);

  // reprint from Sales → the bill, still offline
  await page.goto("/sales");
  await page.locator("table").getByRole("link").first().click();
  const again = page.getByTestId("receipt");
  await expect(again).toContainText("** REPRINT **");
  await expect(again).toContainText("TOTAL₹245.50");
  await expect(again).toContainText("CASH₹245.50");
  await page.getByRole("button", { name: "Print receipt" }).click();
  const reprint = await printedPdf(page);
  expect(reprint.pages).toBe(1);
  expect(Math.abs(reprint.boxes[0][0] - 80 * MM)).toBeLessThan(1);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));

  // A4 location labels: no receipt page size
  await page.goto("/locations/labels");
  await page.getByRole("button", { name: "Print" }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.print ?? null)).toBeNull();
  const labels = await printedPdf(page);
  expect(labels.boxes.every(([w]) => Math.abs(w - 80 * MM) > 20)).toBe(true);
  await ctx.close();
});
