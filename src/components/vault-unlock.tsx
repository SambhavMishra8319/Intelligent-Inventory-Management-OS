"use client";
import { useState } from "react";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { useShop } from "@/components/app";
import { Button, Input } from "@/components/ui";
import { unlockVault } from "@/offline/vault";

/**
 * Inline unlock where cost is shown or entered. The data key is held in this page's memory only (D7), so a full
 * page load (which offline in-app navigation can cause) locks it again; this lets the user unlock in place.
 */
export function VaultUnlockInline({ what = "cost" }: { what?: string }) {
  const { db, actor, runSync } = useShop();
  const mine = useLiveQuery(async () => !!(await db.vault_keys.get(actor!.userId)), [db, actor?.userId]);
  const [pass, setPass] = useState(""); const [err, setErr] = useState(false);
  if (mine === undefined) return null;
  if (!mine) return <p className="text-[13px] text-muted">The {what} is hidden. <Link href="/settings/vault" className="text-primary hover:underline">Set up cost data access</Link></p>;
  return (
    <form className="flex flex-wrap items-center gap-2 text-[13px]" onSubmit={async (e) => { e.preventDefault(); setErr(false);
      if (await unlockVault(db, actor!.userId, pass)) { setPass(""); void runSync("vault"); } else setErr(true); }}>
      <span className="text-muted">The {what} is hidden.</span>
      <Input type="password" className="w-48" placeholder="Cost passphrase" aria-label="Cost passphrase" value={pass} onChange={(e) => setPass(e.target.value)} aria-invalid={err || undefined} />
      <Button size="sm" type="submit" disabled={!pass}>Unlock</Button>
      {err && <span className="text-critical">Wrong passphrase.</span>}
    </form>
  );
}
