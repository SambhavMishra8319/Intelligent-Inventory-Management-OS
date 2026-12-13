import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addStaff, admin, location, op, PASSWORD, setupOrg, signIn, type Org } from "./helpers";
import { freshTotp, totp } from "../support/totp";
import { POST as resetRoute } from "@/app/api/admin/mfa-reset/route";

let O: Org;
beforeAll(async () => { O = await setupOrg("mfa"); });

const aal = async (c: SupabaseClient) => {
  const jwt = (await c.auth.getSession()).data.session!.access_token;
  return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).aal as string;
};
async function enrol(c: SupabaseClient, name = "Phone") {
  const { data, error } = await c.auth.mfa.enroll({ factorType: "totp", friendlyName: name });
  if (error) throw error;
  const v = await c.auth.mfa.challengeAndVerify({ factorId: data.id, code: totp(data.totp.secret) });
  if (v.error) throw v.error;
  return { factorId: data.id, secret: data.totp.secret };
}
const rpcErr = async (c: SupabaseClient, fn: string, args: Record<string, unknown>) => (await c.rpc(fn, args)).error?.message ?? null;
const callReset = async (c: SupabaseClient, body: Record<string, unknown>) => {
  const token = (await c.auth.getSession()).data.session!.access_token;
  const res = await resetRoute(new Request("http://localhost/api/admin/mfa-reset", { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};

describe("TOTP enrolment through Supabase Auth", () => {
  it("shows a QR code and setup key once, refuses wrong codes, and activates only after a correct code", async () => {
    const u = await addStaff(O, "manager", "mfa-enrol");
    const { data, error } = await u.client.auth.mfa.enroll({ factorType: "totp", friendlyName: "Phone" });
    expect(error).toBeNull();
    expect(data!.totp.qr_code).toMatch(/^data:image\/svg\+xml/);
    expect(data!.totp.secret).toMatch(/^[A-Z2-7]+=*$/);
    // not active yet
    let f = (await u.client.auth.mfa.listFactors()).data!;
    expect(f.totp.filter((x) => x.status === "verified")).toHaveLength(0);
    for (const bad of ["000000", "12345", "abcdef", totp(data!.totp.secret, Date.now() - 10 * 60_000)]) {
      const r = await u.client.auth.mfa.challengeAndVerify({ factorId: data!.id, code: bad });
      expect(r.error, bad).not.toBeNull();
    }
    expect(await aal(u.client)).toBe("aal1");
    const ok = await u.client.auth.mfa.challengeAndVerify({ factorId: data!.id, code: totp(data!.totp.secret) });
    expect(ok.error).toBeNull();
    expect(await aal(u.client)).toBe("aal2");
    f = (await u.client.auth.mfa.listFactors()).data!;
    expect(f.totp.filter((x) => x.status === "verified")).toHaveLength(1);
    // the secret is never returned again, and auth tables are not reachable through the API
    expect(JSON.stringify(f)).not.toContain(data!.totp.secret);
    const direct = await u.client.schema("auth").from("mfa_factors").select("*");
    expect(direct.error).not.toBeNull();
    const fresh = await signIn(u.email, PASSWORD);
    expect((await fresh.auth.mfa.getAuthenticatorAssuranceLevel()).data).toMatchObject({ currentLevel: "aal1", nextLevel: "aal2" });
  });
});

describe("server rules for administration", () => {
  it("a person with a verified factor needs a code for admin actions, even when the organization does not require it", async () => {
    const adm = await addStaff(O, "admin", "mfa-admin");
    expect(await rpcErr(adm.client, "member_mfa_status", { p_org: O.orgId })).toBeNull();   // no factor: allowed
    const { factorId, secret } = await enrol(adm.client);
    const pw = await signIn(adm.email, PASSWORD);                                          // password only
    expect(await rpcErr(pw, "member_mfa_status", { p_org: O.orgId })).toContain("mfa_required");
    expect(await rpcErr(pw, "can_manage_users", { p_org: O.orgId })).toContain("mfa_required");
    expect((await pw.auth.mfa.challengeAndVerify({ factorId, code: await freshTotp(secret) })).error).toBeNull();
    expect(await rpcErr(pw, "member_mfa_status", { p_org: O.orgId })).toBeNull();
    const { data } = await pw.rpc("member_mfa_status", { p_org: O.orgId });
    const rows = data as { user_id: string; enrolled: boolean }[];
    expect(rows.find((r) => r.user_id === adm.id)!.enrolled).toBe(true);
    expect(rows.find((r) => r.user_id === O.owner.id)!.enrolled).toBe(false);
    expect(Object.keys(rows[0]).sort()).toEqual(["enrolled", "user_id"]);
  });

  it("only a verified session can change the organization rule; once required, admins without a code are refused", async () => {
    const org = await setupOrg("mfa-rule");
    expect(await rpcErr(org.owner.client, "update_org_settings", { p_org: org.orgId, p_settings: { mfa_required: true } })).toContain("mfa_required");
    expect(await rpcErr(org.owner.client, "update_org_settings", { p_org: org.orgId, p_settings: { note: "x" } })).toBeNull();
    const { factorId, secret } = await enrol(org.owner.client);
    expect(await rpcErr(org.owner.client, "update_org_settings", { p_org: org.orgId, p_settings: { mfa_required: "yes" } })).toContain("invalid_setting");
    expect(await rpcErr(org.owner.client, "update_org_settings", { p_org: org.orgId, p_settings: { mfa_required: true } })).toBeNull();
    const adm = await addStaff(org, "admin", "mfa-rule-admin");                          // no factor
    expect(await rpcErr(adm.client, "member_mfa_status", { p_org: org.orgId })).toContain("mfa_required");
    // daily work on the device is not affected
    const loc = await location(org, "MFA1");
    expect(loc).toBeTruthy();
    const sales = await addStaff(org, "sales", "mfa-rule-sales");
    expect((await op(org, "customer.upsert", { id: crypto.randomUUID(), fields: { name: "Walk-in" } }, { actor: sales.id })).status).toBe("applied");
    // turning it off also needs a verified session
    const pw = await signIn(org.owner.email, PASSWORD);
    expect(await rpcErr(pw, "update_org_settings", { p_org: org.orgId, p_settings: { mfa_required: false } })).toContain("mfa_required");
    await pw.auth.mfa.challengeAndVerify({ factorId, code: await freshTotp(secret) });
    expect(await rpcErr(pw, "update_org_settings", { p_org: org.orgId, p_settings: { mfa_required: false } })).toBeNull();
    const { data: audit } = await admin().from("audit_logs").select("action,after").eq("organization_id", org.orgId).eq("action", "org.settings");
    expect(audit!.filter((a) => (a.after as { mfa_required?: boolean }).mfa_required !== undefined)).toHaveLength(2);
  });

  it("removing a verified authenticator or adding another needs a code; an unfinished one can be dropped", async () => {
    const u = await addStaff(O, "manager", "mfa-remove");
    const { factorId, secret } = await enrol(u.client);
    const pw = await signIn(u.email, PASSWORD);
    expect((await pw.auth.mfa.unenroll({ factorId })).error).not.toBeNull();
    expect((await pw.auth.mfa.enroll({ factorType: "totp", friendlyName: "Backup" })).error).not.toBeNull();
    await pw.auth.mfa.challengeAndVerify({ factorId, code: await freshTotp(secret) });
    const backup = await pw.auth.mfa.enroll({ factorType: "totp", friendlyName: "Backup" });
    expect(backup.error).toBeNull();
    expect((await pw.auth.mfa.unenroll({ factorId: backup.data!.id })).error).toBeNull();     // never verified
    expect((await pw.auth.mfa.unenroll({ factorId })).error).toBeNull();
    expect((await pw.auth.mfa.listFactors()).data!.totp.filter((x) => x.status === "verified")).toHaveLength(0);
  });
});

describe("reset by an Owner or Admin (lost phone)", () => {
  it("needs users.manage, the caller's own code, a reason, and Owner rights for an Owner; it is audited", async () => {
    const org = await setupOrg("mfa-reset");
    const target = await addStaff(org, "sales", "mfa-target");
    await enrol(target.client);
    const adm = await addStaff(org, "admin", "mfa-reset-admin");
    const sales2 = await addStaff(org, "sales", "mfa-reset-sales");
    const body = { orgId: org.orgId, userId: target.id, reason: "Lost phone, identity checked in person" };
    expect((await callReset(sales2.client, body)).status).toBe(403);                       // no users.manage
    let r = await callReset(org.owner.client, body);                                       // Owner without a code
    expect(r.status).toBe(403);
    expect(r.body.error).toContain("mfa_required");
    const ownerF = await enrol(org.owner.client);
    expect((await callReset(org.owner.client, { ...body, reason: " " })).status).toBe(400);
    expect(await rpcErr(org.owner.client, "authorize_mfa_reset", { p_org: org.orgId, p_user: target.id, p_reason: " " })).toContain("reason_required");
    expect(await rpcErr(org.owner.client, "authorize_mfa_reset", { p_org: org.orgId, p_user: org.owner.id, p_reason: "x" })).toContain("use_own_mfa_settings");
    r = await callReset(org.owner.client, body);
    expect(r).toEqual({ status: 200, body: { removed: 1 } });
    expect((await admin().auth.admin.mfa.listFactors({ userId: target.id })).data!.factors).toHaveLength(0);
    const { data: audit } = await admin().from("audit_logs").select("actor_user_id,entity_id,after").eq("organization_id", org.orgId).eq("action", "mfa.reset");
    expect(audit).toEqual([{ actor_user_id: org.owner.id, entity_id: target.id, after: { reason: body.reason } }]);
    // an Admin (with a code) cannot reset the Owner
    await enrol(adm.client);
    r = await callReset(adm.client, { orgId: org.orgId, userId: org.owner.id, reason: "x" });
    expect(r.status).toBe(403);
    expect(r.body.error).toContain("only_owner_resets_owner");
    expect((await admin().auth.admin.mfa.listFactors({ userId: org.owner.id })).data!.factors).toHaveLength(1);
    // someone outside the organization cannot be reset through it
    const other = await setupOrg("mfa-reset-other");
    expect((await callReset(org.owner.client, { orgId: org.orgId, userId: other.owner.id, reason: "x" })).body.error).toContain("user_not_found");
    // a reset target can enrol again
    const again = await signIn(target.email, PASSWORD);
    expect((await again.auth.mfa.getAuthenticatorAssuranceLevel()).data!.nextLevel).toBe("aal1");
    void ownerF;
  });

  it("refuses cross-site requests and requests without a sign-in", async () => {
    const res = await resetRoute(new Request("http://localhost/api/admin/mfa-reset", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" }));
    expect(res.status).toBe(403);
    const res2 = await resetRoute(new Request("http://localhost/api/admin/mfa-reset", { method: "POST", body: JSON.stringify({ orgId: O.orgId, userId: O.owner.id, reason: "x" }) }));
    expect(res2.status).toBe(401);
  });
});
