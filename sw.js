// Lässt die App ohne Internet starten. Eigene Dateien kommen immer zuerst frisch aus dem Netz,
// damit neue Versionen sofort ankommen. Der Speicher springt nur ein, wenn das Netz fehlt oder hängt.
const APP = 'app-3';
const LIB = 'lib';       // Barcode-Bibliothek, Adressen enthalten die Version
const COVERS = 'covers'; // füllt die Seite selbst, siehe keepCover in index.html

self.addEventListener('install', e => {
  e.waitUntil(caches.open(APP).then(c => c.addAll(['./', 'literata.woff2', 'qr.mjs'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('app-') && k !== APP).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function fresh(request) {
  const cache = await caches.open(APP), key = request.mode === 'navigate' ? './' : request;
  const net = fetch(request.mode === 'navigate' ? new Request(request.url, { cache: 'no-cache' }) : request).then(r => {
    if (r.ok) cache.put(key, r.clone());
    return r;
  });
  net.catch(() => {});
  const old = await cache.match(key, { ignoreSearch: true });
  if (!old) return net;
  return Promise.race([net.catch(() => old), new Promise(ok => setTimeout(ok, 4000, old))]);
}
async function library(request) {
  const cache = await caches.open(LIB), old = await cache.match(request);
  if (old) return old;
  const r = await fetch(request);
  if (r.ok || r.type === 'opaque') cache.put(request, r.clone());
  return r;
}

self.addEventListener('fetch', e => {
  const { request } = e, url = new URL(request.url);
  if (request.method !== 'GET') return;
  if (url.origin === location.origin) return e.respondWith(fresh(request));
  if (/(^|\.)jsdelivr\.net$/.test(url.hostname)) return e.respondWith(library(request));
  if (request.destination === 'image') e.respondWith(caches.open(COVERS).then(c => c.match(request.url)).then(r => r || fetch(request)));
});
