import { NextResponse } from "next/server";
import { adminClient, userClient } from "@/lib/supabase/server-admin";
import { bearer, fail, sameOrigin } from "../../_auth";

export const dynamic = "force-dynamic";

/**
 * Removes another member's two-factor factors (lost or replaced phone), so they can enrol again.
 * The database authorizes and audits it first (public.authorize_mfa_reset): users.manage, the caller's own
 * two-factor session (aal2), a reason, Owner rights for an Owner. Only then does the secret key remove the factors.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cross-origin request refused");
  const token = bearer(req);
  if (!token) return fail(401, "Sign in first");
  const b = (await req.json().catch(() => null)) as { orgId?: string; userId?: string; reason?: string } | null;
  if (!b?.orgId || !b.userId || !b.reason?.trim()) return fail(400, "orgId, userId and reason are required");
  const { error: authErr } = await userClient(token).rpc("authorize_mfa_reset", { p_org: b.orgId, p_user: b.userId, p_reason: b.reason });
  if (authErr) return fail(403, authErr.message);
  const admin = adminClient();
  const { data, error } = await admin.auth.admin.mfa.listFactors({ userId: b.userId });
  if (error) return fail(500, "Could not read the person's factors");
  let removed = 0;
  for (const f of data?.factors ?? []) {
    const { error: delErr } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: b.userId });
    if (delErr) return fail(500, "Could not remove a factor; nothing more was changed");
    removed++;
  }
  return NextResponse.json({ removed });
}
