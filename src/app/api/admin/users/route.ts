import { NextResponse } from "next/server";
import { adminClient, userClient } from "@/lib/supabase/server-admin";
import { bearer, fail, sameOrigin } from "../../_auth";

export const dynamic = "force-dynamic";

/**
 * Creates a staff account (or finds an existing one) and adds it to the organization with a role.
 * The caller's permission (users.manage) is checked in the database before anything is created.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cross-origin request refused");
  const token = bearer(req);
  if (!token) return fail(401, "Sign in first");
  const b = (await req.json().catch(() => null)) as { orgId?: string; email?: string; fullName?: string; password?: string; roleId?: string; shopId?: string | null } | null;
  if (!b?.orgId || !b.email || !b.roleId) return fail(400, "orgId, email and roleId are required");
  const caller = userClient(token);
  const { error: permErr } = await caller.rpc("can_manage_users", { p_org: b.orgId });
  if (permErr) return fail(403, permErr.message);
  const admin = adminClient();
  const email = b.email.trim().toLowerCase();
  const { data: existing } = await admin.from("profiles").select("id").eq("email", email).maybeSingle();
  if (!existing) {
    if (!b.password || b.password.length < 10) return fail(400, "Give a temporary password of at least 10 characters");
    const { error } = await admin.auth.admin.createUser({ email, password: b.password, email_confirm: true,
      user_metadata: { full_name: b.fullName?.trim() || email.split("@")[0] } });
    if (error) return fail(400, error.message);
  }
  const { data, error } = await caller.rpc("add_member", { p_org: b.orgId, p_email: email, p_role_id: b.roleId, p_shop: b.shopId ?? null });
  if (error) return fail(403, error.message);
  return NextResponse.json({ userId: data, created: !existing });
}
