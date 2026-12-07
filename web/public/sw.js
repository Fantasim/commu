// Commu service worker: shows notifications and opens the right chat when one is tapped (PROTOCOL.md 9).
// A notification never shows a name or any text from a message: the push only says what happened.
const TEXT = {
  msg: { body: 'You have a new message.', tag: 'commu-msg' },
  call: { body: 'Someone is calling you. Open Commu to answer.', tag: 'commu-call', requireInteraction: true, vibrate: [400, 200, 400, 200, 400] },
  missed: { body: 'You missed a call.', tag: 'commu-missed' },
  chat: { body: 'Someone started a chat with you.', tag: 'commu-chat' },
  request: { body: 'Someone wants to chat with you.', tag: 'commu-request' },
  test: { body: 'Notifications work on this device.', tag: 'commu-test' }
};

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const t = TEXT[data.t] || TEXT.msg;
  const conv = typeof data.c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(data.c) ? data.c : '';
  // Every push must show a notification (Safari stops delivering pushes to sites that stay silent).
  event.waitUntil(self.registration.showNotification('Commu', {
    body: t.body, tag: t.tag, renotify: true, requireInteraction: !!t.requireInteraction,
    icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', vibrate: t.vibrate || [200], data: { conv }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const conv = (event.notification.data && event.notification.data.conv) || '';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (open) {
      await open.focus();
      if (conv) open.postMessage({ t: 'open', conv });
      return;
    }
    await self.clients.openWindow('/' + (conv ? '#conv=' + conv : ''));
  })());
});
