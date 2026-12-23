self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Handle Web Share Target (POST /share-target) by staging payload in Cache Storage.
  if (req.method === "POST" && url.pathname === "/share-target") {
    event.respondWith((async () => {
      try {
        const formData = await req.formData();
        const title = String(formData.get("title") || "").trim();
        const text = String(formData.get("text") || "").trim();
        const sharedUrl = String(formData.get("url") || "").trim();
        const rawFiles = formData.getAll("media").filter((f) => f && typeof f === "object" && "arrayBuffer" in f);
        const cache = await caches.open("agy-share-cache-v1");
        const prevKeys = await cache.keys();
        await Promise.all(prevKeys.map((k) => cache.delete(k)));
        const filesMeta = [];
        for (let i = 0; i < rawFiles.length; i++) {
          const f = rawFiles[i];
          const key = `/_share_file/${i}`;
          await cache.put(key, new Response(f, {
            headers: { "Content-Type": f.type || "application/octet-stream" }
          }));
          filesMeta.push({
            key,
            name: f.name || `shared-${i + 1}`,
            type: f.type || "application/octet-stream",
            size: f.size || 0
          });
        }
        await cache.put("/_share_meta", new Response(JSON.stringify({
          title, text, url: sharedUrl, files: filesMeta, ts: Date.now()
        }), { headers: { "Content-Type": "application/json" } }));
      } catch (_) {}
      return Response.redirect("/?shared=1", 303);
    })());
    return;
  }

  if (req.method !== "GET") return;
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
