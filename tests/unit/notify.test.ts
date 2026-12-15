import { describe, expect, it } from "vitest";
import { KINDS, buildViews, effectiveSettings, filterViews, markNotification, nextState, setNotificationSetting, unreadCount, visibleTo,
  type NotificationRow, type StateRow } from "@/modules/notify";

/** D57 on the device: who sees what, read/unread/dismiss per episode, filters, settings. */
const base = { organization_id: "org", subject_key: "k", recipient_user_id: null, body: "", link: "/", data: {}, updated_at: "" };
const n = (id: string, kind: NotificationRow["kind"], over: Partial<NotificationRow> = {}): NotificationRow => ({ ...base, id, kind,
  audience: KINDS[kind].audience, shop_id: "shop", severity: "warning", title: id, episode: 1, raised_at: `2026-12-14T0${id.length}:00:00Z`,
  resolved_at: null, ...over });

describe("notifications on the device (D57)", () => {
  const rows = [
    n("low", "stock_low"),
    n("out", "stock_out", { severity: "critical" }),
    n("credit", "customer_credit_overdue", { shop_id: null }),
    n("other-shop", "stock_low", { shop_id: "shop2" }),
    n("mine", "sync_conflict", { recipient_user_id: "u1" }),
    n("old", "po_overdue", { resolved_at: "2026-12-14T09:00:00Z" }),
  ];
  it("each person sees their audiences in this shop, organization rows, and their own refused operation", () => {
    const seller = buildViews(rows, [], new Set(["sale.create"]), "u1", "shop").map((v) => v.id);
    expect(seller).toEqual(["mine"]);
    const inv = buildViews(rows, [], new Set(["stock.move", "po.create"]), "u2", "shop").map((v) => v.id);
    expect(inv).toEqual(["out", "low", "old"]);                        // critical first; resolved last; not shop 2
    const acct = buildViews(rows, [], new Set(["finance.view"]), "u3", "shop").map((v) => v.id);
    expect(acct).toEqual(["credit"]);
    expect(visibleTo({ audience: "stock.move", recipient_user_id: null, shop_id: "shop2" }, new Set(["stock.move"]), "u", "shop")).toBe(false);
  });

  it("read and dismissed are per episode: a notification raised again is unread", () => {
    const states: StateRow[] = [{ id: "s1", notification_id: "low", user_id: "u2", read_episode: 1, dismissed_episode: 1 }];
    let v = buildViews(rows, states, new Set(["stock.move"]), "u2", "shop");
    expect(v.find((x) => x.id === "low")).toMatchObject({ read: true, dismissed: true });
    v = buildViews(rows.map((r) => (r.id === "low" ? { ...r, episode: 2 } : r)), states, new Set(["stock.move"]), "u2", "shop");
    expect(v.find((x) => x.id === "low")).toMatchObject({ read: false, dismissed: false });
    // someone else's state does not count
    v = buildViews(rows, states, new Set(["stock.move"]), "u9", "shop");
    expect(v.find((x) => x.id === "low")!.read).toBe(false);
  });

  it("an unsynced local state wins over the server's copy", () => {
    const states: StateRow[] = [{ id: "srv", notification_id: "low", user_id: "u2", read_episode: 1, dismissed_episode: 0 },
      { id: "loc", notification_id: "low", user_id: "u2", read_episode: 0, dismissed_episode: 0, _op: "op1" }];
    expect(buildViews(rows, states, new Set(["stock.move"]), "u2", "shop").find((x) => x.id === "low")!.read).toBe(false);
  });

  it("filters: active, unread, resolved, dismissed, all, and by type", () => {
    const states: StateRow[] = [{ id: "s", notification_id: "out", user_id: "u", read_episode: 1, dismissed_episode: 0 },
      { id: "t", notification_id: "credit", user_id: "u", read_episode: 1, dismissed_episode: 1 }];
    const v = buildViews(rows, states, new Set(["stock.move", "po.create", "finance.view"]), "u", "shop");
    const ids = (f: Parameters<typeof filterViews>[1]) => filterViews(v, f).map((x) => x.id);
    expect(ids({ status: "active" })).toEqual(["out", "low"]);
    expect(ids({ status: "unread" })).toEqual(["low"]);
    expect(ids({ status: "resolved" })).toEqual(["old"]);
    expect(ids({ status: "dismissed" })).toEqual(["credit"]);
    expect(ids({ status: "all" }).length).toBe(4);
    expect(ids({ status: "all", kind: "stock_out" })).toEqual(["out"]);
    expect(unreadCount(v)).toBe(1);
  });

  it("the next state matches the server's rule; the operation carries ids only", () => {
    expect(nextState(undefined, 3, { read: true })).toEqual({ read_episode: 3, dismissed_episode: 0 });
    expect(nextState({ read_episode: 3, dismissed_episode: 0 }, 3, { read: false })).toEqual({ read_episode: 0, dismissed_episode: 0 });
    expect(nextState(undefined, 2, { dismissed: true })).toEqual({ read_episode: 2, dismissed_episode: 2 });
    expect(nextState({ read_episode: 2, dismissed_episode: 2 }, 2, { dismissed: false })).toEqual({ read_episode: 2, dismissed_episode: 0 });
    const view = buildViews(rows, [], new Set(["stock.move"]), "u", "shop")[0];
    const input = markNotification(view, "u", undefined, { read: true });
    expect(input.type).toBe("notification.mark");
    expect(input.payload).toEqual({ notificationId: view.id, episode: 1, read: true });
    expect(input.effects).toBeUndefined();                             // never a stock effect
    expect(input.rows!.map((r) => r.entity)).toEqual(["notification_states"]);
    expect(() => markNotification(view, "u", undefined, {})).toThrow();
  });

  it("settings: shop kinds per shop, organization kinds for the whole business, defaults otherwise; thresholds validated", () => {
    const eff = effectiveSettings([{ id: "a", shop_id: "shop", kind: "po_overdue", enabled: true, threshold: 5 },
      { id: "b", shop_id: "shop2", kind: "stock_low", enabled: false, threshold: null },
      { id: "c", shop_id: null, kind: "customer_credit_overdue", enabled: false, threshold: 45 }], "shop");
    expect(eff.po_overdue).toMatchObject({ enabled: true, threshold: 5 });
    expect(eff.stock_low).toMatchObject({ enabled: true, threshold: null });        // shop 2's row does not apply here
    expect(eff.customer_credit_overdue).toMatchObject({ enabled: false, threshold: 45 });
    expect(eff.device_stale).toMatchObject({ enabled: true, threshold: 24 });
    const org = setNotificationSetting("customer_credit_overdue", "shop", eff.customer_credit_overdue, true, 60);
    expect(org.payload).toEqual({ kind: "customer_credit_overdue", scope: "organization", enabled: true, threshold: 60 });
    expect(org.rows![0].row.shop_id).toBeNull();
    expect(setNotificationSetting("stock_low", "shop", eff.stock_low, false, null).payload).toEqual({ kind: "stock_low", scope: "shop", enabled: false });
    expect(() => setNotificationSetting("po_overdue", "shop", eff.po_overdue, true, -1)).toThrow();
    expect(() => setNotificationSetting("po_overdue", "shop", eff.po_overdue, true, 1.5)).toThrow();
    expect(() => setNotificationSetting("stock_low", "shop", eff.stock_low, true, 3)).toThrow();
  });
});
