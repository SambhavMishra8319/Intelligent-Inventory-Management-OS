import { NextResponse } from "next/server";
import { adminClient, userClient } from "@/lib/supabase/server-admin";
import { bearer, fail, sameOrigin } from "../../_auth";

export const dynamic = "force-dynamic";

/** Revokes a device (permission checked by revoke_device) and, for lost devices, bans its sign-in identity. */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cross-origin request refused");
  const token = bearer(req);
  if (!token) return fail(401, "Sign in first");
  const b = (await req.json().catch(() => null)) as { deviceId?: string; status?: string; reason?: string } | null;
  if (!b?.deviceId || !b.status || !b.reason) return fail(400, "deviceId, status and reason are required");
  const { error } = await userClient(token).rpc("revoke_device", { p_device: b.deviceId, p_status: b.status, p_reason: b.reason });
  if (error) return fail(403, error.message);
  const admin = adminClient();
  const { data } = await admin.from("devices").select("auth_user_id").eq("id", b.deviceId).single();
  if (data?.auth_user_id && b.status === "lost") {
    await admin.auth.admin.updateUserById(data.auth_user_id, { ban_duration: "876000h" });
  }
  return NextResponse.json({ ok: true });
}
