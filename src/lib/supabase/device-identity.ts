import type { SupabaseClient } from "@supabase/supabase-js";

export const deviceEmail = (deviceId: string) => `device-${deviceId}@devices.smartshop.invalid`;

/**
 * Creates the device's own sign-in identity (D16): an auth user with no membership, so it can
 * reach only the device-authenticated RPCs (sync), never tables or cost data. Requires the secret key.
 */
export async function provisionDeviceIdentity(admin: SupabaseClient, deviceId: string, secret: string) {
  const { data, error } = await admin.auth.admin.createUser({
    email: deviceEmail(deviceId), password: secret, email_confirm: true,
    app_metadata: { kind: "device", device_id: deviceId },
  });
  if (error || !data.user) throw new Error("Could not create device identity: " + (error?.message ?? "unknown"));
  const { error: linkErr } = await admin.rpc("link_device_identity", { p_device: deviceId, p_auth_user: data.user.id });
  if (linkErr) {
    // an unlinked identity reaches nothing, but is not left behind either
    await admin.auth.admin.deleteUser(data.user.id).catch(() => undefined);
    throw new Error("Could not link device identity: " + linkErr.message);
  }
  return data.user.id;
}
