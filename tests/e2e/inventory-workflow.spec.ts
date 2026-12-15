import { test, expect } from "@playwright/test";
import { admin, signIn } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { addLocation, addProduct, ids, key, ledgerAndBalances, move, pickLocation, sell, syncNow } from "./workflow";

/**
 * Phase 2 QA, inventory correctness, as a shop owner using the screens — all done offline, then synced:
 * product with a variant, opening stock, transfer, adjustment, damage, write-off, count, sale, return, an oversold sale
 * and its discrepancy resolved. Afterwards the server's ledger, its balances, the reconciliation run and the device all agree.
 */
const MAIN = /^Cotton Shirt(?! —)/;
const XL = /^Cotton Shirt — XL/;

test("inventory day offline: every movement through the screens, then ledger = balances = device", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("inv");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);
  await ctx.setOffline(true);

  await addLocation(page, "S1", "Shelf 1");
  await addLocation(page, "S2", "Shelf 2");
  await addProduct(page, "Cotton Shirt", "500", [{ name: "XL", price: "550" }]);

  const main = { search: "Cotton", option: MAIN, label: "Cotton Shirt" };
  const xl = { search: "Cotton", option: XL, label: "Cotton Shirt — XL" };
  await move(page, "in", { to: "S1", opening: true, lines: [{ ...main, qty: "20" }, { ...xl, qty: "10" }] });
  await move(page, "transfer", { from: "S1", to: "S2", lines: [{ ...main, qty: "5" }] });
  await move(page, "adjust", { from: "S1", reason: "Correction after recount", lines: [{ ...main, qty: "2", dir: "-" }] });
  await move(page, "condition", { from: "S1", reason: "Torn in storage", lines: [{ ...main, qty: "1", from: "sellable", to: "damaged" }] });
  await move(page, "out", { from: "S1", reason: "Write-off: stained", lines: [{ ...xl, qty: "1" }] });

  // count Shelf 1: the device expects 12 sellable shirts and 9 XL; one shirt is missing, the XL count matches
  await page.goto("/stock/count");
  await pickLocation(page, "Location", "S1");
  const shirtRow = page.getByRole("row", { name: /^Cotton Shirt Sellable/ });
  await expect(shirtRow).toContainText("12");
  // each line has its own accessible name, including the condition (regression: sellable and damaged lines shared one)
  await expect(page.getByLabel("Counted Cotton Shirt (damaged)", { exact: true })).toHaveCount(1);
  await page.getByLabel("Counted Cotton Shirt", { exact: true }).fill("11");
  await page.getByLabel("Counted Cotton Shirt — XL", { exact: true }).fill("9");
  await expect(shirtRow).toContainText("-1");
  await page.getByRole("button", { name: /Save count \(2 lines, 1 difference\)/ }).click();
  await expect(page.getByText("Count saved on this device.")).toBeVisible();

  // sell 3 shirts for cash, then 1 comes back into sellable stock on Shelf 1
  await sell(page, { search: "Cotton", option: MAIN, qty: "3", total: "₹1,500.00" });
  await page.goto("/sales");
  await page.locator("table").getByRole("link").first().click();
  await page.getByRole("button", { name: "Return items" }).click();
  await page.getByLabel("Return quantity Cotton Shirt").fill("1");
  await pickLocation(page, "Restock location", "S1");
  await page.getByLabel("Reason").fill("Wrong size");
  await page.getByRole("button", { name: "Save return" }).click();
  await expect(page.getByText("Return saved. Refund ₹500.00.")).toBeVisible();

  // an XL sale of 12 when the device knows of only 9: the till warns, the sale is kept (D14)
  await page.goto("/sell");
  await page.getByTestId("product-search").fill("Cotton");
  await page.getByRole("option", { name: XL }).click();
  await page.getByLabel("Quantity").fill("12");
  await page.getByLabel("Quantity").blur();
  await expect(page.getByText(/have less stock recorded than sold/)).toBeVisible();
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  await page.getByTestId("complete-sale").click();
  await expect(page.getByText("This is a bill, not a tax invoice.")).toBeVisible();

  // device view before syncing: 9 + 5 sellable shirts, 1 damaged; XL shows 0, never negative
  await page.goto("/stock");
  await expect(page.getByRole("row", { name: /^Cotton Shirt P-/ })).toContainText("15");

  await ctx.setOffline(false);
  await syncNow(page);

  const { dev } = await readDevice(page);
  const { loc, variant } = await ids(dev.organizationId, dev.shopId);
  const S1 = loc("S1"), S2 = loc("S2"), shirt = variant("Cotton Shirt");   // XL ends at 0 on the server, so it has no balance entry
  const expected = {
    [key(S1, shirt, "sellable")]: 9,     // 20 − 5 − 2 − 1 damaged − 1 count − 3 sold + 1 returned
    [key(S1, shirt, "damaged")]: 1,
    [key(S2, shirt, "sellable")]: 5,
  };
  const before = await ledgerAndBalances(dev.shopId);
  expect(before.balances).toEqual(Object.fromEntries(Object.entries(expected).sort()));
  expect(before.ledger).toEqual(before.balances);

  const a = admin();
  const { data: opening } = await a.from("inventory_transactions").select("qty").eq("shop_id", dev.shopId).eq("txn_type", "opening");
  expect(opening!.map((o) => Number(o.qty)).sort((x, y) => x - y)).toEqual([10, 20]);
  const { data: sales } = await a.from("sales").select("id,grand_total").eq("organization_id", dev.organizationId).order("occurred_at");
  expect(sales!.map((s) => Number(s.grand_total))).toEqual([1500, 6600]);
  const { data: disc } = await a.from("stock_discrepancies").select("qty_short,status").eq("sale_id", sales![1].id);
  expect(disc!.map((d) => [Number(d.qty_short), d.status])).toEqual([[3, "open"]]);
  const { data: ret } = await a.from("sales_returns").select("refund_total").eq("sale_id", sales![0].id);
  expect(ret!.map((r) => Number(r.refund_total))).toEqual([500]);

  // the discrepancy is explained: 3 XL were on the shelf but never recorded
  await page.goto("/stock/discrepancies");
  await page.getByRole("button", { name: "Resolve" }).first().click();
  await page.getByLabel(/^Quantity \(open: 3\)/).fill("3");
  await pickLocation(page, "Location", "S1");
  await page.getByLabel("Note").fill("Found behind the counter");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await syncNow(page);
  const { data: disc2 } = await a.from("stock_discrepancies").select("qty_resolved,status").eq("sale_id", sales![1].id);
  expect(disc2!.map((d) => [Number(d.qty_resolved), d.status])).toEqual([[3, "resolved"]]);

  const after = await ledgerAndBalances(dev.shopId);
  expect(after.balances).toEqual(before.balances);       // found stock in, sold out: XL stays at 0
  expect(after.ledger).toEqual(after.balances);
  expect(after.txCount).toBeGreaterThan(before.txCount);

  // the server's own reconciliation agrees
  const oc = await signIn(owner.email, owner.password);
  const { data: run, error } = await oc.rpc("run_reconciliation", { p_shop: dev.shopId });
  expect(error).toBeNull();
  expect((run as { findings: number }).findings).toBe(0);

  // and the device shows what the server has
  await page.goto("/stock");
  await expect(page.getByRole("row", { name: /^Cotton Shirt P-/ })).toContainText("15");
  await expect(page.getByTestId("pending-count")).toContainText("0 pending");
  await ctx.close();
});
