import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Smart Shop OS", short_name: "Smart Shop", start_url: "/", display: "standalone", scope: "/",
    background_color: "#f6f7f9", theme_color: "#1f4fa3",
    icons: [{ src: "/icons/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
            { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
            { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }],
  };
}
