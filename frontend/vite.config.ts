import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // "prompt", never "autoUpdate": an auto-update calls skipWaiting and can
      // reload the page mid-playback. App.tsx surfaces a reload affordance.
      registerType: "prompt",
      includeAssets: ["icons/apple-touch-icon.png", "icons/favicon-64.png"],
      manifest: {
        name: "bitsin",
        short_name: "bitsin",
        description: "Your personal reading room: add a link, a PDF or some text, read it in full or shortened, listen, and ask about it.",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#fafaf7",
        theme_color: "#fafaf7",
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "/icons/icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,woff2}"],
        // Deep links like /article/:id must resolve from the precached shell.
        navigateFallback: "/index.html",
        // Firebase's auth handler lives under /__/ and the sign-in at OpenRouter under /or/: never serve the shell there.
        navigateFallbackDenylist: [/^\/__\//, /^\/or(\/|$)/],
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\//,
            handler: "StaleWhileRevalidate",
            options: { cacheName: "google-fonts-css" },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\//,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-files",
              expiration: { maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // Article hero images only. Audio deliberately stays out of the SW:
            // it lives in IndexedDB where we control eviction, can report size,
            // and where a pin means something.
            urlPattern:
              /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/[^?]*\.(?:png|jpe?g|webp|gif|avif)(?:\?|$)/i,
            handler: "CacheFirst",
            options: {
              cacheName: "article-images",
              expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 90 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
        // Firestore and Functions are absent by design: the Firestore SDK
        // manages its own transport and persistence, and a cache in front of it
        // causes subtle, hard-to-debug staleness. Unmatched requests fall
        // straight through to the network.
      },
      devOptions: {
        // Keep `npm run dev` free of a service worker; exercise the SW with
        // `npm run build && npm run preview`.
        enabled: false,
      },
    }),
  ],
  server: {
    port: 3000,
  },
});
