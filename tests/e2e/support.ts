import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin, signIn, PASSWORD } from "../db/helpers";

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3000);
export const BASE = `http://localhost:${E2E_PORT}`;
export const PIN = "4826";

/** A real Chromium profile on disk, so closing and relaunching is a full browser restart with the same storage. */
export function newProfileDir() { return mkdtempSync(join(tmpdir(), "smartshop-e2e-")); }

export async function launch(dir: string, offline = false): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await chromium.launchPersistentContext(dir, { baseURL: BASE, offline, viewport: { width: 1360, height: 900 }, serviceWorkers: "allow" });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page };
}

export async function createOwner(label: string) {
  const email = `${label}-${Date.now().toString(36)}@test.local`;
  const { data, error } = await admin().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: "Owner Test" } });
  if (error) throw error;
  return { id: data.user!.id, email, password: PASSWORD };
}

/** The setup flow through the UI: sign in, create the business, register the device, set the PIN. */
export async function setupThroughUi(page: Page, owner: { email: string; password: string }) {
  await page.goto("/setup");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Business name").fill("E2E Traders");
  await page.getByLabel("Shop name").fill("Main shop");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByRole("button", { name: "Register" }).click();
  await page.getByLabel("PIN", { exact: true }).fill(PIN);
  await page.getByLabel("Repeat PIN").fill(PIN);
  await page.getByRole("button", { name: "Save PIN" }).click();
  await expect(page.getByTestId("sync-indicator")).toBeVisible();
}

export async function unlock(page: Page) {
  await expect(page.getByTestId("pin-input")).toBeVisible();
  await page.getByTestId("pin-input").fill(PIN);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByTestId("sync-indicator")).toBeVisible();
}

/** Waits until the service worker controls the page and has finished precaching. */
export async function waitForServiceWorker(page: Page) {
  await page.waitForFunction(async () => {
    const r = await navigator.serviceWorker.getRegistration("/");
    return !!r?.active && r.active.state === "activated";
  }, undefined, { timeout: 120_000 });
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, { timeout: 30_000 });
}

export async function syncState(page: Page) { return page.getByTestId("sync-indicator").getAttribute("data-state"); }

export async function waitSynced(page: Page) {
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Synced", { timeout: 60_000 });
}

/** Reads this device's registry entry and outbox directly from IndexedDB. */
export async function readDevice(page: Page) {
  return page.evaluate(async () => {
    const open = (name: string) => new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = <T,>(db: IDBDatabase, store: string) => new Promise<T[]>((res, rej) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result as T[]); r.onerror = () => rej(r.error); });
    const reg = await open("smartshop_registry");
    const dev = (await all<Record<string, string>>(reg, "registry"))[0];
    const shop = await open(`smartshop_${dev.organizationId}`);
    const outbox = await all<{ seq: number; status: string; type: string; envelope: unknown; opId: string }>(shop, "outbox");
    reg.close(); shop.close();
    return { dev, outbox };
  });
}

export async function deviceClient(email: string, secret: string) { return signIn(email, secret); }
