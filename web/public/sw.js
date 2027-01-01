// Reading Graph service worker (hand written).
// App shell: stale-while-revalidate. /api: network first, cached copy when offline. PDFs: network first, cached after opening.
const SHELL = 'kg-shell-v2';
const API = 'kg-api-v2';
const PDF = 'kg-pdf-v2';
const KEEP = [SHELL, API, PDF];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'])).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok && res.status === 200) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req);
  const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
  return hit || net;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (req.headers.has('range')) return; // let range requests go straight to the network
  if (/^\/api\/items\/\d+\/pdf$/.test(url.pathname)) return void e.respondWith(networkFirst(req, PDF));
  if (url.pathname.startsWith('/api/')) return void e.respondWith(networkFirst(req, API));
  if (req.mode === 'navigate') return void e.respondWith(networkFirst(new Request('/'), SHELL));
  e.respondWith(staleWhileRevalidate(req));
});
