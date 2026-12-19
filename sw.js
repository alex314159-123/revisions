// Hors ligne : on répond depuis le cache, et on met à jour le cache en arrière-plan.
// Exception : le contenu (data/) est lu sur le réseau d'abord, pour que les nouveaux chapitres apparaissent tout de suite.
const CACHE = 'revisions-v2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'data/index.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  if (new URL(r.url).pathname.includes('/data/')) {
    e.respondWith(caches.open(CACHE).then(c =>
      fetch(r, { cache: 'no-cache' })
        .then(res => { if (res.ok) c.put(r, res.clone()); return res; })
        .catch(() => c.match(r, { ignoreSearch: true }))));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(r, { ignoreSearch: true });
    const net = fetch(r).then(res => {
      if (res.ok || res.type === 'opaque') c.put(r, res.clone());
      return res;
    }).catch(() => hit);
    e.waitUntil(net.catch(() => {}));
    return hit || net;
  }));
});
