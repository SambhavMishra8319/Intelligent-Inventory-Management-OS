"use client";
import { useCallback, useEffect } from "react";
import { useRouter } from "next/navigation";
import { vaultUnlocked } from "@/offline/vault";

/**
 * In-app navigation that also works without a server (D62).
 *
 * Next's router asks the server for every page change. When that request fails it reports "Falling back to browser
 * navigation" but (Next 16.4.6) never leaves the page, so links and "save, then open the record" did nothing offline.
 * Every route is precached by the service worker, so a normal page load always works:
 * - browser offline, or the last sync could not reach the server (shop router up, internet down): load the page directly;
 * - not known to be offline, but the router has not moved after STALL_MS: load the page directly.
 */
export const STALL_MS = 3000;

const DOWN_KEY = "smartshop-server-down";
/** Told by the sync engine after each run. Kept for the tab, because every page change is a page load while offline. */
export function setServerDown(down: boolean) {
  if (down) sessionStorage.setItem(DOWN_KEY, "1"); else sessionStorage.removeItem(DOWN_KEY);
}
// a page load locks the cost data again (its key is only in memory): while it is unlocked and the browser is online, the router goes first
const servedOffline = () => (!navigator.onLine || (sessionStorage.getItem(DOWN_KEY) === "1" && !vaultUnlocked())) && !!navigator.serviceWorker?.controller;
/** Sent just before this module loads a page, so messages still showing can be carried over (Toaster). */
export const LEAVING = "smartshop:leaving";
let watchdog: ReturnType<typeof setTimeout> | undefined;

/** Loads `href` as a page if the address has not changed by the time the router should have finished. */
function watch(href: string, replace = false) {
  clearTimeout(watchdog);
  const from = location.href;
  watchdog = setTimeout(() => { if (location.href === from) load(href, replace); }, STALL_MS);
}
function load(href: string, replace = false) {
  clearTimeout(watchdog);
  window.dispatchEvent(new Event(LEAVING));
  if (replace) location.replace(href); else location.assign(href);
}

/** `href` as a full address inside this app; null for other sites and script addresses (some come from the query string). */
export function appAddress(href: string, here: string): string | null {
  try { const to = new URL(href, here); return to.origin === new URL(here).origin ? to.href : null; } catch { return null; }
}

/** Use instead of useRouter().push / .replace. */
export function useNavigate() {
  const router = useRouter();
  return useCallback((href: string, { replace = false }: { replace?: boolean } = {}) => {
    const to = appAddress(href, location.href);
    if (!to) return;
    if (servedOffline()) return load(to, replace);
    if (to !== location.href) watch(to, replace);
    if (replace) router.replace(href); else router.push(href);
  }, [router]);
}

/** The in-app address a plain left click on a link would open, or null when the browser should handle the click itself. */
export function linkTarget(e: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "target">, here: string): string | null {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!a || a.hasAttribute("download") || (a.target && a.target !== "_self")) return null;
  const to = new URL(a.href, here), from = new URL(here);
  if (to.origin !== from.origin || (to.pathname === from.pathname && to.search === from.search)) return null;
  return to.href;
}

/** Applies the same rule to every <Link> in the app. Rendered once, in Providers. */
export function OfflineLinks() {
  useEffect(() => {
    // before Next's own click handler, which leaves a click alone once its default is prevented
    const before = (e: MouseEvent) => {
      const href = e.defaultPrevented ? null : linkTarget(e, location.href);
      if (href && servedOffline()) { e.preventDefault(); load(href); }
    };
    // after it: a prevented default means the router has taken the click
    const after = (e: MouseEvent) => {
      const href = e.defaultPrevented ? linkTarget(e, location.href) : null;
      if (href && !servedOffline()) watch(href);
    };
    window.addEventListener("click", before, true);
    window.addEventListener("click", after);
    return () => { window.removeEventListener("click", before, true); window.removeEventListener("click", after); };
  }, []);
  return null;
}
