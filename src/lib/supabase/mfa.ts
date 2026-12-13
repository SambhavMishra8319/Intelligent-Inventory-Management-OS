"use client";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Two-factor sign-in with an authenticator app (TOTP), through Supabase Auth (D37).
 * The person's session lives in page memory only (memoryClient), so nothing here is ever written to browser
 * storage. Setup keys and QR codes are held in component state while shown and are never logged.
 */

export interface Factor { id: string; name: string; createdAt: string }
export interface MfaState { current: "aal1" | "aal2"; next: "aal1" | "aal2"; factors: Factor[] }

export async function mfaState(client: SupabaseClient): Promise<MfaState> {
  const [{ data: lvl, error: e1 }, { data: f, error: e2 }] = await Promise.all([client.auth.mfa.getAuthenticatorAssuranceLevel(), client.auth.mfa.listFactors()]);
  if (e1 || e2) throw new Error(mfaError(e1 ?? e2));
  return {
    current: (lvl?.currentLevel ?? "aal1") as "aal1" | "aal2",
    next: (lvl?.nextLevel ?? "aal1") as "aal1" | "aal2",
    factors: (f?.totp ?? []).filter((x) => x.status === "verified")
      .map((x) => ({ id: x.id, name: x.friendly_name ?? "Authenticator", createdAt: x.created_at })),
  };
}

/** True when the person has two-factor sign-in but this session has not entered a code yet. */
export const needsStepUp = (s: MfaState) => s.current === "aal1" && s.next === "aal2";

export function mfaError(e: unknown): string {
  const m = String((e as { message?: string })?.message ?? e);
  const code = (e as { code?: string })?.code ?? "";
  if (code === "mfa_verification_failed" || /Invalid TOTP code/i.test(m)) return "That code is not correct. Check the time on your phone and try the newest code.";
  if (/AAL2 required/i.test(m)) return "Enter a code from your authenticator first.";
  if (/expired/i.test(m)) return "The code expired. Try the newest code.";
  if (/rate limit|too many/i.test(m)) return "Too many attempts. Wait a minute and try again.";
  if (/Failed to fetch/i.test(m)) return "No connection to the server.";
  if (/enroll.*(disabled|not enabled)|MFA.*disabled/i.test(m)) return "Two-factor sign-in is not enabled on the server.";
  return m;
}

export const validCode = (c: string) => /^\d{6}$/.test(c);

/** Verifies a 6-digit code; on success the session becomes aal2. */
export async function verifyCode(client: SupabaseClient, factorId: string, code: string) {
  if (!validCode(code)) throw new Error("Enter the 6-digit code from your authenticator app.");
  const { error } = await client.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) throw new Error(mfaError(error));
}

export interface Enrolment { factorId: string; qr: string; secret: string; uri: string }

/** Starts adding an authenticator. Unfinished earlier attempts (unverified factors) are removed first. */
export async function startEnrolment(client: SupabaseClient, name: string): Promise<Enrolment> {
  const { data: f } = await client.auth.mfa.listFactors();
  for (const x of f?.all ?? []) if (x.status !== "verified") await client.auth.mfa.unenroll({ factorId: x.id });
  const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: name.trim() || "Authenticator", issuer: "Smart Shop OS" });
  if (error || !data) throw new Error(mfaError(error));
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri };
}

/** Abandons an unfinished enrolment (allowed without a code: the factor was never verified). */
export async function cancelEnrolment(client: SupabaseClient, factorId: string) {
  await client.auth.mfa.unenroll({ factorId }).catch(() => undefined);
}

/** Removes an authenticator. The server requires an aal2 session; the caller asks for a fresh code first. */
export async function removeFactor(client: SupabaseClient, factorId: string) {
  const { error } = await client.auth.mfa.unenroll({ factorId });
  if (error) throw new Error(mfaError(error));
}

/** "JBSWY3DPEHPK3PXP" → "JBSW Y3DP EHPK 3PXP" for reading aloud or typing */
export const groupKey = (k: string) => k.replace(/(.{4})/g, "$1 ").trim();
