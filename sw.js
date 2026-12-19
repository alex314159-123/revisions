// Réseau d'abord : chaque mise à jour publiée sur GitHub apparaît dès la prochaine ouverture.
// Sans connexion, on répond depuis le cache (l'appli marche hors ligne).
const CACHE = 'revisions-v3';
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
  const local = new URL(r.url).origin === location.origin;
  e.respondWith(caches.open(CACHE).then(c =>
    fetch(r, local ? { cache: 'no-cache' } : undefined)
      .then(res => { if (res.status === 200 || res.type === 'opaque') c.put(r, res.clone()).catch(() => {}); return res; })
      .catch(async () => (await c.match(r, { ignoreSearch: true })) || Response.error())));
});
