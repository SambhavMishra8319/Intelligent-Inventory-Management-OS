import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { BASE, createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitForServiceWorker, waitSynced } from "./support";
import { addLocation, ids } from "./workflow";
import { blankVideo, ean13, ean13Video, qrVideo } from "./fake-camera";

/**
 * Scanning (Phase 4 "QR location labels and camera scan"), offline, through the real camera path: Chromium's fake camera
 * plays a picture of a location QR label, then of an EAN-13 product barcode; ZXing decodes it in the page and the Scan
 * screen opens the location or product. A refused camera permission shows its message, and typing or a USB scanner
 * (keyboard input) still works. Not covered: a physical camera and its focus/lighting (manual check on the shop laptop).
 */
async function launchWithCamera(dir: string, video: string | null): Promise<{ ctx: BrowserContext; page: Page }> {
  const args = video ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${video}`]
    : ["--use-fake-device-for-media-stream", "--deny-permission-prompts"];
  const ctx = await chromium.launchPersistentContext(dir, { baseURL: BASE, offline: true, viewport: { width: 1360, height: 900 }, serviceWorkers: "allow",
    args, permissions: video ? ["camera"] : [] });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page };
}

test("scan: QR shelf label and EAN-13 barcode through the camera offline; refused permission; typed fallback", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("scan");
  const dir = newProfileDir();
  let { ctx, page } = await launch(dir);
  await setupThroughUi(page, owner);
  await waitForServiceWorker(page);
  await waitSynced(page);
  await addLocation(page, "R1", "Rack 1");
  await addLocation(page, "R2", "Rack 2");
  const code = ean13("890123456789");
  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Copper Bottle");
  await page.getByLabel("Selling price (₹)").first().fill("450");
  await page.getByLabel("Add barcodes").fill(code);
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Copper Bottle" })).toBeVisible();
  await waitSynced(page);
  const { dev } = await readDevice(page);
  const I = await ids(dev.organizationId, dev.shopId);
  const R2 = I.loc("R2");
  const productId = new URL(page.url()).searchParams.get("id") ?? "";
  expect(productId).not.toBe("");
  await ctx.close();

  const videos = mkdtempSync(join(tmpdir(), "smartshop-cam-"));
  const qr = join(videos, "label.y4m"), bar = join(videos, "barcode.y4m"), blank = join(videos, "blank.y4m");
  blankVideo(blank);
  qrVideo(qr, `${BASE}/scan?l=${R2}`);                                          // the text the labels page encodes
  ean13Video(bar, code);

  // 1. offline, camera on a shelf label → Rack 2
  ({ ctx, page } = await launchWithCamera(dir, qr));
  await page.goto("/scan");
  await unlock(page);
  await page.getByRole("button", { name: "Scan with camera" }).click();
  await expect(page).toHaveURL(new RegExp(`/locations/view\\?id=${R2}`), { timeout: 30_000 });
  await ctx.close();

  // 2. offline, camera on the product's barcode → the product
  ({ ctx, page } = await launchWithCamera(dir, bar));
  await page.goto("/scan");
  await unlock(page);
  await page.getByRole("button", { name: "Scan with camera" }).click();
  await expect(page).toHaveURL(new RegExp(`/products/view\\?id=${productId}`), { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Copper Bottle" })).toBeVisible();
  await ctx.close();

  // regression: the visible preview shows the camera while nothing is decoded (it used to stay black, unattached)
  ({ ctx, page } = await launchWithCamera(dir, blank));
  await page.goto("/scan");
  await unlock(page);
  await page.getByRole("button", { name: "Scan with camera" }).click();
  await expect.poll(() => page.getByTestId("camera-preview").evaluate((v: HTMLVideoElement) => [!!v.srcObject, v.videoWidth, v.paused]),
    { timeout: 15_000 }).toEqual([true, 640, false]);
  await expect(page).toHaveURL(/\/scan$/);
  await ctx.close();

  // 3. camera permission refused: the message, then the typed / USB-scanner fallback, all offline
  ({ ctx, page } = await launchWithCamera(dir, null));
  await page.goto("/scan");
  await unlock(page);
  await page.getByRole("button", { name: "Scan with camera" }).click();
  await expect(page.getByText(/Camera permission was refused\.|No camera available/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
  const box = page.getByLabel("Code");
  await box.fill(code);
  await box.press("Enter");                                                     // a USB scanner types the code and Enter
  await expect(page).toHaveURL(new RegExp(`/products/view\\?id=${productId}`));
  await page.goto("/scan");
  await page.getByLabel("Code").fill("r2");
  await page.getByLabel("Code").press("Enter");
  await expect(page).toHaveURL(new RegExp(`/locations/view\\?id=${R2}`));
  await page.goto("/scan");
  await page.getByLabel("Code").fill("0000000000000");
  await page.getByLabel("Code").press("Enter");
  await expect(page.getByText("Nothing found for “0000000000000”.")).toBeVisible();
  await page.getByLabel("Code").fill(`https://elsewhere.example/scan?l=0190a000-0000-7000-8000-0000000000ff`);
  await page.getByLabel("Code").press("Enter");
  await expect(page.getByText(/This location label is not known on this device/)).toBeVisible();
  // the label's own address opened directly (what a phone's camera app does) also resolves, offline
  await page.goto(`/scan?l=${R2}`);
  await expect(page).toHaveURL(new RegExp(`/locations/view\\?id=${R2}`));
  await ctx.close();
});
