import { beforeEach, describe, expect, it } from "vitest";
import { ShopDB, type DeviceRecord } from "@/offline/db";
import { SyncEngine, TransportError, type PullPage, type Transport } from "@/offline/sync";
import { MAX_ERRORS, describe as describeError, fingerprint, forgetSent, installErrorCapture, queuedErrors, recordError, redact, type ClientError } from "@/offline/errors";
import { uuidv7 } from "@/lib/ids";

/** D61: browser errors kept on the device and sent with the sync. */
let db: ShopDB;
const DEV: DeviceRecord = { key: "device", deviceId: "dev", secret: "s", email: "e", seriesCode: "A", organizationId: "org", shopId: "shop", registeredAt: "" };
beforeEach(async () => { db = new ShopDB("err_" + uuidv7()); await db.open(); });

/** The smallest transport: nothing to push or pull; reportErrors is set per test. */
function server(report?: Transport["reportErrors"]): Transport & { sent: ClientError[][] } {
  const sent: ClientError[][] = [];
  return {
    sent,
    apply: async () => { throw new Error("nothing to push"); },
    pull: async (): Promise<PullPage> => ({ changes: [], nextCursor: 0, headSeq: 0, hasMore: false, epoch: "e1" } as unknown as PullPage),
    ping: async () => ({ epoch: "e1", headSeq: 0, serverTime: new Date().toISOString(), deviceStatus: "active" }),
    deviceStatus: async () => ({ status: "active" }),
    reportErrors: report ?? (async (_d, _s, errors) => { sent.push(errors.map((e) => ({ ...e }))); return { accepted: errors.length, dropped: 0 }; }),
  };
}

describe("client errors on the device (D61)", () => {
  it("removes query strings and fragments from URLs; fingerprints are stable and depend on kind, message and top of stack", () => {
    expect(redact("at f (https://shop.in/sell?id=123&x=1#a:10:5) and http://h/p#frag")).toBe("at f (https://shop.in/sell) and http://h/p");
    expect(fingerprint("error", "m", "a\nb")).toBe(fingerprint("error", "m", "a\nb"));
    expect(fingerprint("error", "m", "a")).not.toBe(fingerprint("unhandledrejection", "m", "a"));
    expect(fingerprint("error", "m", "a")).toMatch(/^[0-9a-f]{8}$/);
    expect(describeError(new TypeError("x"))).toMatchObject({ message: "TypeError: x" });
    expect(describeError({ code: 7 })).toEqual({ message: '{"code":7}' });
  });

  it("repeats merge with a count; texts are cut; at most 50 distinct are kept, newest first", async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 11, 14, 5, m));
    await recordError(db, { kind: "error", message: "A", stack: "s", path: "/sell?id=9", userId: "u1" }, t(0), "UA");
    await recordError(db, { kind: "error", message: "A", stack: "s", path: "/sell", userId: null }, t(3), "UA");
    let q = await queuedErrors(db);
    expect(q.map((e) => [e.message, e.count, e.firstAt, e.lastAt, e.path, e.userId])).toEqual([["A", 2, t(0).toISOString(), t(3).toISOString(), "/sell", "u1"]]);
    await recordError(db, { kind: "error", message: "x".repeat(900), stack: "y".repeat(9000) }, t(4));
    q = await queuedErrors(db);
    expect([q[0].message.length, q[0].stack!.length]).toEqual([500, 4000]);
    for (let i = 0; i < 60; i++) await recordError(db, { kind: "error", message: `E${i}` }, t(10 + i));
    q = await queuedErrors(db);
    expect(q.length).toBe(MAX_ERRORS);
    expect(q[0].message).toBe("E59");
  });

  it("the sync sends them last and forgets what was accepted; occurrences recorded meanwhile stay", async () => {
    await recordError(db, { kind: "error", message: "A" });
    await recordError(db, { kind: "unhandledrejection", message: "B" });
    const srv = server();
    const r = await new SyncEngine(db, DEV, srv).run();
    expect(r.ok).toBe(true);
    expect(srv.sent.map((b) => b.map((e) => e.message).sort())).toEqual([["A", "B"]]);
    expect(await queuedErrors(db)).toEqual([]);
    // a repeat between the send and the reply keeps its own count
    await recordError(db, { kind: "error", message: "C" });
    const sent = await queuedErrors(db);
    await recordError(db, { kind: "error", message: "C" });
    await forgetSent(db, sent);
    expect((await queuedErrors(db)).map((e) => [e.message, e.count])).toEqual([["C", 1]]);
  });

  it("a failed send keeps them queued and never fails or stops the sync, offline included", async () => {
    await recordError(db, { kind: "error", message: "A" });
    for (const kind of ["server", "network"] as const) {
      const r = await new SyncEngine(db, DEV, server(async () => { throw new TransportError(kind, "no"); })).run();
      expect(r.ok).toBe(true);
      expect((await queuedErrors(db)).map((e) => e.message)).toEqual(["A"]);
    }
  });

  it("uncaught errors and rejections on the page are recorded with the current person and screen", async () => {
    let who: string | null = "u7";
    const page = new EventTarget();
    const ev = (type: string, props: Record<string, unknown>) => Object.assign(new Event(type), props);
    const stop = installErrorCapture(db, () => who, page, () => "/sell");
    page.dispatchEvent(ev("error", { error: new RangeError("bad index"), message: "bad index" }));
    who = null;
    page.dispatchEvent(ev("unhandledrejection", { reason: "lost" }));
    await expect.poll(async () => (await queuedErrors(db)).length).toBe(2);
    const q = await queuedErrors(db);
    expect(q.map((e) => [e.kind, e.message, e.userId, e.path]).sort()).toEqual([["error", "RangeError: bad index", "u7", "/sell"], ["unhandledrejection", "lost", null, "/sell"]]);
    stop();
    page.dispatchEvent(ev("error", { error: new Error("after stop") }));
    await new Promise((r) => setTimeout(r, 50));
    expect((await queuedErrors(db)).length).toBe(2);
  });
});
