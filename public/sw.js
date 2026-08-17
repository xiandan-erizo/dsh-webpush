// Service Worker for the dsh-webpush bridge. One SW, all platforms: iOS,
// Android, macOS, Windows — the Push API, Notifications API, and Service
// Worker are the cross-browser standard Web Push is built on. The server
// never branches on platform; neither does this file.

/** @type {string} */
const CACHE_NAME = 'dsh-webpush-v1'
/** @type {string[]} */
const PRECACHE = ['./', './index.html', './manifest.webmanifest']

// Install: precache the PWA shell. skipWaiting so a new SW activates promptly.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    await cache.addAll(PRECACHE).catch(() => {})
    await self.skipWaiting()
  })())
})

// Activate: clean old caches and claim clients so the SW controls the page
// immediately on first install (needed for the subscribe flow without reload).
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    await self.clients.claim()
  })())
})

// Push: render the server-sent payload as a system notification. The payload
// is the WebPushPayload the server JSON.stringify'd: { title, body, url?, reason?, tag? }.
self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { title: 'DSH', body: event.data ? event.data.text() : '' }
  }
  const title = data.title || 'DSH 通知'
  const options = {
    body: data.body || '',
    // `tag` coalesces: a new push with the same tag replaces the prior banner
    // instead of stacking — one "completed" line per session, refreshed in place.
    tag: data.tag || 'dsh',
    data: {
      url: data.url || './',
      reason: data.reason,
    },
    // `requireInteraction` keeps the banner until the user acts on it; ideal for
    // the "waiting-for-user" reason where the user must respond. iOS Web Apps
    // honor this; Android surfaces it as a persistent notification.
    requireInteraction: data.reason === 'waiting-for-user',
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

// notificationclick: open the deep-link URL in a window, focus if open, close
// the notification. iOS Home Screen Web Apps open in the same standalone app.
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin)
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of all) {
      const current = new URL(client.url)
      if (current.origin === target.origin && current.pathname === target.pathname && 'focus' in client) {
        return client.focus()
      }
    }
    if (self.clients.openWindow) {
      return self.clients.openWindow(target.href)
    }
  })())
})

// message: the page asks the SW to subscribe (page has the VAPID key + user
// gesture; SW does not). The page does the subscribe itself; this is a hook
// for future "subscribe on SW event" flows. Kept minimal for V1.
self.addEventListener('message', (event) => {
  if (event.data === 'dsh-webpush:skipWaiting') self.skipWaiting()
})
