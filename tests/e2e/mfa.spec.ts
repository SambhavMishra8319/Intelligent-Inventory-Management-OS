import { test, expect } from "@playwright/test";
import { admin, signIn, PASSWORD } from "../db/helpers";
import { freshTotp, totp } from "../support/totp";
import { createOwner, launch, newProfileDir, readDevice, setupThroughUi } from "./support";

/**
 * Two-factor sign-in in a real browser: enrol by setup key, wrong code refused, nothing secret left in browser
 * storage or the console, the organization rule, the code step at the next online sign-in, and an Owner resetting
 * a staff member's lost authenticator.
 */
test("enrol, verify, require, sign in with a code, and reset a lost authenticator", async () => {
  const { ctx, page } = await launch(newProfileDir());
  const logs: string[] = [];
  page.on("console", (m) => logs.push(m.text()));
  const owner = await createOwner("mfa");
  await setupThroughUi(page, owner);
  const { dev } = await readDevice(page);
  const a = admin();

  // a staff member (Manager) with their own authenticator, added before the rule is switched on
  const staffEmail = `mfa-staff-${Date.now().toString(36)}@test.local`;
  const { data: su } = await a.auth.admin.createUser({ email: staffEmail, password: PASSWORD, email_confirm: true, user_metadata: { full_name: "Staff Member" } });
  const { data: roles } = await a.from("roles").select("id,code").eq("organization_id", dev.organizationId);
  const ownerApi = await signIn(owner.email, PASSWORD);
  expect((await ownerApi.rpc("add_member", { p_org: dev.organizationId, p_email: staffEmail, p_role_id: roles!.find((r) => r.code === "manager")!.id, p_shop: null })).error).toBeNull();
  const staff = await signIn(staffEmail, PASSWORD);
  const sf = await staff.auth.mfa.enroll({ factorType: "totp", friendlyName: "Staff phone" });
  expect((await staff.auth.mfa.challengeAndVerify({ factorId: sf.data!.id, code: totp(sf.data!.totp.secret) })).error).toBeNull();

  // ---- enrol
  await page.goto("/settings/security");
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByTestId("mfa-status")).toContainText("Off");
  await page.getByRole("button", { name: "Set up two-factor sign-in" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByTestId("mfa-qr")).toBeVisible();
  await expect(page.getByTestId("mfa-secret")).toHaveCount(0);              // hidden until asked for
  await page.getByRole("button", { name: "Show setup key" }).click();
  const secret = (await page.getByTestId("mfa-secret").innerText()).replace(/\s+/g, "");
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  await page.getByLabel("Code from the app").fill("000000");
  await page.getByRole("button", { name: "Verify and turn on" }).click();
  await expect(page.getByText("That code is not correct.")).toBeVisible();
  await expect(page.getByTestId("mfa-status")).toContainText("Off");
  const first = totp(secret);
  await page.getByLabel("Code from the app").fill(first);
  await page.getByRole("button", { name: "Verify and turn on" }).click();
  await expect(page.getByText("Two-factor sign-in is on.")).toBeVisible();
  await expect(page.getByTestId("mfa-status")).toContainText("On");
  await expect(page.getByTestId("mfa-factors")).toContainText("My phone");

  // ---- the setup key is nowhere in browser storage or the console
  const stored = await page.evaluate(async () => {
    const out: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.cookie];
    for (const d of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(d.name!); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      for (const s of Array.from(db.objectStoreNames)) {
        out.push(JSON.stringify(await new Promise((res) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => res(null); })));
      }
      db.close();
    }
    for (const k of await caches.keys()) for (const req of await (await caches.open(k)).keys()) out.push(req.url);
    return out.join("\n");
  });
  expect(stored).not.toContain(secret);
  expect(logs.join("\n")).not.toContain(secret);

  // ---- organization rule
  await page.getByRole("button", { name: "Require it" }).click();
  await expect(page.getByTestId("org-mfa-required")).toContainText("Required");
  const { data: org } = await a.from("organizations").select("settings").eq("id", dev.organizationId).single();
  expect((org!.settings as { mfa_required?: boolean }).mfa_required).toBe(true);

  // ---- a full page load drops the in-memory session: the next online sign-in asks for a code
  await page.goto("/admin/users");
  await page.reload();
  await expect(page.getByTestId("pin-input").or(page.getByLabel("Password"))).toBeVisible();
  if (await page.getByTestId("pin-input").isVisible()) {
    await page.getByTestId("pin-input").fill("4826");
    await page.getByRole("button", { name: "Unlock" }).click();
  }
  await page.getByLabel("Password").fill(owner.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Two-factor verification")).toBeVisible();
  await page.getByLabel("Code", { exact: true }).fill("111111");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByText("That code is not correct.")).toBeVisible();
  await page.getByLabel("Code", { exact: true }).fill(await freshTotp(secret, first));
  await page.getByRole("button", { name: "Verify" }).click();
  const staffRow = page.getByRole("row", { name: /Staff Member/ });
  await expect(staffRow.getByTestId("member-mfa")).toContainText("on");
  await expect(page.getByRole("row", { name: /Owner Test/ }).getByTestId("member-mfa")).toContainText("on");
  await expect(page.getByRole("row", { name: /Owner Test/ }).getByRole("button", { name: "reset" })).toHaveCount(0);   // not for yourself

  // ---- the staff member lost their phone: reset with a reason
  await staffRow.getByRole("button", { name: "reset" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Reset" })).toBeDisabled();
  await page.getByLabel("Reason").fill("Phone lost; identity checked in person");
  await page.getByRole("dialog").getByRole("button", { name: "Reset" }).click();
  await expect(page.getByText(/Reset\. Staff Member can set up/)).toBeVisible();
  await expect(staffRow.getByTestId("member-mfa")).toContainText("off");
  expect((await a.auth.admin.mfa.listFactors({ userId: su.user!.id })).data!.factors).toHaveLength(0);
  const { data: audit } = await a.from("audit_logs").select("actor_user_id,entity_id").eq("organization_id", dev.organizationId).eq("action", "mfa.reset");
  expect(audit).toEqual([{ actor_user_id: owner.id, entity_id: su.user!.id }]);
  await ctx.close();
});
