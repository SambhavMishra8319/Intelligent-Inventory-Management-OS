import { test, expect } from "@playwright/test";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { addLocation, addProduct, ids, key, ledgerAndBalances, move, pickLocation, pickProduct, sell, syncNow } from "./workflow";

const BELL = { search: "Brass", option: /Brass Bell/, label: "Brass Bell" };
const istDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);

/** D51 through the screens: damaged customer return → back to the supplier → partial credits recorded offline, encrypted. */
test("supplier credits for a damaged customer return are recorded offline in parts and count once as inventory-loss recovery", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("recov");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);

  await addLocation(page, "S1", "Shelf 1");
  await addProduct(page, "Brass Bell", "100");
  await move(page, "in", { to: "S1", opening: true, lines: [{ ...BELL, qty: "5" }] });
  await page.goto("/suppliers");
  await page.getByRole("button", { name: "Add supplier" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Bell Foundry");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Bell Foundry").first()).toBeVisible();
  await syncNow(page);
  const { loc, variant } = await ids(dev.organizationId, dev.shopId);
  const S1 = loc("S1"), bell = variant("Brass Bell");
  const a = admin();
  // test data for this shop only: an average cost of 40
  expect((await a.from("variant_costs").insert({ organization_id: dev.organizationId, shop_id: dev.shopId, variant_id: bell, avg_cost: 40 })).error).toBeNull();

  // offline: sale, damaged customer return, the damaged unit goes back to the supplier
  await ctx.setOffline(true);
  await sell(page, { ...BELL, qty: "2", total: "₹200.00" });
  await page.goto("/sales");
  await page.getByRole("row", { name: /₹200\.00/ }).getByRole("link").first().click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Brass Bell").fill("1");
  await page.getByLabel("Restock", { exact: true }).selectOption("damaged");
  await pickLocation(page, "Restock location", "S1");
  await page.getByLabel("Reason").fill("Cracked");
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved. Refund ₹100.00.").first()).toBeVisible();

  await page.goto("/purchases");
  await page.getByRole("link", { name: "Return to supplier" }).click();
  await page.getByLabel("Supplier").selectOption({ label: "Bell Foundry" });
  await pickLocation(page, "Take from location", "S1");
  await page.getByLabel("Reason").fill("Cracked, under warranty");
  await pickProduct(page, BELL.search, BELL.option);
  await page.getByLabel("Condition").selectOption("damaged");
  await page.getByLabel("Quantity").fill("1");
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved on this device.").first()).toBeVisible();
  await ctx.setOffline(false);
  await syncNow(page);

  // the server sees a return of stock carried at zero: no automatic credit
  const { data: pri } = await a.from("purchase_return_items").select("return_id,recovery").eq("shop_id", dev.shopId).single();
  expect(pri!.recovery).toBe(true);
  expect(Number((await a.from("purchase_return_costs").select("amount").eq("id", pri!.return_id).single()).data!.amount)).toBe(0);

  await page.goto("/settings/vault");
  await page.getByLabel("New passphrase").fill("long cost passphrase");
  await page.getByLabel("Repeat passphrase").fill("long cost passphrase");
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock cost data" })).toBeVisible();

  // offline: two partial credits as the supplier confirms them; a double-click saves once
  await ctx.setOffline(true);
  await page.goto("/money");
  await page.getByRole("tab", { name: "Supplier bills" }).click();
  await page.getByLabel("Cost passphrase").fill("long cost passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  const card = page.getByText("Returns of damaged customer returns: supplier credit");
  await expect(card).toBeVisible();
  const row = page.getByRole("row", { name: /Bell Foundry.*Cracked, under warranty/ });
  await row.getByRole("button", { name: "Record credit" }).click();
  await page.getByLabel("Credit amount (₹)").fill("30");
  await page.getByLabel("Credit note no. (optional)").fill("BF-CN-7");
  await page.getByRole("button", { name: "Save credit" }).dblclick();
  await expect(page.getByText("Credit saved (encrypted) on this device.").first()).toBeVisible();
  await expect(row.getByText("+₹30.00 waiting to sync")).toBeVisible();
  await row.getByRole("button", { name: "Record credit" }).click();
  await page.getByLabel("Credit amount (₹)").fill("12.50");
  await page.getByRole("button", { name: "Save credit" }).click();
  await expect(row.getByText("+₹42.50 waiting to sync")).toBeVisible();
  // nothing about the credit is stored readable on the device
  const plain = await page.evaluate(async () => {
    const out: string[] = [];
    for (const info of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(info.name!); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      for (const store of Array.from(db.objectStoreNames)) {
        const rows = await new Promise<unknown[]>((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); });
        out.push(JSON.stringify(rows, (_k, v) => (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? "[bytes]" : v)));
      }
      db.close();
    }
    return out.join("\n");
  });
  expect(plain).not.toContain("12.50");
  expect(plain).not.toContain("BF-CN-7");

  // online: cost data goes with the owner's own session
  await ctx.setOffline(false);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click();
  await page.getByRole("link", { name: /unlock encrypted cost data/i }).click();
  await expect(page.getByRole("button", { name: "Lock cost data" })).toBeVisible();
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sync cost data now" }).click();
  await expect.poll(async () => (await a.from("supplier_return_credits").select("amount").eq("return_id", pri!.return_id)).data?.length, { timeout: 30_000 }).toBe(2);
  const { data: credits } = await a.from("supplier_return_credits").select("amount,reference,credit_date").eq("return_id", pri!.return_id).order("amount");
  const today = istDate(new Date()), yesterday = istDate(new Date(Date.now() - 86_400_000));
  expect(credits!.map((c) => [Number(c.amount), c.reference])).toEqual([[12.5, null], [30, "BF-CN-7"]]);
  expect(credits!.every((c) => c.credit_date === today || c.credit_date === yesterday)).toBe(true);

  const stock = await ledgerAndBalances(dev.shopId);
  expect(stock.balances).toEqual({ [key(S1, bell, "sellable")]: 3 });
  expect(stock.ledger).toEqual(stock.balances);
  const oc = await signIn(owner.email, owner.password);
  const pr = (await oc.rpc("report_profit", { p_shop: dev.shopId, p_from: yesterday, p_to: today })).data as Record<string, string>;
  // revenue 200 − 100; cost of goods 2 × 40 kept (the returned unit's 40 is the loss, once); write-offs 0; recovery 42.50
  expect([pr.revenue, pr.cogs, pr.damagedReturns, pr.writeOffs, pr.inventoryRecovery, pr.estimatedNetProfit].map(Number)).toEqual([100, 80, 40, 0, 42.5, 62.5]);
  const dues = (await oc.rpc("report_dues", { p_org: dev.organizationId })).data as { suppliers: { name: string; due: number }[] };
  expect(dues.suppliers.map((s) => [s.name, Number(s.due)])).toEqual([["Bell Foundry", -42.5]]);
  expect(((await oc.rpc("run_reconciliation", { p_shop: dev.shopId })).data as { findings: number }).findings).toBe(0);

  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("tab", { name: "Profit" }).click();
  await expect(page.getByText("Inventory-loss recovery")).toBeVisible();
  await expect(page.getByText("₹42.50").first()).toBeVisible();
  await ctx.close();
});
