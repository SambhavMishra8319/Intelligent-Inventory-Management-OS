import { NextResponse } from "next/server";
import { adminClient, provisionDeviceIdentity, userClient } from "@/lib/supabase/server-admin";
import { deviceEmail } from "@/lib/supabase/device-identity";
import { bearer, fail, sameOrigin } from "../../_auth";

export const dynamic = "force-dynamic";

/** Registers this browser as a device. Authorization happens in the database (register_device checks device.manage). */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cross-origin request refused");
  const token = bearer(req);
  if (!token) return fail(401, "Sign in first");
  const body = (await req.json().catch(() => null)) as { shopId?: string; name?: string } | null;
  if (!body?.shopId || !body.name?.trim()) return fail(400, "shopId and name are required");
  const { data, error } = await userClient(token).rpc("register_device", { p_shop: body.shopId, p_name: body.name.trim().slice(0, 80) });
  if (error) return fail(403, error.message);
  const r = data as { deviceId: string; secret: string; seriesCode: string; organizationId: string; shopId: string };
  const admin = adminClient();
  try {
    await provisionDeviceIdentity(admin, r.deviceId, r.secret);
  } catch (e) {
    // The device row exists but can never sign in. Retire it (and release the primary role) so that trying again
    // registers a working device instead of leaving a dead primary device behind (D41).
    const { error: cleanupErr } = await admin.rpc("abandon_device_registration", { p_device: r.deviceId, p_reason: "Registration did not complete" });
    const detail = (e as Error).message;
    return fail(503, cleanupErr
      ? `Registration did not complete (${detail}). Ask the Owner to retire device ${r.seriesCode} under Settings → Devices, then try again.`
      : `Registration did not complete (${detail}). Nothing was kept; please try again.`);
  }
  return NextResponse.json({ ...r, email: deviceEmail(r.deviceId) }, { headers: { "Cache-Control": "no-store" } });
}
