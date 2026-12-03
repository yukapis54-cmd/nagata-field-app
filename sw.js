'use strict';
const CACHE = 'floor-photo-logger-shell-v4';
const FILES = [
  './', './index.html', './style.css', './app.js', './photolog.js', './manifest.webmanifest',
  './ocr.js', './vendor/tesseract/tesseract.min.js', './vendor/tesseract/worker.min.js',
  './vendor/tesseract/tesseract-core-lstm.wasm.js',
  './vendor/tesseract/lang/jpn.traineddata.gz', './vendor/tesseract/lang/eng.traineddata.gz',
  './vendor/xlsx/xlsx.full.min.js', './vendor/jszip.min.js', './icons/apple-touch-icon.png', './icons/icon-192.png', './icons/icon-512.png'
];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith('floor-photo-logger-shell-') && key !== CACHE)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  const url = new URL(event.request.url);
  const scope = new URL(self.registration.scope);
  const path = './' + url.pathname.slice(scope.pathname.length);
  if (!FILES.includes(path)) return;
  event.respondWith(caches.open(CACHE).then(async cache =>
    (await cache.match(new URL(path, scope).href)) ?? Response.error()));
});
