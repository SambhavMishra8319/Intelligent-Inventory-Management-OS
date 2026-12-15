import { expect, type Page } from "@playwright/test";
import { admin } from "../db/helpers";

/** Screen-level helpers for business workflow tests: each step goes through the UI as a shop owner would. */

export async function addLocation(page: Page, code: string, name: string) {
  await page.goto("/locations");
  await page.getByRole("button", { name: "Add location" }).first().click();
  await page.getByLabel("Code").fill(code);
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("link", { name: new RegExp(`${code}\\s*${name}`) })).toBeVisible();
}

/** Picks the location option whose label starts with the code (options read "S1 — Shelf 1"). */
export async function pickLocation(page: Page, label: string | RegExp, code: string) {
  const select = typeof label === "string" ? page.getByLabel(label, { exact: true }) : page.getByLabel(label);
  await select.selectOption((await select.locator("option", { hasText: `${code} — ` }).first().getAttribute("value"))!);
}

export async function addProduct(page: Page, name: string, price: string, variants: { name: string; price: string }[] = []) {
  await page.goto("/products/edit");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Selling price (₹)").first().fill(price);
  for (const [i, v] of variants.entries()) {
    await page.getByRole("button", { name: "Variant" }).click();
    await page.getByLabel("Variant name").nth(i).fill(v.name);
    await page.getByLabel("Selling price (₹)").nth(i + 1).fill(v.price);
  }
  await page.getByTestId("save-product").click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
}

export async function pickProduct(page: Page, search: string, option: RegExp) {
  await page.getByTestId("product-search").fill(search);
  await page.getByRole("option", { name: option }).click();
}

type Mode = "in" | "out" | "transfer" | "adjust" | "condition";
export interface MoveLine { search: string; option: RegExp; label: string; qty: string; dir?: "+" | "-"; from?: string; to?: string }

/** One stock movement document through /stock/move. */
export async function move(page: Page, mode: Mode, p: { from?: string; to?: string; reason?: string; opening?: boolean; lines: MoveLine[] }) {
  await page.goto(`/stock/move?mode=${mode}`);
  if (mode === "in") await pickLocation(page, "Into location", p.to!);
  if (mode !== "in") await pickLocation(page, mode === "transfer" ? "From" : "Location", p.from!);
  if (mode === "transfer") await pickLocation(page, "To", p.to!);
  if (p.reason) await page.getByLabel(mode === "in" || mode === "transfer" ? "Note (optional)" : "Reason").fill(p.reason);
  if (p.opening) await page.getByLabel("Opening stock (first-time entry)").check();
  for (const l of p.lines) {
    await pickProduct(page, l.search, l.option);
    const row = page.locator("li", { has: page.getByLabel(`Quantity of ${l.label}`, { exact: true }) });
    if (l.dir) await row.getByLabel("Direction").selectOption(l.dir);
    if (l.from) await row.getByLabel("From condition").selectOption(l.from);
    if (l.to) await row.getByLabel("To condition").selectOption(l.to);
    await page.getByLabel(`Quantity of ${l.label}`, { exact: true }).fill(l.qty);
  }
  await page.getByTestId("save-movement").click();
  await expect(page.getByText("Saved on this device").first()).toBeVisible();
}

/** A one-line sale at the till; returns the bill number shown. */
export async function sell(page: Page, p: { search: string; option: RegExp; qty: string; customer?: string; method?: "cash" | "upi" | "card" | "credit"; total?: string }) {
  await page.goto("/sell");
  await pickProduct(page, p.search, p.option);
  await page.getByLabel("Quantity").fill(p.qty);
  await page.getByLabel("Quantity").blur();
  if (p.customer) await page.getByLabel("Customer (optional)").selectOption({ label: p.customer });
  if (p.total) await expect(page.getByTestId("cart-total")).toHaveText(p.total);
  await page.getByRole("button", { name: "Pay (F9)" }).click();
  if (p.method && p.method !== "cash") await page.getByRole("radio", { name: p.method }).click();
  await page.getByTestId("complete-sale").click();
  await expect(page.getByText("This is a bill, not a tax invoice.")).toBeVisible();
}

export async function syncNow(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect(page.getByTestId("sync-indicator")).toHaveAttribute("data-state", "Synced", { timeout: 60_000 });
  await expect(page.getByTestId("pending-count")).toContainText("0 pending");
}

export type Key = string;
export const key = (loc: string, variant: string, cond: string, batch: string | null = null): Key => `${loc}|${variant}|${batch ?? ""}|${cond}`;

/** Ledger sums and cached balances for a shop, keyed by location, variant, batch and condition (non-zero entries only). */
export async function ledgerAndBalances(shopId: string) {
  const a = admin();
  const { data: tx } = await a.from("inventory_transactions").select("qty,from_location_id,from_condition,to_location_id,to_condition,variant_id,batch_id").eq("shop_id", shopId);
  const ledger = new Map<Key, number>();
  const addTo = (k: Key, q: number) => ledger.set(k, Math.round(((ledger.get(k) ?? 0) + q) * 1000) / 1000);
  for (const t of tx ?? []) {
    if (t.to_location_id) addTo(key(t.to_location_id, t.variant_id, t.to_condition, t.batch_id), Number(t.qty));
    if (t.from_location_id) addTo(key(t.from_location_id, t.variant_id, t.from_condition, t.batch_id), -Number(t.qty));
  }
  const { data: bal } = await a.from("inventory_balances").select("location_id,variant_id,batch_id,condition,qty").eq("shop_id", shopId);
  const balances = new Map<Key, number>();
  for (const b of bal ?? []) if (Number(b.qty) !== 0) balances.set(key(b.location_id, b.variant_id, b.condition, b.batch_id), Number(b.qty));
  for (const [k, v] of [...ledger]) if (v === 0) ledger.delete(k);
  return { ledger: Object.fromEntries([...ledger].sort()), balances: Object.fromEntries([...balances].sort()), txCount: tx?.length ?? 0 };
}

export async function ids(orgId: string, shopId: string) {
  const a = admin();
  const { data: locs } = await a.from("locations").select("id,code,kind").eq("shop_id", shopId);
  const { data: vars } = await a.from("product_variants").select("id,name,is_default,product_id,products(name)").eq("organization_id", orgId);
  const loc = (code: string) => locs!.find((l) => l.code === code)!.id as string;
  const variant = (product: string, name: string | null = null) => vars!.find((v) =>
    (v.products as unknown as { name: string }).name === product && (name === null ? v.is_default : v.name === name))!.id as string;
  return { loc, variant, receiving: locs!.find((l) => l.kind === "receiving")!.id as string };
}
