// Service worker for installing SBM Management as an app.
// It caches nothing on purpose: attendance, leave and pay must always be live,
// so every request goes straight to the network as if the worker were not there.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => { /* network only */ });
