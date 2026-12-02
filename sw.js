// Service worker (docs/13 §2). Precaches the app shell listed in build-info.json. It never caches product packages or audio:
// the app fetches, verifies and stores those itself. Offline behaviour of this worker is verified in a desktop browser only;
// real-device airplane-mode testing is still required (GATE-002).
const PREFIX = 'ev-shell-';
let VERSION = 'dev';

async function info() {
  const r = await fetch('build-info.json', { cache: 'no-store' });
  if (!r.ok) throw new Error('no build-info');
  return r.json();
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const i = await info();
    VERSION = i.version;
    const cache = await caches.open(PREFIX + i.version);
    await cache.addAll(i.files.map((f) => new Request(f, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const i = await info().catch(() => ({ version: VERSION }));
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== PREFIX + i.version) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'SKIP_WAITING') self.skipWaiting(); });

function withTimeout(p, ms) { return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); }); }); }

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.includes('/data/packages/') || url.pathname.includes('/audio/')) return; // handled by the app, never by the worker
  if (url.pathname.endsWith('/data/index.json')) { // stale-while-revalidate; the app verifies and stores the result itself
    event.respondWith((async () => {
      const cache = await caches.open(PREFIX + 'data');
      const hit = await cache.match(req);
      const net = fetch(req).then((r) => { if (r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || new Response('{}', { status: 503 });
    })());
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try { return await withTimeout(fetch(req), 3000); } catch {
        for (const k of await caches.keys()) { if (!k.startsWith(PREFIX)) continue; const m = await (await caches.open(k)).match('index.html'); if (m) return m; }
        return new Response('offline', { status: 503 });
      }
    })());
    return;
  }
  event.respondWith((async () => {
    for (const k of await caches.keys()) { if (!k.startsWith(PREFIX)) continue; const m = await (await caches.open(k)).match(req); if (m) return m; }
    return fetch(req);
  })());
});
