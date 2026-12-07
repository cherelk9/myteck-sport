const CACHE_NAME = "myteck-sport-shell-v2";
const APP_SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.svg", "/icons/icon-512.svg"];
async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  const response = await fetch("/");
  if (!response.ok) throw new Error("Unable to cache app shell");
  const html = await response.clone().text();
  await cache.put("/", response.clone());
  await cache.put("/index.html", new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  const assets = html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g);
  const paths = [...APP_SHELL, ...Array.from(assets, (match) => match[1])];
  await Promise.all(paths.map(async (path) => {
    try {
      const asset = await fetch(path);
      if (asset.ok) await cache.put(path, asset);
    } catch { /* an individual optional asset must not abort installation */ }
  }));
}
self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith("myteck-sport-shell-") && key !== CACHE_NAME).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).then((response) => {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
      return response;
    }).catch(() => caches.match("/index.html").then((cached) => cached || caches.match("/"))));
    return;
  }
  event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then((response) => {
    if (response.ok && response.type === "basic") {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
    }
    return response;
  })));
});

self.addEventListener("push", (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = {}; }
  const title = payload.title || "MYTECK SPORT";
  const options = {
    body: payload.body || "Une nouvelle actualité sportive est disponible.",
    icon: payload.icon || "/icons/icon-192.svg",
    badge: "/icons/icon-192.svg",
    tag: payload.tag || "myteck-sport-update",
    renotify: true,
    data: { url: payload.url || "/#scores" }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/#scores", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        await client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
