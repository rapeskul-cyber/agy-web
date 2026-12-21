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
  // Never intercept API, streaming SSE, media, VNC, or Terminal routes.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/vnc") || url.pathname.startsWith("/terminal")) return;
  // Network-only pass-through keeps UI fresh while satisfying PWA installability.
  event.respondWith(fetch(req));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.postMessage({ type: "agy-open-conv", convId: (event.notification.data && event.notification.data.convId) || "" });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
