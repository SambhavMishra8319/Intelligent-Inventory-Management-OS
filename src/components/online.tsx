"use client";
import { useState, type ReactNode } from "react";
import { CloudOff } from "lucide-react";
import { useApp } from "./app";
import { Button, Card, Field, Input, Notice } from "./ui";
import { friendlyError, setUserSession, signInOnline, type UserSession } from "@/lib/supabase/browser";
import { mfaState, needsStepUp } from "@/lib/supabase/mfa";
import { MfaChallenge } from "./mfa";

/**
 * Online-only features (reports, admin, cost sync) use the acting person's own session, kept in memory for this tab
 * only and dropped on lock (D7). The session must belong to the person who unlocked the device.
 */
export function OnlineGate({ children, purpose }: { children: (s: UserSession) => ReactNode; purpose: string }) {
  const { actor, userSession } = useApp();
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stepUp, setStepUp] = useState<UserSession | null>(null);
  if (userSession && userSession.userId === actor?.userId) return <>{children(userSession)}</>;
  // second step for people with two-factor sign-in: the session is used only after the code is verified
  if (stepUp) return <MfaChallenge client={stepUp.client} onDone={() => { setUserSession(stepUp); setStepUp(null); }}
    onCancel={() => { void stepUp.client.auth.signOut({ scope: "local" }); setStepUp(null); }} />;
  if (typeof navigator !== "undefined" && !navigator.onLine) return <Notice tone="low" title="Needs internet"><CloudOff className="inline size-4" /> {purpose} works only online. Everything else keeps working offline.</Notice>;
  return (
    <Card title="Confirm your password" className="max-w-md">
      <form className="flex flex-col gap-3" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr(null);
        try {
          const s = await signInOnline(actor!.email, password);
          if (s.userId !== actor!.userId) { await s.client.auth.signOut({ scope: "local" }); throw new Error("This account is not the person who unlocked the device."); }
          setPassword("");
          if (needsStepUp(await mfaState(s.client))) setStepUp(s); else setUserSession(s);
        } catch (e2) { setErr(friendlyError(e2)); } finally { setBusy(false); }
      }}>
        <p className="text-muted">{purpose} needs your online sign-in ({actor?.email}). It is kept only until you lock the app.</p>
        <Field label="Password" error={err}>{(id) => <Input id={id} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" autoFocus />}</Field>
        <Button variant="primary" busy={busy} type="submit" disabled={!password}>Continue</Button>
      </form>
    </Card>
  );
}
