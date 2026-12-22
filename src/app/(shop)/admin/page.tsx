"use client";
import Link from "next/link";
import { useCan } from "@/components/app";
import { Card, PageHeader } from "@/components/ui";

const ITEMS = [
  { href: "/admin/users", title: "Users and roles", text: "Add staff, roles, discount and approval limits", perm: "users.manage" },
  { href: "/admin/roles", title: "Role permissions", text: "What each role may do", perm: "org.manage" },
  { href: "/admin/shops", title: "Shops", text: "Shop names and addresses, add another shop", perm: "org.manage" },
  { href: "/admin/devices", title: "Devices", text: "Primary device, people on each device, retire or mark lost", perm: "device.manage" },
  { href: "/admin/review", title: "Review", text: "Operations held on the server: approve, reject or discard", perm: "conflict.resolve" },
  { href: "/admin/import", title: "Import recovery file", text: "Work exported from a broken or lost laptop", perm: "device.manage" },
  { href: "/admin/reconcile", title: "Reconciliation", text: "Check the ledger against stock balances", perm: "stock.adjust" },
];

export default function AdminPage() {
  const can = useCan();
  return (
    <div>
      <PageHeader title="Administration" subtitle="These pages work online with your own sign-in." />
      <div className="grid gap-3 md:grid-cols-2">{ITEMS.filter((i) => can(i.perm)).map((i) => (
        <Link key={i.href} href={i.href}><Card className="h-full hover:border-primary/50"><p className="font-medium">{i.title}</p><p className="text-[13px] text-muted">{i.text}</p></Card></Link>))}</div>
    </div>
  );
}
