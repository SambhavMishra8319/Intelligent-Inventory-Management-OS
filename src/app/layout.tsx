import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Providers } from "@/components/providers";

export const metadata: Metadata = {
  title: "Smart Shop OS",
  description: "Offline-first retail operating system",
  applicationName: "Smart Shop OS",
  manifest: "/manifest.webmanifest",
  icons: { icon: "/icons/icon.svg" },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#1f4fa3" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-IN">
      <body className="min-h-screen"><Providers>{children}</Providers></body>
    </html>
  );
}
