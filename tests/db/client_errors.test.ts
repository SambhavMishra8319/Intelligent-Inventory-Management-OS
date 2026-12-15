import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, anon, registerDevice, rpc, setupOrg, type Org } from "./helpers";

/** D61: browser errors sent by shop devices, kept in the database; read by device managers of that shop only. */
type R = { accepted: number; dropped: number };
const err = (fp: string, extra: Record<string, unknown> = {}) => ({ kind: "error", fingerprint: fp, message: `TypeError: boom ${fp}`,
  stack: `TypeError: boom\n    at x (https://shop/app.js:1:2)`, path: "/sell", build: "0.1.0", userAgent: "Chrome",
  firstAt: "2026-12-01T04:00:00Z", lastAt: "2026-12-01T04:05:00Z", count: 1, ...extra });

describe("client error log (D61)", () => {
  let O: Org; let other: Org;
  const report = (errors: unknown[], o: Org = O) =>
    rpc<R>(o.device.client, "report_client_errors", { p_device: o.device.id, p_secret: o.device.secret, p_errors: errors });
  const rows = async (o: Org = O) => (await admin().from("client_errors").select("*").eq("device_id", o.device.id).order("fingerprint")).data!;

  beforeAll(async () => {
    O = await setupOrg("cerr");
    other = await setupOrg("cerrB");
  });

  it("stores reported errors with the device's organization, shop and the person; repeats add to the count", async () => {
    expect(await report([err("a1", { userId: O.owner.id }), err("b2", { kind: "unhandledrejection" })])).toEqual({ accepted: 2, dropped: 0 });
    const r = await rows();
    expect(r.map((x) => [x.fingerprint, x.kind, x.organization_id, x.shop_id, x.user_id, x.count, x.day])).toEqual([
      ["a1", "error", O.orgId, O.shopId, O.owner.id, 1, "2026-12-01"], ["b2", "unhandledrejection", O.orgId, O.shopId, null, 1, "2026-12-01"]]);
    expect(await report([err("a1", { count: 4, firstAt: "2026-12-01T03:00:00Z", lastAt: "2026-12-01T06:00:00Z" })])).toEqual({ accepted: 1, dropped: 0 });
    const a1 = (await rows()).find((x) => x.fingerprint === "a1")!;
    expect([a1.count, Date.parse(a1.first_at), Date.parse(a1.last_at), a1.user_id])
      .toEqual([5, Date.parse("2026-12-01T03:00:00Z"), Date.parse("2026-12-01T06:00:00Z"), O.owner.id]);
    // another India day is another row
    await report([err("a1", { firstAt: "2026-12-01T20:00:00Z", lastAt: "2026-12-01T20:00:00Z" })]);   // 01:30 on 2 Dec in India
    expect((await rows()).filter((x) => x.fingerprint === "a1").map((x) => x.day).sort()).toEqual(["2026-12-01", "2026-12-02"]);
  });

  it("cuts texts, clamps future times, ignores a person from outside the organization, drops malformed entries", async () => {
    const r = await report([
      err("c3", { message: "x".repeat(2000), stack: "s".repeat(9000), path: "/p".repeat(300), userId: other.owner.id,
        firstAt: "2099-01-01T00:00:00Z", lastAt: "2099-01-01T00:00:00Z" }),
      { kind: "virus", fingerprint: "d4", message: "m" }, { kind: "error", fingerprint: "", message: "m" }, { kind: "error", fingerprint: "e5" },
      err("f6", { firstAt: "not a date" }),
    ]);
    expect(r).toEqual({ accepted: 1, dropped: 4 });
    const c3 = (await rows()).find((x) => x.fingerprint === "c3")!;
    expect([c3.message.length, c3.stack.length, c3.path.length, c3.user_id]).toEqual([500, 4000, 200, null]);
    expect(Date.parse(c3.last_at)).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("limits a call to 50 entries and a device to 200 rows a day", async () => {
    const D = await setupOrg("cerrC");
    const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => err(`m${from + i}`, { firstAt: "2026-12-10T05:00:00Z", lastAt: "2026-12-10T05:00:00Z" }));
    expect(await report(many(0, 60), D)).toEqual({ accepted: 50, dropped: 10 });
    for (const start of [50, 100, 150]) expect(await report(many(start, 50), D)).toEqual({ accepted: 50, dropped: 0 });
    expect(await report(many(200, 1), D)).toEqual({ accepted: 0, dropped: 1 });
    expect(await report([err("m0", { firstAt: "2026-12-10T05:00:00Z", lastAt: "2026-12-10T05:00:00Z" })], D)).toEqual({ accepted: 1, dropped: 0 }); // a repeat still counts
    expect((await rows(D)).length).toBe(200);
  });

  it("refuses a wrong secret, a revoked device and a non-array payload", async () => {
    const { error: bad } = await O.device.client.rpc("report_client_errors", { p_device: O.device.id, p_secret: "wrong", p_errors: [] });
    expect(bad?.message).toMatch(/device_auth_failed/);
    const { error: shape } = await O.device.client.rpc("report_client_errors", { p_device: O.device.id, p_secret: O.device.secret, p_errors: { a: 1 } });
    expect(shape?.message).toMatch(/malformed_payload/);
    const spare = await registerDevice(O.owner.client, O.shopId, "Spare laptop");
    await admin().from("devices").update({ status: "lost" }).eq("id", spare.id);
    const { error: lost } = await spare.client.rpc("report_client_errors", { p_device: spare.id, p_secret: spare.secret, p_errors: [err("z9")] });
    expect(lost?.message).toMatch(/device_revoked/);
    const { error: anonErr } = await anon().rpc("report_client_errors", { p_device: O.device.id, p_secret: O.device.secret, p_errors: [] });
    expect(anonErr).not.toBeNull();                                              // not signed in: refused even with the secret
  });

  it("is read by device managers of that shop only: Owner and Admin yes; manager, sales staff and another organization no", async () => {
    const mine = (await O.owner.client.from("client_errors").select("id,device_id")).data!;
    expect(mine.length).toBe((await rows()).length);
    expect(mine.every((x) => x.device_id === O.device.id)).toBe(true);
    const adm = await addStaff(O, "admin", "cerradm");
    expect((await adm.client.from("client_errors").select("id")).data!.length).toBe(mine.length);
    for (const role of ["manager", "sales"]) {
      const u = await addStaff(O, role, `cerr${role}`);
      expect((await u.client.from("client_errors").select("id")).data).toEqual([]);
    }
    expect((await other.owner.client.from("client_errors").select("id").eq("organization_id", O.orgId)).data).toEqual([]);
    // nobody writes directly
    const { error } = await O.owner.client.from("client_errors").insert({ organization_id: O.orgId, shop_id: O.shopId, device_id: O.device.id,
      kind: "error", fingerprint: "zz", message: "m", day: "2026-12-01", first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:00:00Z" });
    expect(error).not.toBeNull();
    expect(await rpc(admin(), "rls_policy_check", {})).toEqual([]);
  });
});
