// Service worker: păstrează interfața în cache ca aplicația să pornească instant.
// Cererile către Google (logare, Drive, Sheets, Gemini) nu sunt atinse.
const CACHE = 'bonuri-v3.1';
const SHELL = ['./', 'index.html', 'app.js', 'config.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'privacy.html'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request))
  );
});
