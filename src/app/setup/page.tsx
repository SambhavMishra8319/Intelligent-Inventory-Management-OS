"use client";
import { useEffect, useState } from "react";
import { useNavigate } from "@/components/navigate";
import { CheckCircle2, Store } from "lucide-react";
import { Button, Card, Field, Input, Notice, Select, Toaster } from "@/components/ui";
import { useApp, requestPersistence } from "@/components/app";
import { friendlyError, signInOnline, memoryClient, deviceClient, type UserSession } from "@/lib/supabase/browser";
import { registryDb, shopDb, type DeviceRecord } from "@/offline/db";
import { setPin, validPin } from "@/offline/pin";
import { mfaState, needsStepUp } from "@/lib/supabase/mfa";
import { MfaChallenge } from "@/components/mfa";
import { withTimeout } from "@/lib/timeout";

type Step = "signin" | "mfa" | "org" | "device" | "pin" | "done";

// The register route allows 15 s per call to the backend (up to four calls), so the browser waits a little longer than that.
const REGISTER_MS = 75_000;
const NETWORK_MS = 30_000;
const LOCAL_MS = 15_000;
const NO_ANSWER = "The server did not answer in time. Check the connection and press the button again.";
const STORAGE_STUCK = "This browser's storage did not respond. Close other tabs of this app, then press the button again.";

/** Online setup: sign in, create or choose the organization and shop, register this device, set a PIN. */
export default function SetupPage() {
  const { phase, reload, unlock } = useApp();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>("signin");
  const [s, setS] = useState<UserSession | null>(null);
  const [shops, setShops] = useState<{ id: string; name: string; organization_id: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [registered, setRegistered] = useState<DeviceRecord | null>(null);
  const [online, setOnline] = useState(true);
  useEffect(() => { setOnline(navigator.onLine); }, []);

  if (phase === "ready" || phase === "locked") {
    return (
      <Center><Card title="This device is already set up">
        <p className="mb-3 text-muted">To register it again, the Owner must first remove it in Settings.</p>
        <Button variant="primary" onClick={() => navigate("/")}>Open the app</Button>
      </Card></Center>
    );
  }

  async function afterSignIn(sess: UserSession) {
    setS(sess);
    const { data } = await sess.client.from("shops").select("id,name,organization_id").is("archived_at", null);
    setShops(data ?? []);
    setStep(data && data.length ? "device" : "org");
  }

  return (
    <Center>
      <div className="mb-5 text-center">
        <div className="mx-auto mb-2 grid size-10 place-items-center rounded-lg bg-primary text-primary-ink"><Store className="size-5" /></div>
        <h1 className="text-[22px] font-semibold">Set up Smart Shop OS</h1>
        <p className="text-muted">Online setup for this computer. Daily work afterwards does not need internet.</p>
      </div>
      {!online && <Notice tone="low" title="You are offline">Setup needs an internet connection.</Notice>}
      {err && <div className="mb-3"><Notice tone="critical">{err}</Notice></div>}
      {step === "signin" && <SignIn busy={busy} onSubmit={async (email, password, mode, fullName) => {
        setBusy(true); setErr(null);
        try {
          if (mode === "signup") {
            const c = memoryClient();
            const { error } = await c.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
            if (error) throw error;
          }
          const sess = await signInOnline(email, password);
          if (needsStepUp(await mfaState(sess.client))) { setS(sess); setStep("mfa"); } else await afterSignIn(sess);
        } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
      }} />}
      {step === "mfa" && s && <MfaChallenge client={s.client} onDone={() => void afterSignIn(s)}
        onCancel={() => { void s.client.auth.signOut({ scope: "local" }); setS(null); setStep("signin"); }} />}
      {step === "org" && s && <OrgForm busy={busy} onSubmit={async (org, code, shop) => {
        setBusy(true); setErr(null);
        try {
          const { error } = await s.client.rpc("create_organization", { p_name: org, p_shop_code: code, p_shop_name: shop });
          if (error) throw error;
          await afterSignIn(s);
        } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
      }} />}
      {step === "device" && s && <DeviceForm shops={shops} busy={busy} onSubmit={async (shopId, name) => {
        setBusy(true); setErr(null);
        try {
          // Every wait has a deadline, so the button never stays busy for ever (D41).
          let rec = registered;
          if (!rec) {
            const token = (await withTimeout(s.client.auth.getSession(), NETWORK_MS, NO_ANSWER)).data.session?.access_token;
            const res = await fetch("/api/devices/register", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
              body: JSON.stringify({ shopId, name }), signal: AbortSignal.timeout(REGISTER_MS) });
            const j = (await res.json().catch(() => ({}))) as Record<string, string>;
            if (!res.ok) throw new Error(j.error ?? `Registration failed (HTTP ${res.status})`);
            rec = { key: "device", deviceId: j.deviceId, secret: j.secret, email: j.email, seriesCode: j.seriesCode,
              organizationId: j.organizationId, shopId: j.shopId, registeredAt: new Date().toISOString() };
            // Kept on this device first: if the sign-in below fails, "Register" again reconnects this same device
            // instead of registering a second one.
            await withTimeout(registryDb().registry.put(rec), LOCAL_MS, STORAGE_STUCK);
            setRegistered(rec);
          }
          const { error } = await withTimeout(deviceClient().auth.signInWithPassword({ email: rec.email, password: rec.secret }), NETWORK_MS, NO_ANSWER);
          if (error) throw error;
          await withTimeout(requestPersistence(shopDb(rec.organizationId)), LOCAL_MS, STORAGE_STUCK);
          setStep("pin");
        } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
      }} />}
      {step === "pin" && s && <PinForm busy={busy} onSubmit={async (pin) => {
        setBusy(true); setErr(null);
        try {
          const rec = (await registryDb().registry.get("device"))!;
          const { data } = await s.client.rpc("enroll_on_device", { p_device: rec.deviceId, p_secret: rec.secret });
          const { data: prof } = await s.client.from("profiles").select("full_name").eq("id", s.userId).single();
          const db = shopDb(rec.organizationId);
          await setPin(db, { userId: s.userId, name: prof?.full_name ?? s.email, email: s.email,
            permissions: (data as { permissions: string[] }).permissions, enrolledAt: new Date().toISOString() }, pin);
          await s.client.auth.signOut({ scope: "local" });   // the Owner session is not kept on this device (D7)
          await reload();
          const u = await db.local_users.get(s.userId);
          if (u) unlock(u);
          setStep("done");
          navigate("/", { replace: true });
        } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
      }} />}
      {step === "done" && <Notice tone="ok" title="Ready"><CheckCircle2 className="inline size-4" /> Opening the app…</Notice>}
      <Toaster />
    </Center>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="grid min-h-screen place-items-center p-4"><div className="w-full max-w-md">{children}</div></div>;
}

function SignIn({ onSubmit, busy }: { onSubmit: (e: string, p: string, m: "signin" | "signup", n: string) => void; busy: boolean }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [name, setName] = useState("");
  const [reset, setReset] = useState<string | null>(null);
  return (
    <Card title={mode === "signin" ? "Sign in" : "Create the Owner account"}>
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit(email, password, mode, name); }}>
        {mode === "signup" && <Field label="Your name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required />}</Field>}
        <Field label="Email">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />}</Field>
        <Field label="Password" hint={mode === "signup" ? "At least 10 characters" : undefined}>
          {(id) => <Input id={id} type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === "signup" ? 10 : 1}
            autoComplete={mode === "signup" ? "new-password" : "current-password"} />}
        </Field>
        <Button variant="primary" busy={busy} type="submit">{mode === "signin" ? "Sign in" : "Create account"}</Button>
        <div className="flex justify-between text-[13px]">
          <button type="button" className="text-primary hover:underline" onClick={() => setMode(mode === "signin" ? "signup" : "signin")}>
            {mode === "signin" ? "New shop? Create the Owner account" : "I already have an account"}
          </button>
          {mode === "signin" && <button type="button" className="text-primary hover:underline" onClick={async () => {
            if (!email) { setReset("Enter your email first."); return; }
            const { error } = await memoryClient().auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}/setup` });
            setReset(error ? friendlyError(error) : "If the account exists, a reset email has been sent.");
          }}>Forgot password</button>}
        </div>
        {reset && <p className="text-[13px] text-muted">{reset}</p>}
      </form>
    </Card>
  );
}

function OrgForm({ onSubmit, busy }: { onSubmit: (o: string, c: string, s: string) => void; busy: boolean }) {
  const [org, setOrg] = useState(""); const [code, setCode] = useState("S1"); const [shop, setShop] = useState("");
  return (
    <Card title="Your business">
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit(org, code, shop); }}>
        <Field label="Business name">{(id) => <Input id={id} value={org} onChange={(e) => setOrg(e.target.value)} required />}</Field>
        <Field label="Shop name">{(id) => <Input id={id} value={shop} onChange={(e) => setShop(e.target.value)} required />}</Field>
        <Field label="Shop code" hint="Short code, capital letters and digits">{(id) => <Input id={id} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} pattern="[A-Z0-9\-]{1,12}" required />}</Field>
        <Button variant="primary" busy={busy} type="submit">Create</Button>
      </form>
    </Card>
  );
}

function DeviceForm({ shops, onSubmit, busy }: { shops: { id: string; name: string }[]; onSubmit: (s: string, n: string) => void; busy: boolean }) {
  const [shopId, setShopId] = useState(shops[0]?.id ?? ""); const [name, setName] = useState("Counter laptop");
  return (
    <Card title="Register this device">
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit(shopId, name); }}>
        <Field label="Shop">{(id) => <Select id={id} value={shopId} onChange={(e) => setShopId(e.target.value)}>{shops.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>}</Field>
        <Field label="Device name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
        <p className="text-[13px] text-muted">This device gets its own sync-only identity and a bill number series. The first device of a shop becomes its primary writing device.</p>
        <Button variant="primary" busy={busy} type="submit">Register</Button>
      </form>
    </Card>
  );
}

function PinForm({ onSubmit, busy }: { onSubmit: (p: string) => void; busy: boolean }) {
  const [pin, setPinV] = useState(""); const [pin2, setPin2] = useState(""); const [err, setErr] = useState<string | null>(null);
  return (
    <Card title="Set your PIN">
      <form className="flex flex-col gap-3" onSubmit={(e) => {
        e.preventDefault();
        if (!validPin(pin)) return setErr("Choose 4 to 8 digits, not a simple sequence.");
        if (pin !== pin2) return setErr("The PINs do not match.");
        onSubmit(pin);
      }}>
        <p className="text-muted">You will unlock the app with this PIN, also offline.</p>
        <Field label="PIN">{(id) => <Input id={id} type="password" inputMode="numeric" maxLength={8} value={pin} onChange={(e) => setPinV(e.target.value.replace(/\D/g, ""))} required />}</Field>
        <Field label="Repeat PIN" error={err}>{(id) => <Input id={id} type="password" inputMode="numeric" maxLength={8} value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, ""))} required />}</Field>
        <Button variant="primary" busy={busy} type="submit">Save PIN</Button>
      </form>
    </Card>
  );
}
