import { test, expect } from "@playwright/test";
import { admin } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitForServiceWorker, waitSynced } from "./support";

/**
 * D7 in a real browser: cost entered offline is stored only encrypted (IndexedDB, Cache Storage, console), reaches the
 * server with the owner's own session. Failure injection "two tabs open": one sync runner, every operation sent once.
 */
test("cost is never stored in plaintext; two tabs share one sync runner", async () => {
  const dir = newProfileDir();
  const owner = await createOwner("cost");
  const { ctx, page } = await launch(dir);
  const consoleText: string[] = [];
  page.on("console", (m) => consoleText.push(m.text()));
  await setupThroughUi(page, owner);
  await waitForServiceWorker(page);

  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill("Costly Thing");
  await page.getByLabel("Selling price (₹)").fill("1500");
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name: "Costly Thing" })).toBeVisible();
  const productUrl = page.url();
  await waitSynced(page);

  await page.goto("/settings/vault");
  await page.getByLabel("New passphrase").fill("long cost passphrase");
  await page.getByLabel("Repeat passphrase").fill("long cost passphrase");
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock cost data" })).toBeVisible();

  // cost entry offline
  // the vault key is held in page memory only: after a page load (offline navigation reloads) it is unlocked in place
  await ctx.setOffline(true);
  await page.goto(productUrl);
  await page.getByLabel("Cost passphrase").fill("wrong passphrase!");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Wrong passphrase.")).toBeVisible();
  await page.getByLabel("Cost passphrase").fill("long cost passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByLabel("New average cost").fill("987.65");
  await page.getByLabel("Reason").fill("Opening cost");
  await page.getByRole("button", { name: "Set cost" }).click();
  await expect(page.getByText("Saved (encrypted) on this device").first()).toBeVisible();
  await expect(page.getByText("₹987.65").first()).toBeVisible();          // visible while unlocked

  // sync with the owner's own session
  await ctx.setOffline(false);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click();
  await page.getByRole("link", { name: /unlock encrypted cost data/i }).click();
  await expect(page.getByRole("button", { name: "Lock cost data" })).toBeVisible();   // online in-app navigation keeps it
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sync cost data now" }).click();
  const { dev } = await readDevice(page);
  const { data: prod } = await admin().from("products").select("id").eq("organization_id", dev.organizationId).eq("name", "Costly Thing").single();
  const { data: v } = await admin().from("product_variants").select("id").eq("product_id", prod!.id).single();
  await expect.poll(async () => (await admin().from("variant_costs").select("avg_cost").eq("variant_id", v!.id).maybeSingle()).data?.avg_cost, { timeout: 30_000 }).toBe(987.65);
  await page.getByRole("button", { name: "Lock cost data" }).click();

  // nothing in browser storage or logs carries the plaintext cost
  const leaks = await page.evaluate(async () => {
    const needles = ["987.65", "98765"];
    const hits: string[] = [];
    for (const info of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(info.name!); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      for (const store of Array.from(db.objectStoreNames)) {
        const rows = await new Promise<unknown[]>((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); });
        const text = JSON.stringify(rows, (_k, val) => (val instanceof ArrayBuffer || ArrayBuffer.isView(val) ? "[bytes]" : val));
        for (const n of needles) if (text.includes(n)) hits.push(`${info.name}/${store}`);
      }
      db.close();
    }
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) {
        const body = await (await c.match(req))!.text();
        for (const n of needles) if (body.includes(n)) hits.push(`cache ${req.url}`);
      }
    }
    for (const n of needles) if (JSON.stringify({ ...localStorage }).includes(n) || JSON.stringify({ ...sessionStorage }).includes(n)) hits.push("web storage");
    return hits;
  });
  expect(leaks).toEqual([]);
  expect(consoleText.filter((t) => t.includes("987.65"))).toEqual([]);
  await page.goto(productUrl);
  await expect(page.getByText("The cost is hidden.")).toBeVisible();          // locked vault reveals nothing

  // two tabs, three pending operations: each is sent exactly once
  await ctx.setOffline(true);
  for (const name of ["Tab Item 1", "Tab Item 2", "Tab Item 3"]) {
    await page.goto("/products/edit");
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByLabel("Selling price (₹)").fill("5");
    await page.getByTestId("save-product").click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }
  const page2 = await ctx.newPage();
  await page2.goto("/");
  const sent: string[] = [];
  ctx.on("request", (r) => { if (r.url().includes("/rpc/apply_operation")) sent.push((r.postDataJSON() as { p_op: { opId: string } }).p_op.opId); });
  await ctx.setOffline(false);
  await Promise.all([page, page2].map((p) => p.evaluate(() => window.dispatchEvent(new Event("online")))));
  await Promise.all([page.getByRole("button", { name: "Sync now" }).first().click(), page2.getByRole("button", { name: "Sync now" }).first().click().catch(() => null)]);
  await expect(page.getByTestId("pending-count")).toContainText("0 pending", { timeout: 60_000 });
  expect(sent).toHaveLength(3);
  expect(new Set(sent).size).toBe(3);
  const { count } = await admin().from("products").select("id", { count: "exact", head: true }).eq("organization_id", dev.organizationId).like("name", "Tab Item%");
  expect(count).toBe(3);
  await ctx.close();
});
