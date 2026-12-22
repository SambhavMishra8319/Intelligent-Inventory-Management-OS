"use client";
import { SerwistProvider } from "@serwist/turbopack/react";
import { useEffect, type ReactNode } from "react";
import { AppProvider } from "./app";
import { OfflineLinks } from "./navigate";

const swDisabled = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_SW_DEV !== "1";

export function Providers({ children }: { children: ReactNode }) {
  useEffect(() => { const t = localStorage.getItem("smartshop-theme"); if (t === "light" || t === "dark") document.documentElement.dataset.theme = t; }, []);
  return (
    <SerwistProvider swUrl="/serwist/sw.js" disable={swDisabled} register reloadOnOnline={false} cacheOnNavigation={false} options={{ scope: "/" }}>
      <OfflineLinks />
      <AppProvider>{children}</AppProvider>
    </SerwistProvider>
  );
}
