/* Dominó Clássico — cache offline da versão web/PWA. */
const CACHE = 'domino-classico-v26';
const ARQUIVOS = [
  '.',
  'index.html',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ARQUIVOS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((chaves) => Promise.all(chaves.filter((c) => c !== CACHE).map((c) => caches.delete(c))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((emCache) => {
      const rede = fetch(event.request)
        .then((resposta) => {
          if (resposta && resposta.ok && new URL(event.request.url).origin === self.location.origin) {
            const copia = resposta.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copia));
          }
          return resposta;
        })
        .catch(() => emCache);
      return emCache || rede;
    })
  );
});
