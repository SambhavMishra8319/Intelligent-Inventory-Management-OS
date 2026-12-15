import { describe, expect, it } from "vitest";
import { addStaff, admin, id, location, op, product, rpc, setupOrg, stockIn, type Org } from "./helpers";

/**
 * D59: the scheduled scan inside the database (pg_cron). It reuses the device-sync scan, so the same notifications
 * appear; concurrent scans of one shop create and log each notification once; repeated and missed runs are safe;
 * a failing shop is recorded and skipped; business records are never touched. Each test restricts the run to its own
 * organizations (p_orgs), so the development database's other data and the live job do not affect it.
 */
const DAY = 86_400_000;
type Run = { run: number; due: number; scanned: number; failed: number; changed: number; errors: { ok: boolean; message?: string; shop?: string }[] };
type N = { id: string; kind: string; subject_key: string; title: string; body: string; episode: number; resolved_at: string | null; shop_id: string | null };

const runScheduled = async (orgs: string[], at = new Date().toISOString(), minAge = "0 seconds", max = 500) => {
  const { data, error } = await admin().rpc("notifications_run_scheduled", { p_now: at, p_min_age: minAge, p_max_scopes: max, p_orgs: orgs });
  if (error) throw error;
  return data as Run;
};
const rows = async (org: string, table = "notifications") => {
  const { data, error } = await admin().from(table).select("*").eq("organization_id", org);
  if (error) throw error;
  return data as N[];
};
const ok = async (O: Org, type: string, payload: Record<string, unknown>, opts: Parameters<typeof op>[3] = {}) => {
  const r = await op(O, type, payload, opts);
  expect(r.status, `${type}: ${JSON.stringify(r)}`).toMatch(/^applied/);
};

/** A shop with a cup below its minimum (low stock, reorder suggestion) and a supplier invoice overdue (cost channel). */
async function shopWithAlerts(label: string) {
  const O = await setupOrg(label);
  const L = await location(O, "S1");
  const cup = await product(O, "Clay cup", "40.00");
  await ok(O, "variant_settings.set", { variantId: cup.variantId, settings: { min_stock: "10", reorder_qty: "24" } });
  await stockIn(O, cup.variantId, L, "4");
  const supplier = id();
  await ok(O, "supplier.upsert", { id: supplier, fields: { name: "Potter" } });
  await ok(O, "cost.purchase_invoice", { id: id(), supplierId: supplier, invoiceNo: "INV-1", invoiceDate: "2026-11-01", dueDate: "2026-11-10",
    amount: "125.00", taxAmount: "0" }, { client: O.owner.client });
  return { O, L, cup };
}

describe("scheduled notification scan (D59)", () => {
  it("produces exactly what a device-sync scan produces, on the right channel, for the right organization", async () => {
    const a = await shopWithAlerts("sched-a");
    const b = await shopWithAlerts("sched-b");
    const r = await runScheduled([a.O.orgId]);
    expect([r.due, r.scanned, r.failed]).toEqual([2, 2, 0]);              // the shop and the organization rules
    await rpc(b.O.device.client, "notifications_refresh", { p_device: b.O.device.id, p_secret: b.O.device.secret });
    const shape = (ns: N[]) => ns.map((n) => [n.kind, n.title, n.body, n.episode]).sort();
    expect(shape(await rows(a.O.orgId))).toEqual(shape(await rows(b.O.orgId)));
    expect(shape(await rows(a.O.orgId)).map((x) => x[0])).toEqual(["reorder_suggestion", "stock_low"]);
    expect((await rows(a.O.orgId, "cost_notifications")).map((n) => [n.kind, n.shop_id])).toEqual([["supplier_payment_due", null]]);
    expect(shape(await rows(a.O.orgId, "cost_notifications"))).toEqual(shape(await rows(b.O.orgId, "cost_notifications")));
    // only organization A's records were touched by A's run; recipients still follow roles
    const seller = await addStaff(a.O, "sales", "sched-seller");
    expect((await seller.client.from("notifications").select("id").eq("organization_id", a.O.orgId)).data).toEqual([]);
    expect((await seller.client.from("cost_notifications").select("id").eq("organization_id", a.O.orgId)).data).toEqual([]);
    expect((await b.O.owner.client.from("notifications").select("id").eq("organization_id", a.O.orgId)).data).toEqual([]);
  });

  it("is safe to repeat: a second run changes nothing, and recently scanned shops are skipped", async () => {
    const { O } = await shopWithAlerts("sched-repeat");
    const first = await runScheduled([O.orgId]);
    expect(first.changed).toBeGreaterThan(0);
    const before = (await rows(O.orgId)).map((n) => [n.id, n.episode]).sort();
    expect((await runScheduled([O.orgId])).changed).toBe(0);
    const throttled = await runScheduled([O.orgId], new Date().toISOString(), "10 minutes");
    expect([throttled.due, throttled.scanned]).toEqual([0, 0]);
    expect((await rows(O.orgId)).map((n) => [n.id, n.episode]).sort()).toEqual(before);
  });

  it("concurrent scheduled runs, device refreshes and service scans create and log each notification once", async () => {
    const { O } = await shopWithAlerts("sched-race");
    const calls = await Promise.all([
      runScheduled([O.orgId]), runScheduled([O.orgId]), runScheduled([O.orgId]),
      admin().rpc("notifications_scan", { p_shop: O.shopId }).then((x) => { if (x.error) throw x.error; return x.data as { shop: number; organization: number }; }),
      rpc<{ changed: number }>(O.device.client, "notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret }),
    ]);
    const plain = await rows(O.orgId), cost = await rows(O.orgId, "cost_notifications");
    const keys = [...plain, ...cost].map((n) => `${n.kind}|${n.subject_key}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(plain.length + cost.length).toBe(3);
    expect([...plain, ...cost].every((n) => n.episode === 1)).toBe(true);
    const changed = (calls.slice(0, 3) as Run[]).reduce((t, c) => t + c.changed, 0)
      + (calls[3] as { shop: number; organization: number }).shop + (calls[3] as { shop: number; organization: number }).organization
      + (calls[4] as { changed: number }).changed;
    expect(changed).toBe(3);                                               // each row created by exactly one of the five
    const { data: log, error } = await admin().from("change_log").select("entity,entity_id")
      .eq("organization_id", O.orgId).in("entity", ["notifications", "cost_notifications"]);
    expect(error).toBeNull();
    expect(log!.length).toBe(3);                                           // and logged once for devices
  });

  it("under repeated concurrent scans, resolve and re-raise happen once each: one episode per return, no deadlock", async () => {
    const { O, L, cup } = await shopWithAlerts("sched-race2");
    const burst = () => Promise.all([
      runScheduled([O.orgId]), runScheduled([O.orgId]),
      admin().rpc("notifications_scan", { p_shop: O.shopId }).then((x) => { if (x.error) throw x.error; }),
      admin().rpc("notifications_scan", { p_shop: O.shopId }).then((x) => { if (x.error) throw x.error; }),
      rpc(O.device.client, "notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret }),
      rpc(O.device.client, "notifications_refresh", { p_device: O.device.id, p_secret: O.device.secret }),
    ]);
    await burst();
    const lowId = (await rows(O.orgId)).find((n) => n.kind === "stock_low")!.id;
    for (let round = 1; round <= 4; round++) {
      await stockIn(O, cup.variantId, L, "20");                             // 24: not low
      await burst();
      expect((await rows(O.orgId)).find((n) => n.id === lowId)!.resolved_at, `round ${round} resolved`).not.toBeNull();
      await ok(O, "stock.out", { documentId: id(), reason: "Display", lines: [{ variantId: cup.variantId, locationId: L, qty: "20" }] });
      await burst();
      const n = (await rows(O.orgId)).find((x) => x.id === lowId)!;
      expect([n.resolved_at, n.episode], `round ${round} raised`).toEqual([null, round + 1]);
    }
    const lows = (await rows(O.orgId)).filter((n) => n.kind === "stock_low");
    expect(lows.length).toBe(1);
    const { data: log } = await admin().from("change_log").select("entity_id").eq("organization_id", O.orgId).eq("entity_id", lowId);
    expect(log!.length).toBe(1 + 4 * 2);                                    // created, then 4 × (resolved, raised): each logged once
  });

  it("missed runs lose nothing: daily summaries catch up, damage events are found, state kinds are recomputed", async () => {
    const { O, L, cup } = await shopWithAlerts("sched-missed");
    await ok(O, "stock.condition", { documentId: id(), reason: "Dropped", lines: [{ variantId: cup.variantId, locationId: L, fromCondition: "sellable",
      toCondition: "damaged", qty: "1" }] });
    await ok(O, "sale.complete", { saleId: id(), documentNo: `${O.device.series}/26-27/M00001`, priceMode: "inclusive",
      lines: [{ id: id(), variantId: cup.variantId, locationId: L, name: "Clay cup", qty: "1", unitPrice: "40.00", discount: "0.00", taxRate: "0",
        taxableValue: "40.00", taxAmount: "0.00", lineTotal: "40.00" }], payments: [{ method: "cash", amount: "40.00" }], totals: { grandTotal: "40.00" } });
    // nothing ran for three days; the first run afterwards
    const later = new Date(Date.now() + 3 * DAY).toISOString();
    const r = await runScheduled([O.orgId], later);
    expect(r.failed).toBe(0);
    const india = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10);
    const days = [0, 1, 2].map((k) => india(Date.now() + k * DAY));
    const sums = (await rows(O.orgId)).filter((n) => n.kind === "daily_summary");
    expect(sums.map((n) => n.subject_key).sort()).toEqual(days);          // one per missed day, from the shop's first day
    expect(sums.find((n) => n.subject_key === days[0])!.body).toMatch(/^1 bill\(s\), sales ₹40\.00/);
    expect((await rows(O.orgId)).filter((n) => n.kind === "stock_written_off").length).toBe(1);
    expect((await rows(O.orgId)).filter((n) => n.kind === "stock_low" && !n.resolved_at).length).toBe(1);
    expect((await runScheduled([O.orgId], later)).changed).toBe(0);       // the same run again: nothing new
    // ten days off: the last 7 days are caught up; nothing older is recreated or removed
    const much = await runScheduled([O.orgId], new Date(Date.now() + 13 * DAY).toISOString());
    expect(much.failed).toBe(0);
    const after = (await rows(O.orgId)).filter((n) => n.kind === "daily_summary").map((n) => n.subject_key).sort();
    expect(after).toEqual([...days, ...[6, 7, 8, 9, 10, 11, 12].map((k) => india(Date.now() + k * DAY))].sort());
    await runScheduled([O.orgId]);                                         // back to today
  });

  it("resolves and re-raises through scheduled runs exactly as through device syncs", async () => {
    const { O, L, cup } = await shopWithAlerts("sched-resolve");
    await runScheduled([O.orgId]);
    const [low] = (await rows(O.orgId)).filter((n) => n.kind === "stock_low");
    await stockIn(O, cup.variantId, L, "20");
    await runScheduled([O.orgId]);
    expect((await rows(O.orgId)).find((n) => n.id === low.id)!.resolved_at).not.toBeNull();
    await ok(O, "stock.out", { documentId: id(), reason: "Display", lines: [{ variantId: cup.variantId, locationId: L, qty: "15" }] });
    await runScheduled([O.orgId]);
    const back = (await rows(O.orgId)).find((n) => n.id === low.id)!;
    expect([back.resolved_at, back.episode, back.body]).toEqual([null, 2, "9 left (minimum 10)."]);
    // a kind switched off in the shop's settings is resolved by the scheduled run too
    await ok(O, "notification.settings_set", { kind: "stock_low", enabled: false });
    await runScheduled([O.orgId]);
    expect((await rows(O.orgId)).find((n) => n.id === low.id)!.resolved_at).not.toBeNull();
  });

  it("a failing shop is recorded and skipped; the other organizations in the run are still scanned", async () => {
    const bad = await shopWithAlerts("sched-bad");
    const good = await shopWithAlerts("sched-good");
    const { data: state } = await admin().from("org_sync_state").select("*").eq("organization_id", bad.O.orgId).single();
    await admin().from("org_sync_state").delete().eq("organization_id", bad.O.orgId);     // this test's own organization
    try {
      const r = await runScheduled([bad.O.orgId, good.O.orgId]);
      expect(r.due).toBe(4);
      expect(r.failed).toBeGreaterThanOrEqual(1);
      expect(r.errors.every((e) => !e.ok && /org_sync_state missing/.test(e.message ?? ""))).toBe(true);
      expect(await rows(bad.O.orgId)).toEqual([]);                          // its scan rolled back: nothing half-written
      expect((await rows(good.O.orgId)).length).toBe(2);
    } finally {
      const { error } = await admin().from("org_sync_state").insert(state!);
      expect(error).toBeNull();
    }
    expect((await runScheduled([bad.O.orgId])).failed).toBe(0);             // next run recovers it
    expect((await rows(bad.O.orgId)).length).toBe(2);
  });

  it("never changes a business record", async () => {
    const { O } = await shopWithAlerts("sched-readonly");
    const tables = ["inventory_balances", "inventory_transactions", "stock_documents", "sales", "sale_payments", "customer_payments", "purchase_orders",
      "purchase_invoices", "supplier_payments", "stock_discrepancies", "shop_variant_settings", "customers", "suppliers", "expenses", "sync_operations"];
    const snap = async () => {
      const out: Record<string, unknown> = {};
      for (const t of tables) out[t] = (await admin().from(t).select("*").eq("organization_id", O.orgId)).data;
      return out;
    };
    const before = await snap();
    await runScheduled([O.orgId], new Date(Date.now() + 2 * DAY).toISOString());
    await runScheduled([O.orgId]);
    expect(await snap()).toEqual(before);
  });

  it("the job is scheduled every 15 minutes; status reports runs; disable and enable repair it; users cannot call any of it", async () => {
    const status = async () => {
      const { data, error } = await admin().rpc("notification_schedule_status");
      if (error) throw error;
      return data as { cronInstalled: boolean; job: { schedule: string; command: string; active: boolean } | null; runs: { id: number; finished_at: string | null }[] };
    };
    const s = await status();
    expect(s.cronInstalled).toBe(true);
    expect(s.job).toMatchObject({ schedule: "*/15 * * * *", command: "call app.notifications_scheduled()", active: true });
    expect(s.runs.length).toBeGreaterThan(0);
    const cronRuns = (x: unknown) => (x as { cronRuns: { start_time: string }[] }).cronRuns.map((r) => r.start_time);
    const historyBefore = cronRuns(s);
    try {
      expect((await admin().rpc("notification_schedule_disable")).data.job).toBeNull();
    } finally {
      const { data, error } = await admin().rpc("notification_schedule_enable");
      expect(error).toBeNull();
      expect(data.job).toMatchObject({ schedule: "*/15 * * * *", active: true });
    }
    expect((await admin().rpc("notification_schedule_enable")).error).toBeNull();          // repeatable
    expect(cronRuns(await status())).toEqual(historyBefore);                                 // history survives the repair
    const { O } = await shopWithAlerts("sched-perm");
    for (const fn of ["notifications_run_scheduled", "notification_schedule_status", "notification_schedule_enable", "notification_schedule_disable"]) {
      expect((await O.owner.client.rpc(fn)).error, fn).toBeTruthy();
    }
    expect((await status()).job).toMatchObject({ active: true });
  });
});
