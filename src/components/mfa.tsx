"use client";
import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Button, Card, Field, Input, Loading, Notice, Select } from "./ui";
import { mfaState, verifyCode, type Factor } from "@/lib/supabase/mfa";

/** Six-digit code input: digits only, one-time-code autofill. */
export function CodeInput({ id, value, onChange, autoFocus }: { id?: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return <Input id={id} value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code"
    maxLength={6} className="num w-40 text-center text-[18px] tracking-[0.3em]" placeholder="000000" autoFocus={autoFocus} aria-label={id ? undefined : "Authentication code"} />;
}

/**
 * Second step of an online sign-in for someone with two-factor sign-in: a code from their authenticator app.
 * Verifying upgrades the in-memory session to aal2. Nothing is stored.
 */
export function MfaChallenge({ client, onDone, onCancel, title = "Two-factor verification", intro }: { client: SupabaseClient; onDone: () => void;
  onCancel?: () => void; title?: string; intro?: string }) {
  const [factors, setFactors] = useState<Factor[] | null>(null);
  const [factorId, setFactorId] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void mfaState(client).then((s) => { setFactors(s.factors); setFactorId(s.factors[0]?.id ?? ""); }).catch((e) => setErr(String((e as Error).message)));
  }, [client]);
  if (!factors && !err) return <Loading />;
  return (
    <Card title={title} className="max-w-md">
      <form className="flex flex-col gap-3" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr(null);
        try { await verifyCode(client, factorId, code); setCode(""); onDone(); }
        catch (e2) { setErr((e2 as Error).message); setCode(""); }
        finally { setBusy(false); }
      }}>
        <p className="text-muted"><ShieldCheck className="mr-1 inline size-4" />{intro ?? "Open your authenticator app and enter the 6-digit code for Smart Shop OS."}</p>
        {factors && factors.length > 1 && <Field label="Authenticator">{(id) => <Select id={id} value={factorId} onChange={(e) => setFactorId(e.target.value)}>
          {factors.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</Select>}</Field>}
        <Field label="Code" error={err}>{(id) => <CodeInput id={id} value={code} onChange={setCode} autoFocus />}</Field>
        <div className="flex justify-end gap-2">
          {onCancel && <Button type="button" onClick={onCancel}>Cancel</Button>}
          <Button variant="primary" type="submit" busy={busy} disabled={code.length !== 6 || !factorId}>Verify</Button>
        </div>
        <p className="text-[12px] text-muted">Lost your phone? Use your backup authenticator, or ask the Owner to reset your two-factor sign-in.</p>
      </form>
    </Card>
  );
}

export function MfaRequiredNotice() {
  return <Notice tone="low" title="Two-factor sign-in required">Your organization requires two-factor sign-in for administration. Set it up under Settings → Two-factor sign-in, then sign in again.</Notice>;
}
