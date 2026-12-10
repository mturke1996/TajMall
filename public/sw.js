/**
 * Taj Mall service worker.
 *
 * Strategy:
 *   - Shell pages (SHELL_ROUTES only) → network-first, fall back to the last good copy
 *                                       (so the app shell still opens when offline).
 *   - Any other HTML page             → network-only (authenticated financial pages are never
 *                                       written to the cache); offline → cached /login.
 *   - Static assets                   → stale-while-revalidate, capped at MAX_ASSET_ENTRIES.
 *   - API + auth + portal             → network-only, never cached.
 *
 * Updates: a new worker waits until the page asks for it (postMessage({ type: 'SKIP_WAITING' }))
 * — see src/components/pwa/register-sw.tsx. Nothing is activated behind the user's back.
 *
 * Sign-out: postMessage({ type: 'CLEAR_USER_CACHE' }) deletes the cached shell pages so the
 * next person on a shared device never sees the previous user's dashboard offline.
 *
 * Versioned by SW_VERSION — bump to force a fresh cache.
 */

const SW_VERSION = 'tajmall-v5';
const SHELL_CACHE = `${SW_VERSION}-shell`;
const ASSETS_CACHE = `${SW_VERSION}-assets`;
const MAX_ASSET_ENTRIES = 200;

/** HTML routes that may be cached for offline use. Everything else is network-only. */
const SHELL_ROUTES = new Set(['/', '/login', '/dashboard']);

const PRECACHE = ['/login', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

// ── install / activate ────────────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Tolerate individual failures (e.g. during dev) instead of failing the install.
      await Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => undefined)));
    })(),
  );
  // No skipWaiting() here: the page decides when to switch (see 'message' below).
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !k.startsWith(`${SW_VERSION}-`)).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'CLEAR_USER_CACHE') {
    event.waitUntil(caches.delete(SHELL_CACHE));
  }
});

// ── fetch ─────────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API / auth / the tenant portal (its address is the credential) → never cache. Always network.
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/portal/') ||
    url.pathname.includes('/_next/data/') ||
    url.searchParams.has('_rsc')
  ) {
    return; // let the browser handle it normally
  }

  // Static assets → stale-while-revalidate
  if (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname.startsWith('/fonts/') ||
    /\.(png|jpg|jpeg|webp|svg|woff2?|ttf|ico)$/.test(url.pathname)
  ) {
    event.respondWith(staleWhileRevalidate(event, request));
    return;
  }

  // HTML / pages
  if (request.mode === 'navigate' || (request.headers.get('accept') || '').includes('text/html')) {
    event.respondWith(SHELL_ROUTES.has(url.pathname) ? networkFirst(request) : networkOnly(request));
  }
});

/** Only same-origin, final (non-redirected) 2xx responses are stored. */
function isCacheable(response) {
  return !!response && response.ok && !response.redirected && response.type === 'basic';
}

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  // Cache keys come back in insertion order: drop the oldest first.
  await Promise.all(keys.slice(0, Math.max(0, keys.length - maxEntries)).map((k) => cache.delete(k)));
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(ASSETS_CACHE);
  const cached = await cache.match(request);
  const fetched = fetch(request)
    .then(async (response) => {
      if (isCacheable(response)) {
        await cache.put(request, response.clone());
        await trimCache(ASSETS_CACHE, MAX_ASSET_ENTRIES);
      }
      return response;
    })
    .catch(() => cached || Response.error());
  if (cached) {
    event.waitUntil(fetched.then(() => undefined, () => undefined));
    return cached;
  }
  return fetched;
}

async function offlineFallback(cache) {
  return (await cache.match('/login')) || new Response('Offline', { status: 503, statusText: 'Offline' });
}

async function networkFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request);
    // Never cache a redirect (e.g. /dashboard → /login when signed out) under the shell URL.
    if (isCacheable(fresh)) await cache.put(request, fresh.clone());
    return fresh;
  } catch {
    return (await cache.match(request)) || offlineFallback(cache);
  }
}

async function networkOnly(request) {
  try {
    return await fetch(request);
  } catch {
    return offlineFallback(await caches.open(SHELL_CACHE));
  }
}
