// MaxTune push service worker.
// Receives download-completion pushes even while every tab is closed, shows a
// notification, and focuses/opens the app when the user taps it. The actual
// file delivery then happens through the normal in-page flow — browsers do not
// allow service workers to write files to disk silently, by design.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch {}
    const title = data.title || 'Download ready';
    const body = data.body || 'Your music is ready to download.';
    event.waitUntil(
        self.registration.showNotification(title, {
            body,
            icon: data.icon || '/icons/maxtune-192.png',
            badge: data.badge || '/icons/maxtune-192.png',
            tag: data.tag || 'maxtune-download',
            renotify: false,
            data: { url: data.url || '/' }
        })
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = event.notification?.data?.url || '/';
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
            // Focus an existing MaxTune tab if one is open — the page's job
            // pollers pick the completed download up either way.
            for (const client of clients) {
                if ('focus' in client) {
                    client.navigate?.(target);
                    return client.focus();
                }
            }
            return self.clients.openWindow(target);
        })
    );
});
