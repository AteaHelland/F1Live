// Shows push notifications while the page is closed, and nothing else: no fetch handler and no cache,
// so the page always comes from the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data?.json() || {}; } catch {}
  const title = String(d.title || 'F1 Live');
  // The tag is the event's own id: the same happening can only be there once.
  e.waitUntil(self.registration.showNotification(title, {
    body: String(d.body || ''), tag: String(d.tag || d.id || title), icon: 'icon-192.png', badge: 'badge-96.png',
    timestamp: Number(d.t) || Date.now(), data: { url: './' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = open.find((c) => c.url.startsWith(self.registration.scope));
    if (page) return page.focus();
    return self.clients.openWindow(self.registration.scope);
  })());
});
