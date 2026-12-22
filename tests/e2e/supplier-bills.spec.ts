import { test, expect } from "@playwright/test";
import { deflateSync, crc32 } from "node:zlib";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitForServiceWorker, waitSynced } from "./support";
import { addLocation, ids, pickLocation, pickProduct, sell, syncNow } from "./workflow";

const SOAP = { search: "Neem", option: /Neem Soap/, label: "Neem Soap" };
const PASS = "long cost passphrase";

/** A small valid PNG, one colour. */
function png(size: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 2;
  const rows = Buffer.concat(Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0x55)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("offline: product with a photo, goods received with their supplier bill, a part payment, stock alerts — all correct after sync", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("bills");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await waitForServiceWorker(page);
  const { dev } = await readDevice(page);
  const a = admin();
  await addLocation(page, "S1", "Shelf 1");
  await page.goto("/settings/vault");
  await page.getByLabel("New passphrase").fill(PASS);
  await page.getByLabel("Repeat passphrase").fill(PASS);
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock cost data" })).toBeVisible();
  await ctx.setOffline(true);

  // ---- a product with a photo and a minimum; an untouched form does not complain
  await page.goto("/products/edit");
  await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
  await expect(page.getByText("Product name is required.")).toHaveCount(0);
  await page.getByLabel("Selling price (₹)").first().fill("80");
  await expect(page.getByText("Product name is required.")).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Neem Soap");
  await page.getByLabel("Minimum stock").fill("5");
  await page.getByLabel("Reorder quantity").fill("24");
  await page.getByLabel("Photo (optional)").setInputFiles({ name: "soap.png", mimeType: "image/png", buffer: png(8) });
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Neem Soap" })).toBeVisible();
  const productUrl = page.url();
  const photo = page.getByRole("img", { name: "Neem Soap" });
  const shown = () => photo.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth);
  await expect.poll(shown).toBe(8);                                            // from this device, before any upload

  // ---- goods in with their cost and the supplier's bill
  await page.goto("/suppliers");
  await page.getByRole("button", { name: "Add supplier" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Herbal Mills");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Herbal Mills").first()).toBeVisible();
  await page.goto("/purchases/receive");
  await page.getByLabel("Supplier", { exact: true }).selectOption({ label: "Herbal Mills" });
  await pickLocation(page, "Into location", "S1");
  await page.getByLabel("Cost passphrase").fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  await pickProduct(page, SOAP.search, SOAP.option);
  await page.getByLabel("Quantity").fill("20");
  await page.getByLabel("Unit cost").fill("50");
  await page.getByText("Supplier invoice (optional, encrypted)").click();
  await page.getByLabel("Invoice number").fill("HM-118");
  await expect(page.getByRole("button", { name: "Save receipt" })).toBeDisabled();       // a half-entered bill is not dropped
  await page.getByLabel("Invoice amount").fill("1180");
  await page.getByLabel("Tax amount").fill("180");
  await page.getByRole("button", { name: "Save receipt" }).click();
  await page.waitForURL(/\/purchases$/);

  // ---- owed at once, then part of it is paid; a double-click pays once
  await page.goto("/money");
  await page.getByRole("tab", { name: "Supplier bills" }).click();
  await page.getByLabel("Cost passphrase").fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  const owed = page.getByRole("row", { name: /Herbal Mills.*Record payment/ });
  await expect(owed).toContainText("₹1,180.00");
  await expect(owed).toContainText("includes entries waiting to sync");
  await owed.getByRole("button", { name: "Record payment" }).click();
  await page.getByLabel("Amount (₹)").fill("500");
  await page.getByLabel("Method").selectOption("upi");
  await page.getByLabel("Reference").fill("UPI-77");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).dblclick();
  await expect(page.getByText("Saved (encrypted) on this device.").first()).toBeVisible();
  await expect(owed).toContainText("₹680.00");

  // ---- selling down to the minimum raises the alert, and an order suggestion
  await page.goto("/alerts");
  await expect(page.getByText("Nothing needs attention")).toBeVisible();
  await sell(page, { ...SOAP, qty: "16", total: "₹1,280.00" });
  await page.goto("/alerts");
  await expect(page.getByRole("row", { name: /low stock.*Neem Soap: 4 left \(minimum 5\)/ })).toContainText("24");
  await page.getByRole("tab", { name: "Reorder suggestions" }).click();
  await expect(page.getByRole("row", { name: /Neem Soap/ })).toContainText("24");
  await sell(page, { ...SOAP, qty: "4", total: "₹320.00" });
  await page.goto("/alerts");
  await expect(page.getByRole("row", { name: /out of stock.*Neem Soap is out of stock/ })).toBeVisible();
  await page.getByRole("row", { name: /Neem Soap is out of stock/ }).getByRole("link", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: "Neem Soap" })).toBeVisible();

  // ---- everything reaches the server: stock with the device, cost data only with the owner's own sign-in
  await ctx.setOffline(false);
  await page.goto("/settings/vault");
  await page.getByLabel("Cost passphrase").fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sync cost data now" }).click();
  await syncNow(page);
  const { variant } = await ids(dev.organizationId, dev.shopId);
  const { data: inv } = await a.from("purchase_invoices").select("invoice_no,amount,tax_amount").eq("organization_id", dev.organizationId);
  expect(inv!.map((i) => [i.invoice_no, Number(i.amount), Number(i.tax_amount)])).toEqual([["HM-118", 1180, 180]]);
  const { data: paid } = await a.from("supplier_payments").select("amount,method,reference").eq("organization_id", dev.organizationId);
  expect(paid!.map((p) => [Number(p.amount), p.method, p.reference])).toEqual([[500, "upi", "UPI-77"]]);
  expect(Number((await a.from("variant_costs").select("avg_cost").eq("shop_id", dev.shopId).eq("variant_id", variant("Neem Soap")).single()).data!.avg_cost)).toBe(50);

  // the money screen now shows the server's rows, counted once
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Money" }).click();
  await page.getByRole("tab", { name: "Supplier bills" }).click();
  await expect(owed).toContainText("₹680.00");
  await expect(owed).not.toContainText("waiting to sync");

  // ---- the photo was uploaded, and is now shown from the server
  const { data: p } = await a.from("products").select("image_path").eq("organization_id", dev.organizationId).single();
  const file = await a.storage.from("product-images").download(p!.image_path as string);
  expect(file.error).toBeNull();
  expect(Buffer.from(await file.data!.arrayBuffer()).equals(png(8))).toBe(true);
  await page.goto(productUrl);
  await expect(photo).toHaveAttribute("src", /^http/);
  await expect.poll(shown).toBe(8);
  await ctx.close();
});
