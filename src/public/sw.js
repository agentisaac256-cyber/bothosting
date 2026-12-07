// Deliberately modest scope: this app is an authenticated, session-based
// dashboard, not a content site, so there's no attempt at full offline
// support here (an offline visitor would just see the browser's own
// "no connection" page for HTML/API requests — that's the right call
// for pages that need a live session and a live DB either way).
//
// What this DOES do:
//  1. Makes the site installable (a manifest + a registered service
//     worker is the platform requirement for "Add to Home Screen" /
//     the browser's own install prompt).
//  2. Speeds up repeat loads of static assets (css/js/images/fonts)
//     with a stale-while-revalidate cache: serve the cached copy
//     instantly if there is one, and refresh it in the background for
//     next time — so a CSS/JS update you ship is never stuck cached
//     forever, but repeat visits still feel instant.
//
// Bump CACHE_NAME whenever you want to force every client to drop old
// cached assets on next load (rarely needed given the revalidation
// above, but useful right after a big visual change like this one).
const CACHE_NAME = 'jex-platform-static-v1';

const STATIC_PATTERNS = [/^\/css\//, /^\/js\//, /^\/images\//, /\.(?:png|jpg|jpeg|svg|ico|webmanifest)$/];

function isStaticAsset(pathname) {
  return STATIC_PATTERNS.some((re) => re.test(pathname));
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Only ever touch same-origin GETs for static assets — every page
  // load, form POST, and /api/* call goes straight to the network
  // exactly as if this service worker weren't here at all.
  if (request.method !== 'GET' || url.origin !== self.location.origin || !isStaticAsset(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
