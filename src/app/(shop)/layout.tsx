"use client";
import { Gate } from "@/components/gate";
export default function ShopLayout({ children }: { children: React.ReactNode }) {
  return <Gate>{children}</Gate>;
}
