const BUILD = 'v3';
const CACHE = 'findscore-pages-shell-' + BUILD;
const scope = new URL(self.registration.scope);
const index = new URL('index.html', scope);
const code = new URL('import-' + BUILD + '.js', scope);
const manifest = new URL('manifest.json', scope);
const shell = [index.href, code.href, manifest.href];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const response = await fetch(index, {cache: 'reload'});
    if (!response.ok || !(await response.clone().text()).includes('data-deployment-version="' + BUILD + '"')) {
      throw new Error('The deployed shell does not match this worker version.');
    }
    const cache = await caches.open(CACHE);
    await cache.addAll([code, manifest].map(url => new Request(url, {cache: 'reload'})));
    await cache.put(index, response);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  const {request} = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const navigation = request.mode === 'navigate' && url.origin === scope.origin &&
    (url.pathname === scope.pathname || url.pathname === index.pathname);
  const key = navigation ? index.href : url.href;
  if (!shell.includes(key)) return;
  event.respondWith((async () => {
    const cached = await caches.match(key, {cacheName: CACHE});
    return cached || fetch(request);
  })());
});
