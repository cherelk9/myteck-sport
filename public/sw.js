const CACHE_NAME = "myteck-sport-shell-v6";
const APP_SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/myteck-sport-emblem.svg", "/icons/icon-192.svg", "/icons/icon-512.svg", "/icons/myteck-sport-emblem.svg"];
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
  try { payload = event.data ? event.data.json() : {}; } catch { payload = { title: "MYTECK SPORT", body: event.data ? event.data.text() : "Nouvel événement sportif." }; }
  event.waitUntil(self.registration.showNotification(payload.title || "MYTECK SPORT", {
    body: payload.body || "Un nouvel événement sportif est disponible.",
    icon: payload.icon || "/icons/myteck-sport-emblem.svg",
    badge: payload.badge || "/icons/myteck-sport-emblem.svg",
    tag: payload.tag || "myteck-sport-event",
    data: { url: payload.url || "/#scores" },
    vibrate: [120, 60, 120]
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/#scores", self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    const existing = clients.find((client) => "focus" in client);
    if (existing) { existing.navigate(target); return existing.focus(); }
    return self.clients.openWindow(target);
  }));
});
