const APP_VERSION = '1.2.8';
const CACHE_NAME = 'sikarcis-shell-v14';
const PRECACHE_URLS = [
  './',
  './index.html',
  './dashboard.html',
  './css/style.css?v=1.2.8',
  './js/app.js?v=1.2.8',
  './js/firebase-config.js',
  './js/security-utils.js',
  './assets/app-icon.png',
  './assets/app-icon-192.png',
  './assets/logo-kab-malang.png',
  './assets/logo-dispora.png',
  './manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Hanya tangani aset origin aplikasi (kecuali APK), lewati API Firebase / CDN eksternal
  if (url.origin !== self.location.origin || url.pathname.endsWith('.apk')) {
    return;
  }

  // Konfigurasi runtime (.env) selalu prioritaskan jaringan agar tidak memakai env lama
  if (url.pathname.endsWith('/js/env.generated.js')) {
    event.respondWith(
      fetch(req, { cache: 'no-cache' }).catch(() => caches.match(req))
    );
    return;
  }

  // Stale-While-Revalidate: tampilkan instan dari cache saat refresh, lalu perbarui di latar belakang
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached =
        (await cache.match(req)) ||
        (await cache.match(req, { ignoreSearch: true }));

      const networkPromise = fetch(req)
        .then((networkRes) => {
          if (networkRes && networkRes.status === 200) {
            cache.put(req, networkRes.clone()).catch(() => {});
          }
          return networkRes;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const fresh = await networkPromise;
      return fresh || Response.error();
    })
  );
});
