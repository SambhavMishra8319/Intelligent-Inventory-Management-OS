import { test, expect } from "@playwright/test";
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitForServiceWorker, waitSynced } from "../e2e/support";

/** D15 last step: a new build is deployed while the device holds pending work; the update applies and the work syncs. */
const PORT = Number(process.env.E2E_PORT ?? 3000);
const WINDOWS = process.platform === "win32";
function start(): ChildProcess { return spawn("npx", ["next", "start", "-p", String(PORT)], { shell: true, stdio: "ignore", detached: !WINDOWS }); }
/** Ends npx and the server it started. Elsewhere than on Windows they are one process group (detached above). */
function stop(p: ChildProcess) {
  try { if (WINDOWS) execSync(`taskkill /pid ${p.pid} /T /F`, { stdio: "ignore" }); else process.kill(-p.pid!, "SIGKILL"); } catch { /* already gone */ }
}
/** The old server must be gone: otherwise it keeps the port and the new version is never served. */
async function down() {
  for (let i = 0; i < 30; i++) { try { await fetch(`http://localhost:${PORT}/manifest.webmanifest`); } catch { return; } await new Promise((r) => setTimeout(r, 500)); }
  throw new Error("the old server is still running");
}
async function up() {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`http://localhost:${PORT}/manifest.webmanifest`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error("server did not start");
}

test("app update with pending operations: nothing lost, all synced", async () => {
  let server = start();
  try {
    await up();
    const dir = newProfileDir();
    const owner = await createOwner("upd");
    let { ctx, page } = await launch(dir);
    await setupThroughUi(page, owner);
    await waitForServiceWorker(page);
    await waitSynced(page);

    await ctx.setOffline(true);
    for (const name of ["Update Item A", "Update Item B"]) {
      await page.goto("/products/edit");
      await page.getByLabel("Name", { exact: true }).fill(name);
      await page.getByLabel("Selling price (₹)").fill("10");
      await page.getByTestId("save-product").click();
      await expect(page.getByRole("heading", { name })).toBeVisible();
    }
    await expect(page.getByTestId("pending-count")).toContainText("2 pending");
    await ctx.close();

    // a new version is built and deployed
    stop(server);
    await down();
    execSync("npx next build", { stdio: "ignore", env: { ...process.env, BUILD_ID: `update-${Date.now()}` } });
    server = start();
    await up();

    ({ ctx, page } = await launch(dir));
    // hold the operations back until the update is applied, so they are still pending across it
    await ctx.route("**/rest/v1/rpc/apply_operation", (r) => r.abort("failed"));
    await page.goto("/");
    await unlock(page);
    await expect(page.getByTestId("update-ready")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("pending-count")).toContainText("2 pending");
    await page.getByRole("button", { name: "Update now" }).click();
    await page.waitForEvent("load");
    await unlock(page).catch(() => null);
    await expect(page.getByTestId("pending-count")).toContainText("2 pending");
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe("activated");
    await ctx.unroute("**/rest/v1/rpc/apply_operation");
    await waitSynced(page);
    const { dev } = await readDevice(page);
    const { data } = await admin().from("products").select("name").eq("organization_id", dev.organizationId).like("name", "Update Item%");
    expect(data!.map((r) => r.name).sort()).toEqual(["Update Item A", "Update Item B"]);
    // the new version controls the page and still works offline
    await ctx.setOffline(true);
    expect((await page.goto("/stock"))?.fromServiceWorker()).toBe(true);
    expect(await page.evaluate(async () => (await caches.keys()).join(","))).toBeTruthy();
    await ctx.close();
  } finally { stop(server); }
});
