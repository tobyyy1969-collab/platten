// Service Worker: App-Gerüst und Cover zwischenspeichern.
// Musik wird nicht zwischengespeichert (das kommt mit dem Offline-Download).
const SHELL = 'bb-shell-v65';
const COVERS = 'bb-covers-v2';
const SHELL_FILES = ['/', '/css/app.css', '/css/stats.css', '/css/party.css', '/js/app.js', '/js/lib.js', '/js/player.js', '/js/spotify.js', '/js/tidal.js', '/js/importer.js', '/js/credits.js', '/js/listen.js', '/js/stats.js', '/js/neu.js', '/js/verbindungen.js', '/js/party.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/logo-96.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, COVERS].includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/cover/')) {
    // Cover: erst Zwischenspeicher, sonst Netz
    e.respondWith(caches.open(COVERS).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) {
        c.put(e.request, res.clone()).catch(() => {}); // Speicher voll: dann eben ohne
        // Frühere Bilder desselben Albums in dieser Größe wegwerfen
        const size = url.searchParams.get('s');
        e.waitUntil(c.keys(e.request, { ignoreSearch: true }).then((old) => Promise.all(old
          .filter((q) => q.url !== e.request.url && new URL(q.url).searchParams.get('s') === size).map((q) => c.delete(q)))).catch(() => {}));
      }
      return res;
    }));
    return;
  }
  if (url.pathname.startsWith('/api/')) return;
  // App-Gerüst: erst Netz (damit Updates sofort ankommen), sonst Zwischenspeicher
  // Browser-Zwischenspeicher umgehen (nur nachfragen, ob sich etwas geändert hat), sonst kommen alte Dateien
  const net = (e.request.mode === 'navigate' ? fetch(e.request) : fetch(e.request, { cache: 'no-cache' })).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)).catch(() => {}); }
    return res;
  });
  const saved = () => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('/') : undefined));
  // Antwortet der Server 6 Sekunden lang nicht (z. B. NordVPN dazwischen), die gespeicherte App zeigen statt endlos zu warten
  const late = new Promise((ok) => setTimeout(ok, 6000)).then(saved).then((r) => r || net);
  e.respondWith(Promise.race([net, late]).catch(() => saved().then((r) => r || Response.error())));
});
