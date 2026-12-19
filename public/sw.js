self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept API, streaming SSE, media, or VNC routes.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/vnc")) return;
  // Network-only pass-through keeps UI fresh while satisfying PWA installability.
  event.respondWith(fetch(req));
});
