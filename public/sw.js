// Service worker: notifications and offline launch. When the mac is unreachable (phone away from home),
// the app still opens from cache and honestly says the mac isn't responding, instead of a Safari error.
const SHELL = 'shell-v8', FILES = ['/', '/app.js', '/render.js', '/err.js', '/i18n.js', '/icon.png', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).catch(() => {}));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

// Network first: at home the response is instant and always fresh; the cache is only a fallback.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const key = e.request.mode === 'navigate' ? '/' : url.pathname;
  e.respondWith(fetch(url.href, { cache: 'no-store' }).then(r => { // bypass the HTTP cache: after an update, the new version right away
    if (r.ok && FILES.includes(key)) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(key, copy)); }
    return r;
  }).catch(async () => (await caches.match(key)) || Response.error()));
});

// The text arrives in the push itself, encrypted with this phone's key.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || 'Herdr', { body: d.body || 'Агент ждёт тебя', tag: d.id || 'herdr', data: d.id || null }),
    d.badge != null && self.navigator.setAppBadge ? self.navigator.setAppBadge(d.badge).catch(() => {}) : null,
    // iOS has no silent push, so each new notification also tidies up: ones about agents that no longer wait
    // (answered on the Mac, read in the app) leave the lock screen
    Array.isArray(d.unread) && self.registration.getNotifications().then(ns => ns.forEach(n => { if (n.tag !== 'herdr' && !d.unread.includes(n.tag)) n.close(); })).catch(() => {}),
  ]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = e.notification.data, url = id ? '/#/a/' + encodeURIComponent(id) : '/';
  e.waitUntil((async () => {
    const [win] = await self.clients.matchAll({ type: 'window' });
    if (!win) return self.clients.openWindow(url);
    await win.focus();
    if (id) win.postMessage({ open: id });
  })());
});
