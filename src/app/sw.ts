/// <reference lib="webworker" />
import { Serwist, type PrecacheEntry, type SerwistGlobalConfig } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}
declare const self: ServiceWorkerGlobalScope;

/**
 * App files only (OFFLINE_FIRST_DESIGN section 2): pages, scripts, styles, icons are precached.
 * No runtime caching: API and Supabase responses are never cached; business data lives in IndexedDB.
 * skipWaiting is off, so a new version activates on restart, never mid-task.
 */
const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  precacheOptions: { ignoreURLParametersMatching: [/.*/], cleanupOutdatedCaches: true },
  skipWaiting: false,
  clientsClaim: true,
  navigationPreload: false,
  runtimeCaching: [],
});

serwist.addEventListeners();

// Navigations to a precached route with any query string (e.g. /products/view?id=...) are served offline by the
// precache (ignoreURLParametersMatching). Anything else falls back to the app shell when offline.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.mode !== "navigate" || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cached = await serwist.matchPrecache(new URL(req.url).pathname);
    if (cached) return cached;
    try { return await fetch(req); } catch {
      return (await serwist.matchPrecache("/")) ?? new Response("Offline", { status: 503 });
    }
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});
