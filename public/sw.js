const CACHE = 'g2tg-v7';
const SHELL = ['/', '/index.html', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then(res => {
      const c = res.clone();
      caches.open(CACHE).then(x => x.put('/index.html', c));
      return res;
    }).catch(() => caches.match('/index.html')));
    return;
  }
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
    const c = res.clone();
    caches.open(CACHE).then(x => x.put(e.request, c));
    return res;
  }).catch(() => null)));
});
const ping = () => self.clients.matchAll({ type: 'window' })
  .then(cs => cs.forEach(c => c.postMessage({ type: 'retry-queue' })));
self.addEventListener('periodicsync', e => { if (e.tag === 'g2tg-retry') e.waitUntil(ping()); });
self.addEventListener('sync', e => { if (e.tag === 'g2tg-retry') e.waitUntil(ping()); });
