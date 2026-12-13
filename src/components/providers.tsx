"use client";
import { SerwistProvider } from "@serwist/turbopack/react";
import type { ReactNode } from "react";
import { AppProvider } from "./app";

const swDisabled = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_SW_DEV !== "1";

export function Providers({ children }: { children: ReactNode }) {
  return (
    <SerwistProvider swUrl="/serwist/sw.js" disable={swDisabled} register reloadOnOnline={false} cacheOnNavigation={false} options={{ scope: "/" }}>
      <AppProvider>{children}</AppProvider>
    </SerwistProvider>
  );
}
