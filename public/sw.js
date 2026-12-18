/**
 * Offline Service Worker for Read Aloud (active on HTTPS / localhost).
 *
 * - Hashed Vite assets (/assets/*): cache-first (immutable content hashes).
 * - App shell pages & static reference files (reader.html, practice.html,
 *   pron.txt, phonograms): network-first with cache fallback so updates go
 *   live immediately when online and still boot offline on trips.
 * - Mutable book/event API routes (/api/* except /api/phonograms/*): never
 *   cached here — offline book storage and progress sync live in IndexedDB
 *   (src/lib/offline.ts) so they work on both HTTPS and plain LAN HTTP.
 */

const CACHE_NAME = "read-aloud-shell-v1";
const PRECACHE = [
  "./reader.html",
  "./practice.html",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./pron.txt",
  "./phonograms/index.json",
  "./phonograms/sounds.wav",
];
const OPTIONAL_PRECACHE = ["./api/phonograms/index.json", "./api/phonograms/sounds.wav"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        [...PRECACHE, ...OPTIONAL_PRECACHE].map((url) =>
          fetch(url, { cache: "no-cache" })
            .then((res) => (res.ok ? cache.put(url, res) : undefined))
            .catch(() => undefined),
        ),
      );
      await self.skipWaiting();
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "WARM_SHELL" && Array.isArray(event.data.urls)) {
    event.waitUntil(
      caches.open(CACHE_NAME).then((cache) =>
        Promise.all(
          event.data.urls.map((url) =>
            fetch(url)
              .then((res) => (res.ok ? cache.put(url, res) : undefined))
              .catch(() => undefined),
          ),
        ),
      ),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isPhonogramApi = url.pathname.startsWith("/api/phonograms/");
  if (url.pathname.startsWith("/api/") && !isPhonogramApi) return;

  // Immutable hashed Vite bundles & fonts: cache-first.
  if (url.pathname.includes("/assets/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  // App HTML, dictionaries, phonograms: network-first, fall back to cache offline.
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        const hit = (await cache.match(req)) || (req.mode === "navigate" ? await cache.match("./reader.html") : undefined);
        if (hit) return hit;
        throw new Error("Offline and not cached");
      }
    }),
  );
});
