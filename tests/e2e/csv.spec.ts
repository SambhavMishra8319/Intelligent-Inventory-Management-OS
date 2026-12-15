import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { admin, rpc, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { addLocation, sell, syncNow } from "./workflow";
import { parseCsv } from "@/lib/csv";

/**
 * Phase 4 item "CSV download itself not exercised in the browser", and CSV import through the screen:
 * offline import with validation (a bad row is refused, nothing saved before the preview is accepted),
 * then real downloads from Products import (template), Stock, Alerts, Sales and Reports, read back from disk.
 * Every export starts with a UTF-8 BOM and neutralises formula-looking cells with a leading quote (CSV-1).
 */
const FORMULA = "=HYPERLINK(\"http://x\")";

async function download(page: Page, click: () => Promise<void>) {
  const [d] = await Promise.all([page.waitForEvent("download"), click()]);
  const raw = readFileSync((await d.path())!, "utf8");
  return { name: d.suggestedFilename(), raw, rows: parseCsv(raw) };
}

test("CSV import with validation offline, and every export downloads what the screen shows", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("csv");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await ctx.setOffline(true);
  await addLocation(page, "S1", "Shelf 1");

  // template download: header = the import columns
  await page.goto("/products/import");
  const tpl = await download(page, () => page.getByRole("button", { name: "Template" }).click());
  expect(tpl.name).toBe("products-template.csv");
  expect(tpl.raw.charCodeAt(0)).toBe(0xfeff);
  expect(tpl.rows[0]).toEqual(["name", "sku", "barcode", "price", "mrp", "category", "brand", "unit", "hsn", "min_stock", "reorder_qty", "opening_qty", "location"]);

  // import: two good rows (one named like a formula) and one bad price
  const csv = [
    "name,sku,barcode,price,mrp,category,brand,unit,hsn,min_stock,reorder_qty,opening_qty,location",
    "Clay cup,CUP-1,,40,,,,,,10,24,5,S1",
    `"${FORMULA.replace(/"/g, '""')}",FORM-1,,15,,,,,,0,0,3,S1`,
    "Broken row,BAD-1,,abc,,,,,,0,0,0,S1",
  ].join("\r\n") + "\r\n";
  await page.locator('input[type="file"]').setInputFiles({ name: "products.csv", mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") });
  await expect(page.getByText("2 of 3 rows ready")).toBeVisible();
  await page.getByRole("button", { name: "Import 2 product(s)" }).click();
  await expect(page.getByText("2 product(s) saved on this device.")).toBeVisible();

  // stock export: imported opening quantities; the formula-looking name is neutralised
  await page.goto("/stock");
  const stock = await download(page, () => page.getByRole("button", { name: "Export CSV" }).click());
  expect(stock.raw.charCodeAt(0)).toBe(0xfeff);
  expect(stock.rows[0]).toEqual(["Location", "Product", "SKU", "Condition", "Quantity", "Pending"]);
  const cup = stock.rows.find((r) => r[2] === "CUP-1")!;
  expect([cup[1], cup[3], Number(cup[4])]).toEqual(["Clay cup", "sellable", 5]);
  const form = stock.rows.find((r) => r[2] === "FORM-1")!;
  expect(form[1]).toBe("'" + FORMULA);
  expect(Number(form[4])).toBe(3);
  expect(stock.rows.some((r) => r[2] === "BAD-1")).toBe(false);

  // a sale, then the reorder suggestion for the cup (4 left, minimum 10) and the sales export
  await sell(page, { search: "Clay", option: /^Clay cup/, qty: "1", total: "₹40.00" });
  await page.goto("/alerts");
  // offline, the imported minimum (10) is known on the device: the cup (4 left) is on the low-stock list
  await expect(page.getByRole("tab", { name: /^Alerts \([1-9]/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /Clay cup/ })).toBeVisible();
  await page.getByRole("tab", { name: "Reorder suggestions" }).click();
  const reorder = await download(page, () => page.getByRole("button", { name: "Export CSV" }).click());
  expect(reorder.name).toBe("reorder.csv");
  expect(reorder.rows[0]).toEqual(["Product", "SKU", "Available+ordered", "Sold per day", "Reorder point", "Suggest", "Rule"]);
  const sug = reorder.rows.find((r) => r[1] === "CUP-1")!;
  expect(Number(sug[2])).toBe(4);
  expect(Number(sug[5])).toBeGreaterThan(0);

  await page.goto("/sales");
  const sales = await download(page, () => page.getByRole("button", { name: "Export CSV" }).click());
  expect(sales.rows.length).toBe(2);
  expect(Number(sales.rows[1][5])).toBe(40);                                      // grand total

  // online: sync, then the Sales by day report export equals the server's report
  await ctx.setOffline(false);
  await syncNow(page);
  await waitSynced(page);
  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);                       // online screens confirm the sign-in (D7)
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("button", { name: "Export CSV" })).toBeVisible();
  const rep = await download(page, () => page.getByRole("button", { name: "Export CSV" }).click());
  expect(rep.name).toMatch(/^sales-daily-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  const [, from, to] = rep.name.match(/^sales-daily-(\d{4}-\d{2}-\d{2})-(\d{4}-\d{2}-\d{2})\.csv$/)!;
  const { dev } = await readDevice(page);
  const shopId = dev.shopId;
  const ownerClient = await signIn(owner.email, owner.password);
  const server = await rpc<Record<string, unknown>[]>(ownerClient, "report_sales_daily", { p_shop: shopId, p_from: from, p_to: to });
  expect(rep.rows.slice(1).map((r) => [r[0], Number(r[1]), Number(r[2])]))
    .toEqual(server.map((r) => [String(r.day), Number(r.bills), Number(r.gross_sales)]));
  expect(server.reduce((s, r) => s + Number(r.bills), 0)).toBe(1);
  // the server holds exactly the two imported products of this shop's organization
  const { data: prods } = await admin().from("product_variants").select("sku").in("sku", ["CUP-1", "FORM-1", "BAD-1"]).eq("organization_id", dev.organizationId);
  expect(prods!.map((p) => p.sku).sort()).toEqual(["CUP-1", "FORM-1"]);
  await ctx.close();
});
