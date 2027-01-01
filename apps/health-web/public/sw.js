const shell = [
  '/personal-dashboard',
  '/personal-compose.css',
  '/personal-dashboard.css',
  '/personal-chat-chart.css',
  '/email-deck.css',
  '/email-deck.js',
  '/tracker-demo.css',
  '/manifest.json',
  '/favicon.svg',
  '/apple-touch-icon.svg',
  '/mobile-offline-queue.js',
  '/figures/genderless-mannequin-3d.jpg'
];

globalThis.addEventListener('install', event => {
  event.waitUntil(globalThis.caches.open('life-os-shell').then(cache => cache.addAll(shell)));
});

globalThis.addEventListener('activate', event => {
  event.waitUntil(globalThis.caches.delete('life-os-queue'));
});

globalThis.addEventListener('fetch', event => {
  const url = new globalThis.URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  event.respondWith(
    fetch(event.request).catch(() => globalThis.caches.match(event.request, { ignoreSearch: true }))
  );
});
