/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { NetworkFirst } from 'workbox-strategies';

declare let self: ServiceWorkerGlobalScope & { readonly __WB_MANIFEST: readonly { readonly url: string; readonly revision?: string | null }[] };

self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();

// Precache: the application shell only (index.html, web manifest, hashed JS/CSS assets, icons). vite.config.ts excludes data/**
// from the manifest and scripts/verify-precache.mjs fails the build if any entry falls outside the shell allow-list (DEC-026).
precacheAndRoute(self.__WB_MANIFEST);

// Navigations: network first with a 3 s timeout, falling back to the cached shell. Navigations to /data/** are excluded, so a
// product PDF or package opened directly in the browser is never written to Cache Storage.
registerRoute(({ request, url }) => request.mode === 'navigate' && !url.pathname.includes('/data/'),
  new NetworkFirst({ cacheName: 'ev-navigation-v1', networkTimeoutSeconds: 3 }));

// No route is registered for /data/**, so the service worker never caches or answers those requests; they go to the network.
// - The catalog index is fetched by the app, hash-checked and stored in IndexedDB (src/lib/sync.ts refreshCatalog). Offline,
//   the app uses its last verified IndexedDB copy.
// - Product packages and source PDFs enter IndexedDB only when the user explicitly confirms and downloads a product. The app
//   checks the package content hash and the document SHA-256 before PackageStore commits both in one transaction.
