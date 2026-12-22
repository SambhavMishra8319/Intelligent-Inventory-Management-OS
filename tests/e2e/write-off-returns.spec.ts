import { test, expect, type Page } from "@playwright/test";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, unlock, waitSynced } from "./support";
import { addLocation, addProduct, ids, key, ledgerAndBalances, move, pickLocation, pickProduct, sell, syncNow } from "./workflow";

const JAR = { search: "Glass", option: /Glass Jar/, label: "Glass Jar" };

/** D47 through the screens, offline: write off damaged and expired stock; sellable stock is untouched. */
test("write-off of damaged and expired stock offline: quantities shown apart, limit enforced, a double-click saves once, synced once", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("wo");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);
  await ctx.setOffline(true);

  await addLocation(page, "S1", "Shelf 1");
  await addProduct(page, "Glass Jar", "120");
  await move(page, "in", { to: "S1", opening: true, lines: [{ ...JAR, qty: "10" }] });
  await move(page, "condition", { from: "S1", reason: "Cracked", lines: [{ ...JAR, qty: "4", from: "sellable", to: "damaged" }] });
  await move(page, "condition", { from: "S1", reason: "Past date", lines: [{ ...JAR, qty: "2", from: "sellable", to: "expired" }] });
  // regression: the screen offered "quarantine", which the server does not know
  await move(page, "condition", { from: "S1", reason: "Supplier check", lines: [{ ...JAR, qty: "1", from: "sellable", to: "quarantined" }] });

  await page.goto("/stock");
  await page.getByRole("link", { name: "Write off damaged / expired" }).click();
  await expect(page.getByRole("heading", { name: "Write off damaged or expired stock" })).toBeVisible();
  await pickLocation(page, "Location", "S1");
  await page.getByLabel("Reason", { exact: true }).selectOption("damaged");
  await pickProduct(page, JAR.search, JAR.option);
  await expect(page.getByTestId("write-off-quantities")).toHaveText("Sellable 3 · Damaged 4 · Expired 2");
  const qty = page.getByLabel("Quantity of Glass Jar", { exact: true });
  await qty.fill("5");
  await expect(page.getByText("Glass Jar: only 4 damaged at")).toBeVisible();
  await expect(page.getByTestId("save-write-off")).toBeDisabled();
  await qty.fill("3");
  await page.getByLabel("Notes (optional)").fill("Shelf collapsed");
  await page.getByTestId("save-write-off").dblclick();
  await expect(page.getByText("Write-off saved on this device").first()).toBeVisible();

  // expired, from the same screen; the quantities already reflect the unsynced write-off
  await page.getByLabel("Reason", { exact: true }).selectOption("expired");
  await pickProduct(page, JAR.search, JAR.option);
  await expect(page.getByTestId("write-off-quantities")).toHaveText("Sellable 3 · Damaged 1 · Expired 2");
  await page.getByLabel("Condition of Glass Jar").selectOption("expired");
  await qty.fill("2");
  await page.getByTestId("save-write-off").click();
  // the first write-off's message may still be showing: the cleared form tells that this one is saved
  await expect(page.getByLabel("Reason", { exact: true })).toHaveValue("");
  await expect(page.getByText("Write-off saved on this device").first()).toBeVisible();
  await pickProduct(page, JAR.search, JAR.option);
  await expect(page.getByTestId("write-off-quantities")).toHaveText("Sellable 3 · Damaged 1 · Expired 0");

  await ctx.setOffline(false);
  await syncNow(page);
  await page.goto("/stock/history");
  await expect(page.getByRole("row", { name: /Write-off \(damaged\).*Shelf collapsed/ })).toHaveCount(1);
  await expect(page.getByRole("row", { name: /Write-off \(expired\)/ })).toHaveCount(1);

  const { loc, variant } = await ids(dev.organizationId, dev.shopId);
  const S1 = loc("S1"), jar = variant("Glass Jar");
  const stock = await ledgerAndBalances(dev.shopId);
  expect(stock.balances).toEqual({ [key(S1, jar, "sellable")]: 3, [key(S1, jar, "damaged")]: 1, [key(S1, jar, "quarantined")]: 1 });
  expect(stock.ledger).toEqual(stock.balances);
  const oc = await signIn(owner.email, owner.password);
  const ownerId = (await oc.auth.getUser()).data.user!.id;
  const { data: docs } = await admin().from("stock_documents").select("reason_code,reason,created_by").eq("shop_id", dev.shopId).eq("type", "write_off").order("occurred_at");
  expect(docs).toEqual([{ reason_code: "damaged", reason: "Shelf collapsed", created_by: ownerId }, { reason_code: "expired", reason: null, created_by: ownerId }]);
  const { data: run } = await oc.rpc("run_reconciliation", { p_shop: dev.shopId });
  expect((run as { findings: number }).findings).toBe(0);
  await ctx.close();
});

const istDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);

async function unlockIfLocked(page: Page) {
  await expect(page.getByTestId("pin-input").or(page.getByTestId("sync-indicator")).first()).toBeVisible();
  if (await page.getByTestId("pin-input").isVisible()) await unlock(page);
}

/** D48 through the screens: an offline sale before midnight and its return after midnight (India), synced later. */
test("an offline return just after midnight keeps its time and is reported on its own day; the sale's day does not change", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("ret");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);
  const today = istDate(new Date());
  const yesterday = istDate(new Date(Date.now() - 86_400_000));
  const SALE = new Date(`${yesterday}T23:57:00+05:30`), RETURN = new Date(`${today}T00:00:30+05:30`);

  await ctx.setOffline(true);
  await addProduct(page, "Steel Bottle", "100");
  await move(page, "in", { to: "RCV", lines: [{ search: "Steel", option: /Steel Bottle/, label: "Steel Bottle", qty: "5" }] });
  await page.clock.install({ time: SALE });
  await page.goto("/sell");
  await unlockIfLocked(page);
  await sell(page, { search: "Steel", option: /Steel Bottle/, qty: "2", total: "₹200.00" });

  await page.clock.setSystemTime(RETURN);
  await page.goto("/sales");
  await unlockIfLocked(page);
  // at 00:00:30 in India the list opens on today's date (regression: it opened on the UTC date, yesterday)
  await expect(page.getByLabel("From")).toHaveValue(today);
  await expect(page.getByText("No bills in this period")).toBeVisible();
  await page.getByLabel("From").fill(yesterday);
  await page.getByRole("row", { name: /₹200\.00/ }).getByRole("link").first().click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Steel Bottle").fill("1");
  await pickLocation(page, "Restock location", "RCV");
  await page.getByLabel("Reason").fill("Dented");
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved. Refund ₹100.00.").first()).toBeVisible();

  // back to the real time; then online
  await page.clock.setSystemTime(new Date());
  await page.goto("/sync");
  await unlockIfLocked(page);
  await ctx.setOffline(false);
  await syncNow(page);

  const a = admin();
  const { data: sale } = await a.from("sales").select("occurred_at").eq("shop_id", dev.shopId).single();
  const { data: ret } = await a.from("sales_returns").select("occurred_at,created_at").eq("shop_id", dev.shopId).single();
  expect(istDate(new Date(sale!.occurred_at))).toBe(yesterday);
  const retAt = new Date(ret!.occurred_at).getTime();
  expect(retAt - RETURN.getTime()).toBeGreaterThanOrEqual(0);
  expect(retAt - RETURN.getTime()).toBeLessThan(5 * 60_000);         // the device's time of the return, kept after sync
  expect(istDate(new Date(ret!.occurred_at))).toBe(today);
  expect(new Date(ret!.created_at).getTime()).toBeGreaterThan(retAt);

  const oc = await signIn(owner.email, owner.password);
  const { data: days } = await oc.rpc("report_sales_daily", { p_shop: dev.shopId, p_from: yesterday, p_to: today });
  expect((days as Record<string, unknown>[]).map((d) => [d.day, Number(d.bills), Number(d.gross_sales), Number(d.revenue), Number(d.refunds)]))
    .toEqual([[yesterday, 1, 200, 200, 0], [today, 0, 0, -100, 100]]);

  // the Reports screen: yesterday is not reduced by the return; today shows it as a return
  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("tab", { name: "Top products" }).click();
  for (const [day, cells] of [[yesterday, ["Steel Bottle", "2", "0", "2", "₹200.00"]], [today, ["Steel Bottle", "0", "1", "-1", "-₹100.00"]]] as const) {
    await page.getByLabel("From").fill(day);
    await page.getByLabel("To").fill(day);
    const row = page.getByRole("row", { name: /^Steel Bottle/ });
    await expect(row.getByRole("cell")).toHaveText([...cells]);
  }
  await ctx.close();
});

/** D49 through the screens, offline: a damaged customer return keeps its cost as a loss and is carried at zero. */
test("a damaged return offline goes to damaged stock at zero value; its cost stays a loss; writing it off later costs nothing", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("dmg");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  const { dev } = await readDevice(page);
  const POT = { search: "Clay", option: /Clay Pot/, label: "Clay Pot" };

  await addLocation(page, "S1", "Shelf 1");
  await addProduct(page, "Clay Pot", "100");
  await move(page, "in", { to: "S1", opening: true, lines: [{ ...POT, qty: "6" }] });
  await syncNow(page);
  const { loc, variant } = await ids(dev.organizationId, dev.shopId);
  const S1 = loc("S1"), pot = variant("Clay Pot");
  // test data for this shop only: an average cost of 40 (setting it on screen needs the encrypted cost vault)
  const a = admin();
  expect((await a.from("variant_costs").insert({ organization_id: dev.organizationId, shop_id: dev.shopId, variant_id: pot, avg_cost: 40 })).error).toBeNull();

  await ctx.setOffline(true);
  await sell(page, { ...POT, qty: "2", total: "₹200.00" });
  await page.goto("/sales");
  await page.getByRole("row", { name: /₹200\.00/ }).getByRole("link").first().click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Clay Pot").fill("1");
  await page.getByLabel("Restock", { exact: true }).selectOption("damaged");
  await expect(page.getByText("Damaged items go to damaged stock at zero value")).toBeVisible();
  await pickLocation(page, "Restock location", "S1");
  await page.getByLabel("Reason").fill("Cracked rim");
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved. Refund ₹100.00.").first()).toBeVisible();

  // the damaged unit is not sellable; it is written off later from the write-off screen
  await page.goto("/stock/write-off");
  await pickLocation(page, "Location", "S1");
  await page.getByLabel("Reason", { exact: true }).selectOption("damaged");
  await pickProduct(page, POT.search, POT.option);
  await expect(page.getByTestId("write-off-quantities")).toHaveText("Sellable 4 · Damaged 1 · Expired 0");
  await page.getByLabel("Quantity of Clay Pot", { exact: true }).fill("1");
  await page.getByTestId("save-write-off").click();
  await expect(page.getByText("Write-off saved on this device").first()).toBeVisible();

  await ctx.setOffline(false);
  await syncNow(page);

  // sale → return line → ledger entries, with their costs
  const { data: ri } = await a.from("sales_return_items").select("id,restock,cost_reversed,amount,sale_item_id").eq("shop_id", dev.shopId).single();
  expect(ri).toMatchObject({ restock: "damaged", cost_reversed: false });
  expect(Number(ri!.amount)).toBe(100);
  const { data: tx } = await a.from("inventory_transactions").select("txn_type,ref_item_id,inventory_transaction_costs(unit_cost)")
    .eq("shop_id", dev.shopId).in("txn_type", ["sale_return", "write_off"]).order("created_at");
  expect(tx!.map((t) => [t.txn_type, Number((t.inventory_transaction_costs as unknown as { unit_cost: number }).unit_cost)]))
    .toEqual([["sale_return", 0], ["write_off", 0]]);
  expect(tx![0].ref_item_id).toBe(ri!.id);
  const { data: pools } = await a.from("stock_pool_costs").select("unit_cost").eq("variant_id", pot);
  expect(pools).toEqual([]);                                     // written off: nothing left at a separate cost
  const stock = await ledgerAndBalances(dev.shopId);
  expect(stock.balances).toEqual({ [key(S1, pot, "sellable")]: 4 });
  expect(stock.ledger).toEqual(stock.balances);

  const oc = await signIn(owner.email, owner.password);
  const today = istDate(new Date()), yesterday = istDate(new Date(Date.now() - 86_400_000));
  const { data: p } = await oc.rpc("report_profit", { p_shop: dev.shopId, p_from: yesterday, p_to: today });
  const pr = p as Record<string, string>;
  // revenue 200 - 100; cost of goods 2 × 40, the returned unit's cost not put back; the write-off adds nothing
  expect([pr.revenue, pr.cogs, pr.damagedReturns, pr.writeOffs, pr.estimatedNetProfit].map(Number)).toEqual([100, 80, 40, 0, 20]);
  const { data: val } = await oc.rpc("report_stock_valuation", { p_shop: dev.shopId });
  expect((val as Record<string, unknown>[]).map((r) => [r.condition, Number(r.qty), Number(r.value)])).toEqual([["sellable", 4, 160]]);
  const { data: run } = await oc.rpc("run_reconciliation", { p_shop: dev.shopId });
  expect((run as { findings: number }).findings).toBe(0);

  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("tab", { name: "Profit" }).click();
  await expect(page.getByTestId("damaged-returns")).toContainText("₹40.00 for damaged customer returns");
  await ctx.close();
});
