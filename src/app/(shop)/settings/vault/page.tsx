"use client";
import { useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Lock, Unlock } from "lucide-react";
import { useCan, useShop } from "@/components/app";
import { OnlineGate } from "@/components/online";
import { Button, Card, ConfirmButton, Field, Input, Notice, PageHeader, toast } from "@/components/ui";
import { createOrJoinVault, lockVault, resetVault, unlockVault, vaultUser } from "@/offline/vault";
import { useVaultUnlocked } from "@/modules/costs";

/** Cost vault (D7): cost data is encrypted on this device; a cost user unlocks it with a passphrase each session. */
export default function VaultPage() {
  const can = useCan();
  const { db, actor, runSync } = useShop();
  const unlocked = useVaultUnlocked();
  const exists = useLiveQuery(async () => (await db.vault_keys.count()) > 0, [db]);
  const mine = useLiveQuery(async () => !!(await db.vault_keys.get(actor!.userId)), [db, actor?.userId]);
  const unsyncedCost = useLiveQuery(async () => (await db.outbox.where("status").anyOf("pending", "failed").toArray()).filter((o) => o.cipher).length, [db]) ?? 0;
  const [pass, setPass] = useState(""); const [pass2, setPass2] = useState("");
  const [err, setErr] = useState<string | null>(null);
  if (!can("cost.view")) return <Notice tone="critical">Only people with cost permission use the cost vault.</Notice>;
  return (
    <div>
      <PageHeader title="Cost data" subtitle="Purchase prices, costs and supplier bills are stored encrypted on this device." />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={unlocked ? "Unlocked" : "Locked"} actions={unlocked ? <Unlock className="size-4 text-ok" /> : <Lock className="size-4 text-muted" />}>
          {unlocked ? <>
            <p className="mb-3">Cost data is visible in this tab until you lock the app{vaultUser() !== actor?.userId ? " (unlocked by another person)" : ""}.</p>
            <Button onClick={() => lockVault()}><Lock className="size-4" />Lock cost data</Button>
          </> : mine ? (
            <form className="flex flex-col gap-3" onSubmit={async (e) => { e.preventDefault(); setErr(null);
              if (await unlockVault(db, actor!.userId, pass)) { setPass(""); toast.ok("Cost data unlocked."); void runSync("vault"); } else setErr("Wrong passphrase."); }}>
              <Field label="Cost passphrase" error={err}>{(i) => <Input id={i} type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoFocus />}</Field>
              <Button variant="primary" type="submit" disabled={!pass}>Unlock</Button>
            </form>
          ) : exists ? (
            <Notice tone="info">The vault on this device was created by another cost user. They unlock it, then add you here with your own passphrase.</Notice>
          ) : (
            <form className="flex flex-col gap-3" onSubmit={async (e) => { e.preventDefault(); setErr(null);
              if (pass !== pass2) return setErr("The passphrases do not match.");
              try { await createOrJoinVault(db, actor!.userId, pass); setPass(""); setPass2(""); toast.ok("Cost vault created."); void runSync("vault"); } catch (x) { setErr((x as Error).message); } }}>
              <p>Create the cost vault for this device. Choose a passphrase of at least 10 characters. It is different from your password and PIN.</p>
              <Field label="New passphrase">{(i) => <Input id={i} type="password" value={pass} onChange={(e) => setPass(e.target.value)} />}</Field>
              <Field label="Repeat passphrase" error={err}>{(i) => <Input id={i} type="password" value={pass2} onChange={(e) => setPass2(e.target.value)} />}</Field>
              <Button variant="primary" type="submit" disabled={pass.length < 10}>Create vault</Button>
            </form>
          )}
        </Card>
        <Card title="Cost sync">
          <p className="mb-3 text-muted">Cost data syncs only with your own online sign-in, never with the device's sign-in.</p>
          {unsyncedCost > 0 && <div className="mb-3"><Notice tone="low">{unsyncedCost} cost entr{unsyncedCost === 1 ? "y waits" : "ies wait"} to sync.</Notice></div>}
          {unlocked ? <OnlineGate purpose="Cost sync">{() => <Button onClick={() => runSync("cost")}>Sync cost data now</Button>}</OnlineGate> : <p className="text-[13px] text-muted">Unlock first.</p>}
        </Card>
        {unlocked && <AddUser />}
        {exists && <Card title="Forgot the passphrase?">
          <p className="mb-3 text-[13px] text-muted">Resetting removes the encrypted copy on this device. Synced cost data downloads again. {unsyncedCost > 0 && <strong>{unsyncedCost} unsynced cost entr{unsyncedCost === 1 ? "y" : "ies"} would become unreadable: sync first.</strong>}</p>
          <ConfirmButton confirm={`Reset the cost vault on this device?${unsyncedCost ? ` ${unsyncedCost} unsynced cost entries can then never be sent.` : ""}`} onConfirm={async () => { await resetVault(db); toast.ok("Vault reset."); }}>Reset vault</ConfirmButton>
        </Card>}
      </div>
    </div>
  );
}

function AddUser() {
  const { db } = useShop();
  const users = useLiveQuery(() => db.local_users.toArray(), [db]) ?? [];
  const keys = useLiveQuery(() => db.vault_keys.toArray(), [db]) ?? [];
  const candidates = users.filter((u) => u.permissions.includes("cost.view") && !keys.some((k) => k.userId === u.userId));
  const [who, setWho] = useState(""); const [pass, setPass] = useState("");
  if (!candidates.length) return null;
  return (
    <Card title="Give another cost user access">
      <div className="flex flex-col gap-3">
        <select className="h-9 rounded-md border border-line bg-panel px-2" value={who} onChange={(e) => setWho(e.target.value)} aria-label="Person"><option value="">Choose</option>
          {candidates.map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}</select>
        <Field label="Their new passphrase (they type it)">{(i) => <Input id={i} type="password" value={pass} onChange={(e) => setPass(e.target.value)} />}</Field>
        <Button disabled={!who || pass.length < 10} onClick={async () => { await createOrJoinVault(db, who, pass); setPass(""); setWho(""); toast.ok("Access added."); }}>Add</Button>
      </div>
    </Card>
  );
}
