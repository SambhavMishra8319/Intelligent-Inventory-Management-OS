import { test, expect } from "@playwright/test";
import { envelope, registerDevice, rpc, send, signIn, type Org } from "../db/helpers";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi, waitSynced } from "./support";
import { addLocation, addProduct, ids, ledgerAndBalances, move, pickProduct, sell, syncNow } from "./workflow";

/**
 * D60: Reports → Item history in the order things happened, with before → after quantities.
 * The shop laptop (primary device) moves and sells offline. Meanwhile a second laptop's two deliveries, made later and at
 * the same moment, reach the server first (held, then approved in Review). When the shop laptop syncs, its earlier entries
 * are applied after them, yet the report lists them by when they happened, and the quantities reconcile to the ledger.
 */
const LAMP = /^Brass Lamp/;

test("item history: offline entries synced late sit at their own time; before → after reconciles to the ledger", async () => {
  test.setTimeout(300_000);
  const owner = await createOwner("hist");
  const { ctx, page } = await launch(newProfileDir());
  await setupThroughUi(page, owner);
  await waitSynced(page);

  // online: shelves, product, opening stock 10 on R1
  await addLocation(page, "R1", "Rack 1");
  await addLocation(page, "R2", "Rack 2");
  await addProduct(page, "Brass Lamp", "50");
  const lamp = { search: "Brass", option: LAMP, label: "Brass Lamp" };
  await move(page, "in", { to: "R1", opening: true, lines: [{ ...lamp, qty: "10" }] });
  await syncNow(page);
  const { dev } = await readDevice(page);
  const I = await ids(dev.organizationId, dev.shopId);
  const R1 = I.loc("R1"), R2 = I.loc("R2"), v = I.variant("Brass Lamp");

  // offline on the shop laptop: move 3 to R2, sell 2
  await ctx.setOffline(true);
  await move(page, "transfer", { from: "R1", to: "R2", lines: [{ ...lamp, qty: "3" }] });
  await sell(page, { search: "Brass", option: LAMP, qty: "2", total: "₹100.00" });

  // later, the second laptop records two deliveries at the same moment; they reach the server first
  const ownerClient = await signIn(owner.email, owner.password);
  const B = await registerDevice(ownerClient, dev.shopId, "Counter laptop");
  const org = { orgId: dev.organizationId, shopId: dev.shopId, owner: { id: owner.id }, device: B } as unknown as Org;
  const same = new Date().toISOString();
  for (const [loc, qty] of [[R1, "5"], [R2, "4"]] as const) {
    const env = await envelope(org, "stock.in", { documentId: crypto.randomUUID(), lines: [{ variantId: v, locationId: loc, qty }] },
      { device: B, occurredAt: same });
    expect(await send(org, env, { device: B })).toMatchObject({ status: "conflict", reason: "not_primary_device" });
    expect(await rpc(ownerClient, "review_operation", { p_op: env.opId, p_decision: "approve", p_note: "Delivery entered on the counter laptop" }))
      .toMatchObject({ status: "approved" });
  }

  // the shop laptop comes back online and syncs: its move and sale are applied now, after the deliveries
  await ctx.setOffline(false);
  await syncNow(page);
  await waitSynced(page);

  await page.goto("/reports");
  await page.getByLabel("Password").fill(owner.password);                       // online screens confirm the sign-in (D7)
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("tab", { name: "Item history" }).click();
  await pickProduct(page, "Brass", LAMP);
  const rows = page.getByTestId("history-row");
  await expect(rows).toHaveCount(5);
  // newest first, by when it happened: R2 delivery (applied second of the two), R1 delivery, sale, move, opening stock
  await expect(rows.getByTestId("shop-qty")).toHaveText(["13 → 17", "8 → 13", "10 → 8", "10 → 10", "0 → 10"]);
  await expect(rows.nth(0)).toContainText("Stock in");
  await expect(rows.nth(2)).toContainText("Sale");
  await expect(rows.nth(3)).toContainText("Move");
  await expect(rows.nth(3).getByTestId("place-qty")).toHaveText(["10 → 7", "0 → 3"]);
  await expect(rows.nth(4)).toContainText("Opening stock");

  // the server: the shop laptop's entries were applied after the deliveries, and the report puts them before
  const hist = await rpc<Record<string, unknown>[]>(ownerClient, "report_item_history", { p_shop: dev.shopId, p_variant: v, p_limit: 50 });
  const seq = (t: string) => hist.filter((r) => r.txn_type === t).map((r) => Number(r.server_seq));
  expect(Math.min(...seq("sale"), ...seq("transfer"))).toBeGreaterThan(Math.max(...seq("stock_in")));
  expect(hist.map((r) => r.txn_type)).toEqual(["stock_in", "stock_in", "sale", "transfer", "opening"]);
  expect(hist.slice(0, 2).map((r) => r.to_location_id)).toEqual([R2, R1]);       // same moment: application order
  // reconciliation: the last "after" of each place is the server balance, and the ledger equals the balances
  const { ledger, balances } = await ledgerAndBalances(dev.shopId);
  expect(ledger).toEqual(balances);
  const last = new Map<string, number>();
  for (const r of [...hist].reverse()) {
    if (r.from_location_id) last.set(`${r.from_location_id}|${r.from_condition}`, Number(r.from_after));
    if (r.to_location_id) last.set(`${r.to_location_id}|${r.to_condition}`, Number(r.to_after));
  }
  const placeTotal = (loc: string) => Object.entries(balances).filter(([k]) => k.startsWith(`${loc}|${v}|`)).reduce((t, [, q]) => t + q, 0);
  expect([last.get(`${R1}|sellable`), last.get(`${R2}|sellable`)]).toEqual([placeTotal(R1), placeTotal(R2)]);
  expect(Number(hist[0].total_after)).toBe(17);
  await ctx.close();
});
