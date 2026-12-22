"use client";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "./navigate";
import { useLiveQuery } from "dexie-react-hooks";
import { KeyRound, UserPlus, ShieldAlert } from "lucide-react";
import { useApp } from "./app";
import { Shell } from "./shell";
import { Button, Card, Field, Input, Loading, Notice, cx } from "./ui";
import { checkPin, setPin, validPin } from "@/offline/pin";
import { getMeta, setMeta, type LocalUser } from "@/offline/db";
import { friendlyError, signInOnline, setUserSession } from "@/lib/supabase/browser";
import { buildRecoveryExport, exportFileName, rawReadOutbox } from "@/offline/export";
import { downloadText } from "@/lib/csv";

export function Gate({ children }: { children: ReactNode }) {
  const { phase } = useApp();
  const navigate = useNavigate();
  useEffect(() => { if (phase === "unregistered") navigate("/setup", { replace: true }); }, [phase, navigate]);
  if (phase === "loading" || phase === "unregistered") return <Loading label="Opening Smart Shop" />;
  if (phase === "db_error") return <DbErrorScreen />;
  if (phase === "revoked") return <RevokedScreen />;
  if (phase === "locked") return <LockScreen />;
  return <Shell>{children}</Shell>;
}

const OFFLINE_PIN_DAYS = 14;

export function LockScreen() {
  const { db, unlock, device } = useApp();
  const usersQ = useLiveQuery(() => db!.local_users.toArray(), [db]);
  const users = useMemo(() => usersQ ?? [], [usersQ]);
  const [sel, setSel] = useState<LocalUser | null>(null);
  const [pin, setPinV] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enrol, setEnrol] = useState(false);
  const shop = useLiveQuery(() => db!.entity("shops").get(device!.shopId), [db, device?.shopId]);

  useEffect(() => { if (users.length === 1 && !sel) setSel(users[0]); }, [users, sel]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!sel || !db) return;
    setBusy(true); setErr(null);
    try {
      const r = await checkPin(db, sel.userId, pin);
      setPinV("");
      if (!r.ok) {
        setErr(r.reason === "locked" ? `Too many attempts. Try again at ${new Date(r.retryAt!).toLocaleTimeString("en-IN")}.` : "Wrong PIN.");
        return;
      }
      // Q4: after 14 days without sync, only the Owner may continue (once per day)
      const last = await getMeta<string | null>(db, "lastSyncAt", null);
      const override = await getMeta<number>(db, "offlineOverrideUntil", 0);
      if (last && Date.now() - Date.parse(last) > OFFLINE_PIN_DAYS * 86400_000 && Date.now() > override) {
        if (!r.user.permissions.includes("org.manage")) { setErr("This device has not synced for 14 days. The Owner must unlock it first."); return; }
        await setMeta(db, "offlineOverrideUntil", Date.now() + 86400_000);
      }
      unlock(r.user);
    } finally { setBusy(false); }
  }

  return (
    <div className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm">
        <div className="mb-5 text-center">
          <div className="mx-auto mb-2 grid size-10 place-items-center rounded-lg bg-primary text-primary-ink"><KeyRound className="size-5" /></div>
          <h1 className="text-[20px] font-semibold">{(shop?.name as string) ?? "Smart Shop OS"}</h1>
          <p className="text-muted">Choose your name and enter your PIN</p>
        </div>
        {enrol ? <EnrolForm onDone={() => setEnrol(false)} /> : (
          <Card>
            {users.length === 0 ? (
              <Notice tone="info" title="No one has set up a PIN on this device yet">Add yourself with your online account first.</Notice>
            ) : (
              <form onSubmit={submit} className="flex flex-col gap-3">
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="User">
                  {users.map((u) => (
                    <button type="button" key={u.userId} role="radio" aria-checked={sel?.userId === u.userId} onClick={() => { setSel(u); setErr(null); }}
                      className={cx("rounded-md border px-3 py-1.5", sel?.userId === u.userId ? "border-primary bg-primary-soft text-primary" : "border-line hover:bg-hover")}>
                      {u.name}
                    </button>
                  ))}
                </div>
                <Field label="PIN" error={err}>
                  {(id) => <Input id={id} type="password" inputMode="numeric" autoComplete="off" value={pin} maxLength={8} autoFocus
                    onChange={(e) => setPinV(e.target.value.replace(/\D/g, ""))} aria-invalid={!!err} data-testid="pin-input" />}
                </Field>
                <Button variant="primary" busy={busy} disabled={!sel || pin.length < 4} type="submit">Unlock</Button>
              </form>
            )}
            <button onClick={() => setEnrol(true)} className="mt-4 flex w-full items-center justify-center gap-1.5 text-[13px] text-primary hover:underline">
              <UserPlus className="size-4" /> Add a person to this device (needs internet)
            </button>
          </Card>
        )}
      </div>
    </div>
  );
}

/** A staff member signs in online once on this device, enrols, and sets a PIN. Their session is not kept. */
export function EnrolForm({ onDone }: { onDone: () => void }) {
  const { db, device } = useApp();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pin, setPinV] = useState("");
  const [pin2, setPin2] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!validPin(pin)) return setErr("Choose a PIN of 4 to 8 digits that is not a simple sequence.");
    if (pin !== pin2) return setErr("The two PINs do not match.");
    setBusy(true);
    try {
      const s = await signInOnline(email, password);
      const { data, error } = await s.client.rpc("enroll_on_device", { p_device: device!.deviceId, p_secret: device!.secret });
      if (error) throw error;
      const { data: prof } = await s.client.from("profiles").select("full_name,email").eq("id", s.userId).single();
      await setPin(db!, { userId: s.userId, name: prof?.full_name ?? email, email: s.email,
        permissions: (data as { permissions: string[] }).permissions, enrolledAt: new Date().toISOString() }, pin);
      await s.client.auth.signOut({ scope: "local" });
      setUserSession(null);
      onDone();
    } catch (e) { setErr(friendlyError(e)); } finally { setBusy(false); }
  }
  return (
    <Card title="Add a person to this device">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <Field label="Email">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />}</Field>
        <Field label="Password">{(id) => <Input id={id} type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />}</Field>
        <Field label="New PIN (4-8 digits)">{(id) => <Input id={id} type="password" inputMode="numeric" value={pin} onChange={(e) => setPinV(e.target.value.replace(/\D/g, ""))} maxLength={8} required />}</Field>
        <Field label="Repeat PIN" error={err}>{(id) => <Input id={id} type="password" inputMode="numeric" value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, ""))} maxLength={8} required />}</Field>
        <div className="flex justify-end gap-2"><Button type="button" onClick={onDone}>Cancel</Button><Button variant="primary" busy={busy} type="submit">Sign in and set PIN</Button></div>
      </form>
    </Card>
  );
}

function ExportBox({ make }: { make: (pass: string) => Promise<{ text: string; count: number }> }) {
  const [pass, setPass] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="mt-3 flex flex-col gap-2">
      <Field label="Export passphrase (at least 10 characters)">{(id) => <Input id={id} type="password" value={pass} onChange={(e) => setPass(e.target.value)} />}</Field>
      <Button variant="primary" disabled={pass.length < 10} onClick={async () => {
        try { const r = await make(pass); setMsg(`Exported ${r.count} unsynced operations.`); }
        catch (e) { setMsg(friendlyError(e)); }
      }}>Download recovery export</Button>
      {msg && <p className="text-[13px]">{msg}</p>}
    </div>
  );
}

function RevokedScreen() {
  const { db, device } = useApp();
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <Card className="max-w-lg">
        <div className="flex gap-3"><ShieldAlert className="size-6 text-critical" />
          <div>
            <h1 className="text-[18px] font-semibold">This device has been revoked</h1>
            <p className="mt-1 text-muted">It can no longer sync. If it was retired, export any unsynced work so the Owner can import it on the replacement device.</p>
            <ExportBox make={async (p) => {
              const { file, count } = await buildRecoveryExport(db!, device!, p);
              downloadText(exportFileName(device!.deviceId), JSON.stringify(file), "application/json");
              return { text: "", count };
            }} />
          </div>
        </div>
      </Card>
    </div>
  );
}

/** Minimal recovery screen: the local database could not be opened (for example a failed upgrade). */
function DbErrorScreen() {
  const { dbError } = useApp();
  const [orgId, setOrgId] = useState<string | null>(null);
  useEffect(() => { void (async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    const d = dbs.find((x) => x.name?.startsWith("smartshop_") && x.name !== "smartshop_registry");
    setOrgId(d?.name?.slice("smartshop_".length) ?? null);
  })(); }, []);
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <Card className="max-w-lg" title="The local database could not be opened">
        <Notice tone="critical" title="Your unsynced work is still on this device">Do not clear browser data. Export it below and contact the Owner.</Notice>
        <p className="mt-2 text-[12px] text-muted">{dbError}</p>
        {orgId && <ExportBox make={async (pass) => {
          const ops = await rawReadOutbox(`smartshop_${orgId}`);
          const { b64, deriveAesKey, encryptBytes, randomBytes, PBKDF2_ITERATIONS } = await import("@/offline/crypto");
          const salt = randomBytes(16);
          const key = await deriveAesKey(pass, salt, PBKDF2_ITERATIONS, ["encrypt", "decrypt"]);
          const enc = await encryptBytes(key, new TextEncoder().encode(JSON.stringify({ format: "smartshop-raw-outbox", operations: ops })));
          downloadText(`smartshop-raw-outbox-${Date.now()}.json`, JSON.stringify({ format: "smartshop-recovery-encrypted", version: 1, raw: true,
            salt: b64(salt), iterations: PBKDF2_ITERATIONS, ...enc }), "application/json");
          return { text: "", count: ops.length };
        }} />}
      </Card>
    </div>
  );
}
