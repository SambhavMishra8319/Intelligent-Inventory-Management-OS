import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addStaff, admin, envelope, id, location, op, product, registerDevice, rpc, send, setupOrg, stockIn, type Org } from "./helpers";
import { cartTotals } from "@/lib/tax";

/**
 * Phase 6 in-app notifications (D57). The scan derives notifications from business records; it must deduplicate,
 * resolve and re-raise, show each kind only to its audience, keep money to financial audiences and supplier money on
 * the cost channel, and never change a business record. Scans run with explicit times so ageing is exact.
 */
const DAY = "2026-11-10";                       // a credit sale on this day
const NOW = "2026-12-14T06:30:00Z";             // 34 days later, 12:00 in India
type N = { id: string; kind: string; subject_key: string; audience: string; title: string; body: string; link: string; severity: string;
  data: Record<string, unknown>; episode: number; resolved_at: string | null; recipient_user_id: string | null; shop_id: string | null;
  updated_at: string };

let O: Org;
let L: string;
let seq = 0;
const ids = { cup: { productId: "", variantId: "" }, plate: { productId: "", variantId: "" }, bowl: { productId: "", variantId: "" },
  supplier: "", poDraft: "", poLate: "", cust: "", invoice: "", writeOff: "", conflictOp: "" };
let inv: Awaited<ReturnType<typeof addStaff>>, sales: Awaited<ReturnType<typeof addStaff>>, mgr: Awaited<ReturnType<typeof addStaff>>;

const scan = async (at = NOW, shop = O.shopId) => {
  const { data, error } = await admin().rpc("notifications_scan", { p_shop: shop, p_now: at });
  if (error) throw error;
  return data as { shop: number; organization: number };
};
const all = async (table = "notifications", org = O.orgId) => {
  const { data, error } = await admin().from(table).select("*").eq("organization_id", org);
  if (error) throw error;
  return data as N[];
};
const open = async (kind: string, table = "notifications") => (await all(table)).filter((n) => n.kind === kind && !n.resolved_at);
const visible = async (c: SupabaseClient, table = "notifications") => {
  const { data, error } = await c.from(table).select("kind,subject_key,data").eq("organization_id", O.orgId);
  if (error) throw error;
  return data as Pick<N, "kind" | "subject_key" | "data">[];
};
const kinds = (rows: { kind: string }[]) => [...new Set(rows.map((r) => r.kind))].sort();
const applied = async (type: string, payload: Record<string, unknown>, opts: Parameters<typeof op>[3] = {}) => {
  const r = await op(O, type, payload, opts);
  expect(r.status, `${type}: ${JSON.stringify(r)}`).toMatch(/^applied/);
  return r;
};
function sale(lines: { variantId: string; qty: string; price: string }[], method: string, extra: Record<string, unknown> = {}) {
  const t = cartTotals(lines.map((l) => ({ qty: l.qty, unitPrice: l.price, discount: "0.00", taxRate: "0" })), "inclusive");
  return { saleId: id(), documentNo: `${O.device.series}/26-27/N${String(++seq).padStart(5, "0")}`, priceMode: "inclusive",
    lines: lines.map((l, i) => ({ id: id(), variantId: l.variantId, locationId: L, name: "Item", qty: l.qty, unitPrice: l.price, discount: "0.00",
      taxRate: "0", taxableValue: t.amounts[i].taxable, taxAmount: t.amounts[i].tax, lineTotal: t.amounts[i].total })),
    payments: [{ method, amount: t.grandTotal }], totals: { grandTotal: t.grandTotal }, ...extra };
}
/** Everything the scan must never touch, for this organization */
async function businessSnapshot() {
  const tables = ["inventory_balances", "inventory_transactions", "stock_documents", "sales", "sale_items", "sale_payments", "customer_payments",
    "purchase_orders", "purchase_order_items", "purchase_invoices", "supplier_payments", "stock_discrepancies", "sync_conflicts",
    "shop_variant_settings", "customers", "suppliers", "expenses"];
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    const { data, error } = await admin().from(t).select("*").eq("organization_id", O.orgId).order("id");
    if (error) throw error;
    out[t] = data;
  }
  return out;
}

beforeAll(async () => {
  O = await setupOrg("notif");
  inv = await addStaff(O, "inventory", "notif-inv");
  sales = await addStaff(O, "sales", "notif-sales");
  mgr = await addStaff(O, "manager", "notif-mgr");
  L = await location(O, "N1");
  ids.cup = await product(O, "Clay cup", "40.00");
  ids.plate = await product(O, "Clay plate", "90.00");
  ids.bowl = await product(O, "Clay bowl", "60.00");
  await applied("variant_settings.set", { variantId: ids.cup.variantId, settings: { min_stock: "10", reorder_qty: "24" } });
  await applied("variant_settings.set", { variantId: ids.plate.variantId, settings: { min_stock: "5" } });
  await applied("variant_settings.set", { variantId: ids.bowl.variantId, settings: { min_stock: "2" } });
  await stockIn(O, ids.cup.variantId, L, "4");                 // low: 4 ≤ 10
  await stockIn(O, ids.bowl.variantId, L, "50");               // fine; the plate has none: out of stock

  ids.supplier = id();
  await applied("supplier.upsert", { id: ids.supplier, fields: { name: "Potter " + ids.supplier.slice(-5) } });
  ids.poDraft = id();                                           // waits for approval
  await applied("po.create", { id: ids.poDraft, poNo: "PO-D" + id().slice(-5), supplierId: ids.supplier, items: [{ id: id(), variantId: ids.bowl.variantId, qty: "10" }] });
  ids.poLate = id();                                            // approved, expected 1 Dec, not received: overdue; the plate is on order
  await applied("po.create", { id: ids.poLate, poNo: "PO-L" + id().slice(-5), supplierId: ids.supplier, expectedDate: "2026-12-01",
    items: [{ id: id(), variantId: ids.plate.variantId, qty: "20" }] });
  await applied("po.approve", { id: ids.poLate });

  ids.cust = id();                                              // 50 on credit on DAY, 20 paid: 30 due, all older than 30 days
  await applied("customer.upsert", { id: ids.cust, fields: { name: "Meena " + ids.cust.slice(-4), credit_limit: "1000.00" } });
  await applied("sale.complete", sale([{ variantId: ids.bowl.variantId, qty: "1", price: "50.00" }], "credit", { customerId: ids.cust }),
    { occurredAt: `${DAY}T06:30:00Z` });
  await applied("customer.payment", { id: id(), customerId: ids.cust, amount: "20.00", method: "cash", reference: "" });

  ids.invoice = id();                                           // supplier: 125 invoiced, due 10 Dec; 100 paid: 25 overdue
  await applied("cost.purchase_invoice", { id: ids.invoice, supplierId: ids.supplier, invoiceNo: "INV-" + id().slice(-5), invoiceDate: "2026-12-01",
    dueDate: "2026-12-10", amount: "125.00", taxAmount: "0" }, { client: O.owner.client });
  await applied("cost.supplier_payment", { id: id(), supplierId: ids.supplier, amount: "100.00", method: "upi", paidAt: "2026-12-02",
    allocations: [{ invoiceId: ids.invoice, amount: "100.00" }] }, { client: O.owner.client });
  const { data: inv1 } = await admin().from("purchase_invoices").select("due_date").eq("id", ids.invoice).single();
  expect(inv1!.due_date).toBe("2026-12-10");

  await applied("stock.condition", { documentId: id(), reason: "Dropped", lines: [{ variantId: ids.bowl.variantId, locationId: L,
    fromCondition: "sellable", toCondition: "damaged", qty: "2" }] }, { occurredAt: "2026-12-13T05:00:00Z" });
  ids.writeOff = id();
  await applied("stock.write_off", { documentId: ids.writeOff, reasonCode: "damaged", note: "Cracked", lines: [{ variantId: ids.bowl.variantId,
    locationId: L, condition: "damaged", qty: "1" }] }, { occurredAt: "2026-12-13T06:00:00Z" });

  // a cup sold for cash; then 2 plates sold with none in stock: the sale is kept and a discrepancy opens (D14)
  await applied("sale.complete", sale([{ variantId: ids.cup.variantId, qty: "1", price: "40.00" }], "cash"), { occurredAt: "2026-12-13T07:00:00Z" });
  const shortRes = await op(O, "sale.complete", sale([{ variantId: ids.plate.variantId, qty: "2", price: "90.00" }], "cash"), { occurredAt: "2026-12-13T08:00:00Z" });
  expect(shortRes.status).toBe("applied_with_issue");

  // the inventory staff tries to approve the draft: refused, an open conflict that is theirs
  const env = await envelope(O, "po.approve", { id: ids.poDraft }, { actor: inv.id });
  ids.conflictOp = env.opId;
  expect((await send(O, env)).reason).toBe("approval_required");
}, 120_000);

describe("in-app notifications (D57)", () => {
  it("raises one notification per event with its audience, severity and link; a second scan changes nothing", async () => {
    const before = await businessSnapshot();
    const first = await scan();
    expect(first.shop).toBeGreaterThan(0);
    const rows = await all();
    const by = (kind: string) => rows.filter((n) => n.kind === kind);
    expect(by("stock_low").map((n) => [n.subject_key, n.audience, n.body])).toEqual([[ids.cup.variantId, "stock.move", "3 left (minimum 10)."]]);
    expect(by("stock_out").map((n) => [n.subject_key, n.severity, n.link])).toEqual([[ids.plate.variantId, "critical", `/products/view?id=${ids.plate.productId}`]]);
    // the cup is low and not on order: suggest its reorder quantity; the plate is on the late order: no suggestion
    expect(by("reorder_suggestion").map((n) => [n.subject_key, n.data.suggest])).toEqual([[ids.cup.variantId, 24]]);
    expect(by("po_overdue").map((n) => [n.subject_key, n.link, n.data.daysLate])).toEqual([[ids.poLate, `/purchases/view?id=${ids.poLate}`, 13]]);
    expect(by("approval_pending").map((n) => [n.subject_key, n.audience])).toEqual([["po:" + ids.poDraft, "po.approve"]]);
    expect(by("stock_written_off").map((n) => n.title).sort()).toEqual(["Damaged stock recorded", "Stock written off"]);
    expect(by("stock_written_off").find((n) => n.subject_key === ids.writeOff)!.body).toBe("1 unit(s) of Clay bowl — Cracked.");
    expect(by("discrepancy_open").map((n) => [n.audience, n.data.openQty])).toEqual([["stock.adjust", 2]]);
    const conflict = by("sync_conflict");
    expect(conflict.map((n) => [n.audience, n.recipient_user_id, n.link])).toEqual([["conflict.resolve", inv.id, "/sync"]]);
    expect(by("customer_credit_overdue").map((n) => [n.shop_id, n.subject_key, n.body, n.data.money]))
      .toEqual([[null, ids.cust, "₹30.00 of ₹30.00 due is older than 30 day(s).", { overdue: 30, due: 30 }]]);
    expect(by("supplier_payment_due")).toEqual([]);              // never in the plain table
    const cost = await all("cost_notifications");
    expect(cost.map((n) => [n.kind, n.subject_key, n.severity, n.audience, n.data.money])).toEqual([["supplier_payment_due", ids.supplier,
      "critical", "cost.view", { dueNow: 25, overdue: 25, balance: 25 }]]);
    expect(cost[0].body).toBe("₹25.00 due (₹25.00 overdue), earliest due 10 Dec 2026. Balance ₹25.00.");
    // no amounts outside financial audiences
    for (const n of rows) if (!["finance.view", "cost.view", "org.manage"].includes(n.audience)) expect(n.data.money, n.kind).toBeUndefined();

    const again = await scan();
    expect(again).toEqual({ shop: 0, organization: 0 });
    const rows2 = await all();
    expect(rows2.map((n) => [n.id, n.episode, n.updated_at]).sort()).toEqual(rows.map((n) => [n.id, n.episode, n.updated_at]).sort());
    expect(await businessSnapshot()).toEqual(before);           // the scan wrote nothing but notifications
  });

  it("each person sees only the kinds for their permissions; another organization and a disabled member see none", async () => {
    expect(kinds(await visible(O.owner.client))).toEqual(["approval_pending", "customer_credit_overdue", "discrepancy_open", "po_overdue",
      "reorder_suggestion", "stock_low", "stock_out", "stock_written_off", "sync_conflict"]);
    // inventory staff: stock.move and po.create, plus their own refused operation; no money, no approvals, no damage review
    expect(kinds(await visible(inv.client))).toEqual(["po_overdue", "reorder_suggestion", "stock_low", "stock_out", "sync_conflict"]);
    expect(kinds(await visible(sales.client))).toEqual([]);
    expect(kinds(await visible(mgr.client))).toEqual(["approval_pending", "customer_credit_overdue", "discrepancy_open", "po_overdue",
      "reorder_suggestion", "stock_low", "stock_out", "stock_written_off", "sync_conflict"]);
    // supplier money: cost.view only (owner, manager)
    expect(kinds(await visible(O.owner.client, "cost_notifications"))).toEqual(["supplier_payment_due"]);
    expect(kinds(await visible(mgr.client, "cost_notifications"))).toEqual(["supplier_payment_due"]);
    expect(await visible(inv.client, "cost_notifications")).toEqual([]);
    expect(await visible(sales.client, "cost_notifications")).toEqual([]);

    const other = await setupOrg("notif-other");
    expect(await visible(other.owner.client)).toEqual([]);
    const { data: leak } = await other.owner.client.from("notifications").select("id").limit(1000);
    expect(leak ?? []).toEqual([]);
    await rpc(O.owner.client, "set_member_status", { p_org: O.orgId, p_user: mgr.id, p_status: "disabled" });
    try {
      expect(await visible(mgr.client)).toEqual([]);
      expect(await visible(mgr.client, "cost_notifications")).toEqual([]);
    } finally {
      await rpc(O.owner.client, "set_member_status", { p_org: O.orgId, p_user: mgr.id, p_status: "active" });
    }
    // nobody can write notifications directly
    const { error } = await O.owner.client.from("notifications").update({ title: "x" }).eq("organization_id", O.orgId).select();
    expect(error ?? (await all()).every((n) => n.title !== "x")).toBeTruthy();
    const ins = await admin().from("notifications").insert({ organization_id: O.orgId, shop_id: O.shopId, kind: "stock_low", subject_key: "x",
      audience: "stock.move", severity: "info", title: "t", body: "b", link: "/", data: { money: { a: 1 } } });
    expect(ins.error?.message).toMatch(/check constraint/);
  });

  it("read, unread and dismiss are the person's own, saved through operations; a resend is applied once", async () => {
    const [low] = await open("stock_low");
    const env = await envelope(O, "notification.mark", { notificationId: low.id, episode: low.episode, read: true }, { actor: inv.id });
    expect((await send(O, env)).status).toBe("applied");
    expect((await send(O, env)).status).toBe("duplicate");
    const state = async (user: string, nid = low.id) =>
      (await admin().from("notification_states").select("read_episode,dismissed_episode,shop_id").eq("notification_id", nid).eq("user_id", user).maybeSingle()).data;
    expect(await state(inv.id)).toEqual({ read_episode: 1, dismissed_episode: 0, shop_id: O.shopId });
    expect(await state(O.owner.id)).toBeNull();                 // the owner's state is untouched
    await applied("notification.mark", { notificationId: low.id, episode: 1, read: false }, { actor: inv.id });
    expect(await state(inv.id)).toEqual({ read_episode: 0, dismissed_episode: 0, shop_id: O.shopId });
    await applied("notification.mark", { notificationId: low.id, episode: 1, dismissed: true }, { actor: inv.id });
    expect(await state(inv.id)).toEqual({ read_episode: 1, dismissed_episode: 1, shop_id: O.shopId });
    // only your own state is readable
    const { data: mine } = await inv.client.from("notification_states").select("user_id").eq("organization_id", O.orgId);
    expect(new Set((mine ?? []).map((r) => r.user_id))).toEqual(new Set([inv.id]));
    // the sales staff cannot mark a stock notification (not for them); the inventory staff can mark their own conflict
    const r = await op(O, "notification.mark", { notificationId: low.id, episode: 1, read: true }, { actor: sales.id });
    expect([r.status, r.reason]).toEqual(["rejected", "permission_denied"]);
    const [conf] = await open("sync_conflict");
    await applied("notification.mark", { notificationId: conf.id, episode: 1, read: true }, { actor: inv.id });
    // supplier money: the inventory staff cannot mark it; the manager can
    const [due] = await open("supplier_payment_due", "cost_notifications");
    expect((await op(O, "notification.mark", { notificationId: due.id, episode: 1, read: true }, { actor: inv.id })).reason).toBe("permission_denied");
    await applied("notification.mark", { notificationId: due.id, episode: 1, read: true }, { actor: mgr.id });
    expect(await state(mgr.id, due.id)).toEqual({ read_episode: 1, dismissed_episode: 0, shop_id: null });
    expect((await op(O, "notification.mark", { notificationId: low.id, episode: 0, read: true })).reason).toBe("invalid_payload");
    expect((await op(O, "notification.mark", { notificationId: id(), episode: 1, read: true })).reason).toBe("invalid_reference");
  });

  it("resolves when the cause goes away and raises a new, unread episode when it returns", async () => {
    const [low] = await open("stock_low");
    await stockIn(O, ids.cup.variantId, L, "20");                // 23 available: no longer low
    await scan();
    const after = (await all()).find((n) => n.id === low.id)!;
    expect(after.resolved_at).not.toBeNull();
    expect(await open("reorder_suggestion")).toEqual([]);
    await applied("stock.out", { documentId: id(), reason: "Display", lines: [{ variantId: ids.cup.variantId, locationId: L, qty: "15" }] });
    await scan();
    const back = (await all()).find((n) => n.id === low.id)!;    // same row, deduplicated
    expect([back.resolved_at, back.episode, back.body]).toEqual([null, 2, "8 left (minimum 10)."]);
    // the inventory staff read and dismissed episode 1: episode 2 is unread for them
    const { data: st } = await admin().from("notification_states").select("read_episode,dismissed_episode").eq("notification_id", low.id).eq("user_id", inv.id).single();
    expect(st!.read_episode < back.episode && st!.dismissed_episode < back.episode).toBe(true);
    // events are never resolved by a scan, even after their window
    await scan("2027-01-30T06:30:00Z");
    expect((await all()).filter((n) => n.kind === "stock_written_off").every((n) => n.resolved_at === null)).toBe(true);
    await scan();
  });

  it("shop settings switch kinds off and change thresholds; only Shop management may change them", async () => {
    const r = await op(O, "notification.settings_set", { kind: "stock_low", enabled: false }, { actor: inv.id });
    expect([r.status, r.reason]).toEqual(["rejected", "permission_denied"]);
    expect((await op(O, "notification.settings_set", { kind: "stock_low", enabled: true, threshold: 5 })).reason).toBe("invalid_payload");
    expect((await op(O, "notification.settings_set", { kind: "nope", enabled: true })).reason).toBe("invalid_payload");
    expect((await op(O, "notification.settings_set", { kind: "po_overdue", enabled: true, threshold: -1 })).reason).toBe("invalid_payload");

    await applied("notification.settings_set", { kind: "stock_low", enabled: false });
    await scan();
    expect(await open("stock_low")).toEqual([]);
    await applied("notification.settings_set", { kind: "stock_low", enabled: true });
    await scan();
    expect((await open("stock_low")).map((n) => n.episode)).toEqual([3]);

    await applied("notification.settings_set", { kind: "po_overdue", enabled: true, threshold: 20 });   // 13 days late < 20 days' grace
    await scan();
    expect(await open("po_overdue")).toEqual([]);
    // organization kinds: a row for the whole business (customers and suppliers are shared by all shops)
    await applied("notification.settings_set", { kind: "customer_credit_overdue", enabled: true, threshold: 60 });   // 34 days old < 60
    await scan();
    expect(await open("customer_credit_overdue")).toEqual([]);
    const { data: set } = await admin().from("notification_settings").select("kind,shop_id,threshold").eq("organization_id", O.orgId).order("kind");
    expect(set).toEqual([{ kind: "customer_credit_overdue", shop_id: null, threshold: 60 }, { kind: "po_overdue", shop_id: O.shopId, threshold: 20 },
      { kind: "stock_low", shop_id: O.shopId, threshold: null }]);
    await applied("notification.settings_set", { kind: "customer_credit_overdue", enabled: true, threshold: 30 });
    await applied("notification.settings_set", { kind: "po_overdue", enabled: true, threshold: 0 });
    await scan();
    expect((await open("customer_credit_overdue")).length).toBe(1);
  });

  it("devices pull their shop's notifications and the organization's; supplier money only on the cost channel; refresh needs the device", async () => {
    const pull = async (dev = O.device, costs = false, client = dev.client) => {
      const out: { e: string; id: string; row: Record<string, unknown> | null }[] = [];
      let cursor = 0;
      for (;;) {
        const p = await rpc<{ changes: typeof out; nextCursor: number; hasMore: boolean }>(client, "sync_pull",
          { p_device: dev.id, p_secret: dev.secret, p_cursor: cursor, p_limit: 1000, p_meta: {}, p_costs: costs });
        out.push(...p.changes); cursor = p.nextCursor;
        if (!p.hasMore) break;
      }
      return out;
    };
    const plain = await pull();
    const pulled = plain.filter((c) => c.e === "notifications" && c.row && !(c.row as { resolved_at: string | null }).resolved_at);
    expect(kinds(pulled.map((c) => c.row as { kind: string }))).toContain("customer_credit_overdue");
    expect(plain.some((c) => c.e === "cost_notifications")).toBe(false);
    expect(plain.some((c) => c.e === "notification_states")).toBe(true);
    const costs = await pull(O.device, true, O.owner.client);
    expect(costs.filter((c) => c.e === "cost_notifications").map((c) => (c.row as { kind: string }).kind)).toEqual(["supplier_payment_due"]);

    // a second shop's device gets the organization's notifications but none of shop 1's
    const shop2 = await rpc<{ shopId?: string } | string>(O.owner.client, "create_shop", { p_org: O.orgId, p_code: "S2", p_name: "Second" });
    const shop2Id = typeof shop2 === "string" ? shop2 : (shop2 as { shopId: string }).shopId;
    const dev2 = await registerDevice(O.owner.client, shop2Id, "Shop 2 laptop");
    const p2 = (await pull(dev2)).filter((c) => c.e === "notifications" && c.row);
    expect(p2.every((c) => (c.row as { shop_id: string | null }).shop_id === null)).toBe(true);
    expect(p2.length).toBeGreaterThan(0);

    // refresh: device credentials required; at most once a minute
    const bad = await O.device.client.rpc("notifications_refresh", { p_device: O.device.id, p_secret: "wrong" });
    expect(bad.error?.message).toMatch(/device_auth_failed/);
    const stranger = await setupOrg("notif-stranger");
    const foreign = await stranger.owner.client.rpc("notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret });
    expect(foreign.error?.message).toMatch(/caller_not_enrolled/);
    // a scan by any path (here the service scan; also the scheduler, D59) counts: a refresh within a minute does not scan again
    await scan(new Date().toISOString());
    const r1 = await rpc<{ scanned: boolean }>(O.device.client, "notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret });
    const r2 = await rpc<{ scanned: boolean }>(O.device.client, "notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret });
    expect([r1.scanned, r2.scanned]).toEqual([false, false]);
    const direct = await O.owner.client.rpc("notifications_scan", { p_shop: O.shopId });
    expect(direct.error).toBeTruthy();                          // the service-role entry point is not for users
  });

  it("a device with unsent work that stopped syncing, and the owner's daily summary", async () => {
    await rpc(O.device.client, "sync_pull", { p_device: O.device.id, p_secret: O.device.secret, p_cursor: 0, p_limit: 1,
      p_meta: { pendingCount: 3 }, p_costs: false });
    const later = new Date(Date.now() + 25 * 3600_000).toISOString();
    await scan(later);
    const stale = await open("device_stale");
    expect(stale.map((n) => [n.subject_key, n.audience, n.data.pending])).toEqual([[O.device.id, "device.manage", 3]]);
    // summary of the previous business day for the owner only: the shop was created today, so "later" summarises today
    const indiaDate = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3600_000).toISOString().slice(0, 10);
    const day = indiaDate(new Date(Date.parse(later) - 86400_000).toISOString());
    const sums = (await all()).filter((n) => n.kind === "daily_summary" && n.subject_key === day);
    expect(sums.map((n) => [n.audience, n.link])).toEqual([["org.manage", "/reports"]]);
    // the day's own sales, counted by business date
    const { data: daySales } = await admin().from("sales").select("grand_total,occurred_at").eq("shop_id", O.shopId);
    const today = (daySales ?? []).filter((x) => indiaDate(x.occurred_at) === day);
    expect(sums[0].data.bills).toBe(today.length);
    expect((sums[0].data.money as { sales: number }).sales).toBe(today.reduce((t, x) => t + Number(x.grand_total), 0));
    expect(kinds(await visible(mgr.client))).not.toContain("daily_summary");
    expect(kinds(await visible(O.owner.client))).toContain("daily_summary");
    await rpc(O.device.client, "sync_pull", { p_device: O.device.id, p_secret: O.device.secret, p_cursor: 0, p_limit: 1,
      p_meta: { pendingCount: 0 }, p_costs: false });
    await scan(later);
    expect(await open("device_stale")).toEqual([]);
  });

  it("all policies stay set-based (D54)", async () => {
    const { data, error } = await admin().rpc("rls_policy_check");
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});
