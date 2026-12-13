import { beforeAll, describe, expect, it } from "vitest";
import { addStaff, admin, envelope, id, location, op, product, registerDevice, rpc, send, setupOrg, stockIn, type Org } from "./helpers";

interface Pull { epoch: string; headSeq: number; changes: { e: string; id: string; a: string; s: number; row: Record<string, unknown> | null }[];
  nextCursor: number; hasMore: boolean; cursorAhead?: boolean }

let O: Org;
beforeAll(async () => { O = await setupOrg("sync"); });

const pull = (o: Org, cursor: number, limit = 200) =>
  rpc<Pull>(o.device.client, "sync_pull", { p_device: o.device.id, p_secret: o.device.secret, p_cursor: cursor, p_limit: limit });

describe("idempotency (acceptance criterion 4)", () => {
  it("sending the same operation twice has one effect", async () => {
    const loc = await location(O, "IDEM");
    const { variantId } = await product(O, "Idem item");
    const env = await envelope(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: loc, qty: "7" }] });
    const r1 = await send(O, env);
    const r2 = await send(O, env);
    const r3 = await send(O, env);
    expect(r1.status).toBe("applied");
    expect(r2.status).toBe("duplicate");
    expect(r3.status).toBe("duplicate");
    expect(r2.serverSeq).toBe(r1.serverSeq);
    const { count } = await admin().from("inventory_transactions").select("*", { count: "exact", head: true }).eq("op_id", env.opId);
    expect(count).toBe(1);
  });

  it("parallel duplicate submissions still apply once (lost acknowledgment + retry race)", async () => {
    const loc = await location(O, "PAR");
    const { variantId } = await product(O, "Parallel item");
    const env = await envelope(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: loc, qty: "3" }] });
    const results = await Promise.all([send(O, env), send(O, env), send(O, env), send(O, env)]);
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(3);
    const { data } = await admin().from("inventory_balances").select("qty").eq("variant_id", variantId).single();
    expect(Number(data!.qty)).toBe(3);
  });

  it("the same op id with a different payload is refused and logged as a security event", async () => {
    const env = await envelope(O, "category.upsert", { id: id(), fields: { name: "Cat " + id().slice(-6) } });
    expect((await send(O, env)).status).toBe("applied");
    const forged = { ...env, payload: { id: id(), fields: { name: "Other" } } };
    const r = await send(O, forged);
    expect(r.status).toBe("rejected");
    expect(r.reason).toBe("op_id_reused");
    const { count } = await admin().from("audit_logs").select("*", { count: "exact", head: true })
      .eq("op_id", env.opId).eq("action", "security.op_id_reuse");
    expect(count).toBe(1);
  });

  it("an unknown operation type is recorded as rejected, never lost", async () => {
    const r = await op(O, "teleport.stock", { anything: 1 });
    expect(r.status).toBe("rejected");
    expect(r.reason).toBe("unknown_operation_type");
  });

  it("an operation whose dependency is not applied yet waits (missing_dependency), then applies", async () => {
    const productId = id(), variantId = id();
    const create = await envelope(O, "product.create", { id: productId, fields: { name: "Dep item" },
      variants: [{ id: variantId, is_default: true, sku: "DEP-" + variantId.slice(-6), selling_price: "5.00" }] });
    const loc = await location(O, "DEP");
    const stock = await envelope(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: loc, qty: "1" }] },
      { dependsOn: [create.opId] });
    expect((await send(O, stock)).status).toBe("missing_dependency");
    expect((await send(O, create)).status).toBe("applied");
    expect((await send(O, stock)).status).toBe("applied");
  });
});

describe("pull", () => {
  it("pages by whole operations, resumes from the cursor, and never skips a change", async () => {
    const all: Pull["changes"] = [];
    let cursor = 0, pages = 0;
    for (;;) {
      const p = await pull(O, cursor, 3);
      all.push(...p.changes);
      expect(p.nextCursor).toBeGreaterThanOrEqual(cursor);
      cursor = p.nextCursor; pages++;
      if (!p.hasMore) break;
    }
    expect(pages).toBeGreaterThan(1);
    const full = await pull(O, 0, 1000);
    const ids = (cs: Pull["changes"]) => new Set(cs.map((c) => c.e + ":" + c.id));
    for (const k of ids(full.changes)) expect(ids(all).has(k), k).toBe(true);
    // an interrupted pull resumes: re-pulling from a middle cursor gives only later changes
    const mid = full.changes.length ? full.changes[Math.floor(full.changes.length / 2)].s : 0;
    const later = await pull(O, mid, 1000);
    expect(later.changes.every((c) => c.s > mid)).toBe(true);
  });

  it("balance rows carry the change number of the last operation that touched them", async () => {
    const loc = await location(O, "SEQ");
    const { variantId } = await product(O, "Seq item");
    const r = await stockIn(O, variantId, loc, "4");
    const p = await pull(O, (r.serverSeq as number) - 1);
    const bal = p.changes.find((c) => c.e === "inventory_balances" && c.row?.variant_id === variantId);
    expect(bal?.row?.change_seq).toBe(r.serverSeq);
    expect(bal?.s).toBe(r.serverSeq);
  });

  it("reports cursorAhead when the server was restored to an older point", async () => {
    const p = await pull(O, 10_000_000);
    expect(p.cursorAhead).toBe(true);
  });

  it("rotating the epoch (restore procedure) is visible to devices", async () => {
    const before = (await pull(O, 0, 1)).epoch;
    await rpc(O.owner.client, "rotate_epoch", { p_org: O.orgId });
    const after = (await pull(O, 0, 1)).epoch;
    expect(after).not.toBe(before);
  });
});

describe("devices: primary, revocation, quarantine (REV-1)", () => {
  it("stock writes from a non-primary device are held as conflicts", async () => {
    const second = await registerDevice(O.owner.client, O.shopId, "Phone");
    const { variantId } = await product(O, "NP item");
    const loc = await location(O, "NP");
    const r = await op(O, "stock.in", { documentId: id(), lines: [{ variantId, locationId: loc, qty: "1" }] }, { device: second });
    expect(r.status).toBe("conflict");
    expect(r.reason).toBe("not_primary_device");
    // non-stock operations are fine from any registered device
    const c = await op(O, "category.upsert", { id: id(), fields: { name: "From phone " + id().slice(-5) } }, { device: second });
    expect(c.status).toBe("applied");
  });

  it("a retired device's operations are quarantined; a lost device is refused", async () => {
    const retired = await registerDevice(O.owner.client, O.shopId, "Old laptop");
    await rpc(O.owner.client, "revoke_device", { p_device: retired.id, p_status: "retired", p_reason: "replaced" });
    const q = await op(O, "category.upsert", { id: id(), fields: { name: "Late " + id().slice(-5) } }, { device: retired });
    expect(q.status).toBe("quarantined");
    expect(q.reason).toBe("device_retired");
    const { error: pullErr } = await retired.client.rpc("sync_pull", { p_device: retired.id, p_secret: retired.secret, p_cursor: 0 });
    expect(pullErr?.message).toMatch(/device_retired/);

    const lost = await registerDevice(O.owner.client, O.shopId, "Stolen");
    await rpc(O.owner.client, "revoke_device", { p_device: lost.id, p_status: "lost", p_reason: "stolen" });
    const env = await envelope(O, "category.upsert", { id: id(), fields: { name: "x" } }, { device: lost });
    const { error } = await lost.client.rpc("apply_operation", { p_op: env, p_device_secret: lost.secret });
    expect(error?.message).toMatch(/device_revoked/);
    // the device can still learn its status, even with an unexpired token
    const st = await rpc<{ status: string }>(lost.client, "device_status", { p_device: lost.id, p_secret: lost.secret });
    expect(st.status).toBe("lost");
  });

  it("an owner can approve a quarantined operation, which then applies", async () => {
    const dev = await registerDevice(O.owner.client, O.shopId, "To retire");
    await rpc(O.owner.client, "revoke_device", { p_device: dev.id, p_status: "retired", p_reason: "test" });
    const name = "Approved " + id().slice(-5);
    const env = await envelope(O, "category.upsert", { id: id(), fields: { name } }, { device: dev });
    expect((await send(O, env, { device: dev })).status).toBe("quarantined");
    const r = await rpc<{ status: string }>(O.owner.client, "review_operation", { p_op: env.opId, p_decision: "approve", p_note: "checked" });
    expect(r.status).toBe("approved");
    const { data } = await admin().from("categories").select("name").eq("id", env.payload.id as string).single();
    expect(data?.name).toBe(name);
  });

  it("operations by a user no longer enrolled or without permission are quarantined", async () => {
    const sales = await addStaff(O, "sales", "salesq");
    const r = await op(O, "location.upsert", { id: id(), fields: { code: "Q1", name: "Q" } }, { actor: sales.id });
    expect(r.status).toBe("quarantined");
    expect(r.reason).toBe("permission_denied");
    await rpc(O.owner.client, "unenroll_device_user", { p_device: O.device.id, p_user: sales.id });
    const r2 = await op(O, "customer.upsert", { id: id(), fields: { name: "C" } }, { actor: sales.id });
    expect(r2.status).toBe("quarantined");
    expect(r2.reason).toBe("actor_not_enrolled");
  });

  it("an enrolled user's own session may submit only as themselves", async () => {
    const staff = await addStaff(O, "manager", "mgr");
    const env = await envelope(O, "category.upsert", { id: id(), fields: { name: "Mine " + id().slice(-5) } }, { actor: O.owner.id });
    const { error } = await staff.client.rpc("apply_operation", { p_op: env, p_device_secret: O.device.secret });
    expect(error?.message).toMatch(/caller_not_enrolled/);
  });
});

describe("conflicts and resolution actions", () => {
  it("retry re-evaluates; edit-and-resubmit supersedes; discard keeps the record", async () => {
    const loc = await location(O, "CR");
    const { variantId } = await product(O, "Conflict item");
    await stockIn(O, variantId, loc, "2");
    const bad = await envelope(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: loc,
      toLocationId: O.receivingId, qty: "5" }] });
    const r1 = await send(O, bad);
    expect(r1.status).toBe("conflict");
    expect(r1.reason).toBe("insufficient_stock");
    expect(r1.message).toMatch(/The server has 2/);

    // retry after stock is added
    await stockIn(O, variantId, loc, "3");
    const r2 = await send(O, { ...bad, retry: true });
    expect(r2.status).toBe("applied");
    const { data: c } = await admin().from("sync_conflicts").select("status,resolution").eq("op_id", bad.opId).single();
    expect(c).toEqual({ status: "resolved", resolution: "retried" });

    // supersede
    const bad2 = await envelope(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: loc,
      toLocationId: O.receivingId, qty: "99" }] });
    expect((await send(O, bad2)).status).toBe("conflict");
    const fixed = await envelope(O, "stock.transfer", { documentId: id(), lines: [{ variantId, fromLocationId: O.receivingId,
      toLocationId: loc, qty: "1" }] }, { supersedes: bad2.opId });
    expect((await send(O, fixed)).status).toBe("applied");
    const { data: s } = await admin().from("sync_operations").select("status").eq("op_id", bad2.opId).single();
    expect(s?.status).toBe("superseded");

    // discard
    const bad3 = await envelope(O, "stock.out", { documentId: id(), reason: "use", lines: [{ variantId, locationId: loc, qty: "500" }] });
    expect((await send(O, bad3)).status).toBe("conflict");
    await rpc(O.owner.client, "review_operation", { p_op: bad3.opId, p_decision: "discard", p_note: "typo" });
    const { data: d } = await admin().from("sync_operations").select("status,payload").eq("op_id", bad3.opId).single();
    expect(d?.status).toBe("discarded");
    expect(d?.payload).toBeTruthy();
  });

  it("same record, different fields merge; same field conflicts (no last-write-wins)", async () => {
    const productId = id(), variantId = id();
    await op(O, "product.create", { id: productId, fields: { name: "Merge me", description: "d0" },
      variants: [{ id: variantId, is_default: true, sku: "MRG-" + variantId.slice(-6), selling_price: "10.00" }] });
    const a = await op(O, "product.update", { id: productId, fields: { name: "Merged name" }, base: { name: "Merge me" } });
    expect(a.status).toBe("applied");
    const b = await op(O, "product.update", { id: productId, fields: { description: "d1" }, base: { description: "d0" } });
    expect(b.status).toBe("applied");
    const c = await op(O, "product.update", { id: productId, fields: { name: "Stale edit" }, base: { name: "Merge me" } });
    expect(c.status).toBe("conflict");
    expect(c.reason).toBe("same_field_edited");
    const { data } = await admin().from("products").select("name,description").eq("id", productId).single();
    expect(data).toEqual({ name: "Merged name", description: "d1" });
  });
});
