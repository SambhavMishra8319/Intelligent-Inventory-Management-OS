"use client";
import Link from "next/link";
import { Card, PageHeader } from "@/components/ui";
import { useSyncCounts } from "@/components/app";

export default function RecoveryPage() {
  const { pending, failed } = useSyncCounts();
  return (
    <div className="max-w-3xl">
      <PageHeader title="Backup and recovery" />
      <div className="flex flex-col gap-3">
        <Card title="Work not yet on the server">
          <p>{pending + failed === 0 ? "Everything on this device has reached the server." : `${pending + failed} operation(s) exist only on this device.`}</p>
          <p className="mt-2">If this laptop may be lost or damaged before it can sync, make a <Link className="text-primary underline" href="/sync">recovery export</Link> (encrypted file) and keep it on a USB drive.</p>
        </Card>
        <Card title="Replacing this laptop">
          <ol className="list-decimal space-y-1 pl-5">
            <li>On the old laptop, if it still works: connect to the internet and wait until the Sync Centre shows nothing pending. Otherwise make a recovery export.</li>
            <li>The Owner retires the old device in Admin → Devices (or marks it lost: its sign-in stops working at once).</li>
            <li>On the new laptop, open the app, sign in and register it as a new device. Make it the primary device in Admin → Devices.</li>
            <li>If there is a recovery export, the Owner imports it in Admin → Import. Imported work waits for a manager's review; nothing is applied silently.</li>
          </ol>
        </Card>
        <Card title="Server backups">
          <p>Business data lives on the server. Daily point-in-time backups and off-site dumps are set up by the Owner as described in DEV_SETUP.md (“Backup and restore”). This device's data is a working copy, not a backup.</p>
        </Card>
      </div>
    </div>
  );
}
