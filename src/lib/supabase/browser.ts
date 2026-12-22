"use client";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const url = () => process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = () => process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

let device: SupabaseClient | null = null;
/** The device's own sign-in (D16): persisted, sync-only, no cost access. */
export function deviceClient(): SupabaseClient {
  return (device ??= createClient(url(), key(), {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "smartshop-device-auth", detectSessionInUrl: false },
  }));
}

/**
 * A person's online session (admin pages, enrolment, cost sync). Held in memory only and never persisted,
 * so an Owner/Admin session is not left on the shared laptop (D7).
 */
export function memoryClient(): SupabaseClient {
  return createClient(url(), key(), {
    auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "smartshop-mem-" + Math.random().toString(36).slice(2) },
  });
}

export interface UserSession { client: SupabaseClient; userId: string; email: string }
let current: UserSession | null = null;
const listeners = new Set<() => void>();
export const getUserSession = () => current;
export function setUserSession(s: UserSession | null) {
  if (current && s?.client !== current.client) void current.client.auth.signOut({ scope: "local" }).catch(() => undefined);
  current = s;
  listeners.forEach((l) => l());
}
export const onUserSession = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export async function signInOnline(email: string, password: string): Promise<UserSession> {
  const client = memoryClient();
  const { data, error } = await client.auth.signInWithPassword({ email: email.trim(), password });
  if (error || !data.user) throw new Error(error?.message === "Invalid login credentials" ? "Email or password is not correct." : (error?.message ?? "Sign-in failed"));
  return { client, userId: data.user.id, email: data.user.email ?? email };
}

export function friendlyError(e: unknown): string {
  const m = (e as { message?: string })?.message ?? String(e);
  const map: Record<string, string> = {
    permission_denied: "You do not have permission for this.", mfa_required: "This needs two-factor sign-in: set it up under Settings → Two-factor sign-in, then sign in again with your code.",
    already_member_of_an_organization: "This account already belongs to a shop organization.",
    user_not_found: "No account with that email. Create the user first.", cannot_remove_last_owner: "The last Owner cannot be removed.",
    only_owner_grants_owner: "Only an Owner can grant the Owner role.", device_not_active: "This device is not active.",
    shops_organization_id_code_key: "Another shop already has this code.", owner_role_is_fixed: "The Owner role always has every permission.",
    reason_required: "Please give a reason.", "Failed to fetch": "No connection to the server.",
    "signal timed out": "The server did not answer in time. Check the connection and try again.",
    use_own_mfa_settings: "Change your own two-factor sign-in under Settings → Two-factor sign-in.",
    only_owner_resets_owner: "Only an Owner can reset an Owner's two-factor sign-in.",
  };
  for (const [k, v] of Object.entries(map)) if (m.includes(k)) return v;
  return m;
}
