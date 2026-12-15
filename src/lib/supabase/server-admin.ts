import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { provisionDeviceIdentity } from "./device-identity";

/**
 * Every server-side call to Supabase gets a deadline. Without one, a request that the network drops leaves the route
 * (and the user's button) waiting for ever; with it, the route fails, cleans up and answers (D41).
 */
export const SERVER_SUPABASE_TIMEOUT_MS = 15_000;
const timedFetch: typeof fetch = (input, init) => {
  const deadline = AbortSignal.timeout(SERVER_SUPABASE_TIMEOUT_MS);
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
};

/** Server-only Supabase client with the secret key. Never import from client components. */
export function adminClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new Error("Server is missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: timedFetch } });
}

/** Client acting as the calling user (their access token), for permission-checked RPCs on the server. */
export function userClient(accessToken: string): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` }, fetch: timedFetch },
  });
}

export { provisionDeviceIdentity };
