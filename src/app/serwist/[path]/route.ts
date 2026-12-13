import { createSerwistRoute } from "@serwist/turbopack";
import { OFFLINE_ROUTES } from "../../routes";

// one revision per build: pages are re-precached when the app is updated
const revision = process.env.BUILD_ID ?? String(Date.now());

export const { dynamic, dynamicParams, revalidate, generateStaticParams, GET } = createSerwistRoute({
  swSrc: "src/app/sw.ts",
  useNativeEsbuild: true,
  additionalPrecacheEntries: OFFLINE_ROUTES.map((url) => ({ url, revision })),
});
