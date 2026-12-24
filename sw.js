/* Service worker for games.denw.dev (scope "/").
 *
 * - Pages (navigations / HTML): network-first, so a new deploy shows on the next load.
 *   Falls back to the cached copy when offline or when the network stalls.
 *   Redirects (e.g. /starlit-dead-air -> /kpop-vs-demons/, /game -> /game/) are passed
 *   straight through to the browser and never cached.
 * - /api/* (requests, leaderboards, K-pop rooms) is never cached: the browser handles it directly.
 * - Same-origin scripts/styles (home.js, scores.js, ...): network-first. Images, icons, manifest: stale-while-revalidate.
 * - Versioned CDN libraries (cdn.jsdelivr.net) and Google Fonts files: cache-first, so games
 *   keep working offline after their first visit. Google Fonts CSS: stale-while-revalidate.
 *
 * Bump VERSION to drop old caches when this file's strategy changes. Content updates do not
 * need a bump: pages and scripts are fetched from the network first anyway.
 */
const VERSION = 'v1';
const PREFIX = 'games-';
const CORE = PREFIX + 'core-' + VERSION;      // pages and same-origin assets
const EXT = PREFIX + 'ext-' + VERSION;        // CDN libraries and fonts
const NAV_TIMEOUT = 4000;                     // ms before a slow page load falls back to cache

const PRECACHE = ['/', '/changelog.json', '/home.js', '/scores.js', '/manifest.webmanifest', '/favicon.png',
  '/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CORE);
    // Each entry is cached on its own so one failure does not abort the install.
    await Promise.all(PRECACHE.map((u) => cachePut(cache, u)));
    // Precache every game listed on the index page (its page and card screenshot).
    try {
      const res = await cache.match('/');
      if (res) {
        const html = await res.text();
        const urls = new Set();
        for (const m of html.matchAll(/(?:href|src)="(\/[a-z0-9-]+\/(?:screenshot\.webp)?)"/g)) urls.add(m[1]);
        await Promise.all([...urls].map((u) => cachePut(cache, u)));
      }
    } catch (e) { /* offline install or odd markup: runtime caching still works */ }
    await self.skipWaiting();
  })());
});

async function cachePut(cache, url) {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (res.ok && !res.redirected) await cache.put(url, res);
  } catch (e) { /* tolerate */ }
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([CORE, EXT]);
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && !keep.has(k)) await caches.delete(k);
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.enable(); } catch (e) {} }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                 // let the browser handle it
  const url = new URL(req.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  // The API (request box, leaderboards, rooms) and the admin page are never cached.
  if (url.origin === self.location.origin && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/requests-admin'))) return;

  if (req.mode === 'navigate') { event.respondWith(page(event)); return; }

  if (url.origin === self.location.origin) {
    if (url.pathname === '/sw.js') return;
    const d = req.destination;
    if (d === 'script' || d === 'style' || d === 'document' || d === 'iframe' || url.pathname.endsWith('.json')) event.respondWith(networkFirst(req, CORE));
    else event.respondWith(staleWhileRevalidate(req, CORE, event));
    return;
  }
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(req, EXT));
    return;
  }
  if (url.hostname === 'fonts.googleapis.com') {
    event.respondWith(staleWhileRevalidate(req, EXT, event));
  }
  // Anything else: default browser behaviour.
});

// Cacheable: a normal same-origin/CORS 200, or an opaque response from the versioned CDN /
// font hosts (plain <script src> and <link> stylesheet requests are no-cors, so opaque).
function cacheable(res, req) {
  if (!res) return false;
  if (res.type === 'opaqueredirect' || res.redirected) return false;
  if (res.type === 'opaque') return req.mode === 'no-cors' && /^(cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(new URL(req.url).hostname);
  return res.ok;
}

async function page(event) {
  const req = event.request;
  const cache = await caches.open(CORE);
  const network = (async () => {
    const res = (await event.preloadResponse) || (await fetch(req));
    // Redirect responses (opaqueredirect) go straight back so the browser follows them.
    if (res.ok && res.type === 'basic' && !res.redirected) {
      const copy = res.clone();
      event.waitUntil(cache.put(stripQuery(req.url), copy).catch(() => {}));
    }
    return res;
  })();
  event.waitUntil(network.then(() => {}, () => {}));
  const cached = () => matchPage(cache, req.url);
  try {
    // Race the network against a timeout, but only fall back if a cached copy exists.
    const timeout = new Promise((resolve) => setTimeout(async () => resolve(await cached()), NAV_TIMEOUT));
    const winner = await Promise.race([network, timeout]);
    return winner || await network;
  } catch (e) {
    const hit = await cached();
    if (hit) return hit;
    const home = await cache.match('/');
    if (home) return home;
    return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Offline</title>' +
      '<body style="background:#14121c;color:#f2effa;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0">' +
      '<p>You are offline. <a style="color:#ffc83d" href="/">Back to games</a></p>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

function stripQuery(u) { const x = new URL(u); x.search = ''; x.hash = ''; return x.href; }

async function matchPage(cache, u) {
  const x = new URL(stripQuery(u));
  let hit = await cache.match(x.href);
  if (!hit && !x.pathname.endsWith('/') && !/\.[a-z0-9]+$/i.test(x.pathname)) {
    x.pathname += '/';                               // /game -> /game/ (the server adds the slash)
    hit = await cache.match(x.href);
  }
  if (!hit && x.pathname.endsWith('/index.html')) { x.pathname = x.pathname.slice(0, -10); hit = await cache.match(x.href); }
  return hit;
}

async function networkFirst(req, name) {
  const cache = await caches.open(name);
  try {
    const res = await fetch(req);
    if (cacheable(res, req)) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw e;
  }
}

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (cacheable(res, req)) cache.put(req, res.clone()).catch(() => {});
  return res;
}

async function staleWhileRevalidate(req, name, event) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  const update = fetch(req).then((res) => {
    if (cacheable(res, req)) return cache.put(req, res.clone()).then(() => res, () => res);
    return res;
  });
  if (hit) { event.waitUntil(update.then(() => {}, () => {})); return hit; }
  return update;
}
