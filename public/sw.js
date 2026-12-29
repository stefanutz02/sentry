const CACHE = 'sentry-__VERSION__';
const SHELL = [
  '/', '/style.css', '/manifest.webmanifest',
  '/js/app.js', '/js/api.js', '/js/device.js', '/js/hold.js', '/js/locator.js', '/js/siren.js',
  '/icons/logo.svg', '/sounds/siren.mp3',
  '/fonts/barlow-latin-500-normal.woff2', '/fonts/barlow-latin-700-normal.woff2', '/fonts/barlow-latin-800-normal.woff2',
];
const isIOS = /iPhone|iPad|iPod|Macintosh.*Safari(?!.*Chrome)/.test(navigator.userAgent);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// The app has to open with no signal, too: use the network when it answers
// within 3 seconds, the stored copy otherwise.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api') || request.headers.has('range')) return;
  event.respondWith((async () => {
    const stored = await caches.match(request.mode === 'navigate' ? '/' : request, { cacheName: CACHE });
    if (!stored) return fetch(request);
    try {
      const fresh = await fetch(request, { signal: AbortSignal.timeout(3000) });
      return fresh.ok ? fresh : stored;
    } catch {
      return stored;
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch { /* still show something below */ }
  const n = data.notification ?? { title: 'Sentry alert', body: 'Tap to open.', navigate: '/' };
  const urgent = data.kind !== 'safe';
  const options = {
    body: n.body,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: n.navigate },
    requireInteraction: data.kind === 'sos',
    vibrate: urgent ? [100, 100, 100, 100, 100, 300, 400, 100, 400, 100, 400, 300, 100, 100, 100, 100, 100] : [200],
    timestamp: Date.now(),
    // The same tag replaces the last notification, and renotify makes it sound
    // again. iOS replaces silently, so there every repeat is its own.
    ...(!isIOS && { tag: data.alertId ?? data.kind ?? 'sentry', renotify: true }),
  };
  event.waitUntil(Promise.all([
    self.registration.showNotification(n.title, options),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => list.forEach((c) => c.postMessage({ type: 'refresh' }))),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? '/', location.origin).href;
  event.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!client) return self.clients.openWindow(url);
    client.postMessage({ type: 'open', path: new URL(url).pathname });
    return client.focus();
  })());
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const options = event.oldSubscription?.options;
    const sub = event.newSubscription ?? (options && await self.registration.pushManager.subscribe(options));
    if (sub) {
      await fetch('/api/devices', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Sentry': '1' },
        body: JSON.stringify({ subscription: sub }),
      });
    }
  })());
});
