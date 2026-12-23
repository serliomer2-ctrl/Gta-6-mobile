// Vista Bay service worker: after the first online visit the whole game is stored on the device,
// so single player starts and runs without internet. Online mode and accounts still need a connection.
// Code files are fetched network-first (updates arrive as soon as the player is online again) with the
// stored copy as fallback; the big models and the self-hosted fonts are served from the store first.
const VERSION = 'vb-v26';
const CORE = [
  './', 'index.html', 'i18n.js', 'main.js', 'portraits.js', 'style.css', 'assets/fonts.css', 'api-config.js', 'manifest.json', 'icon.svg',
  'lib/peerjs.min.js',
  'lib/three/build/three.module.js',
  'lib/three/examples/jsm/geometries/RoundedBoxGeometry.js',
  'lib/three/examples/jsm/loaders/GLTFLoader.js',
  'lib/three/examples/jsm/math/SimplexNoise.js',
  'lib/three/examples/jsm/objects/Sky.js',
  'lib/three/examples/jsm/postprocessing/EffectComposer.js',
  'lib/three/examples/jsm/postprocessing/GTAOPass.js',
  'lib/three/examples/jsm/postprocessing/MaskPass.js',
  'lib/three/examples/jsm/postprocessing/OutputPass.js',
  'lib/three/examples/jsm/postprocessing/Pass.js',
  'lib/three/examples/jsm/postprocessing/RenderPass.js',
  'lib/three/examples/jsm/postprocessing/ShaderPass.js',
  'lib/three/examples/jsm/postprocessing/UnrealBloomPass.js',
  'lib/three/examples/jsm/shaders/CopyShader.js',
  'lib/three/examples/jsm/shaders/FXAAShader.js',
  'lib/three/examples/jsm/shaders/GTAOShader.js',
  'lib/three/examples/jsm/shaders/LuminosityHighPassShader.js',
  'lib/three/examples/jsm/shaders/OutputShader.js',
  'lib/three/examples/jsm/shaders/PoissonDenoiseShader.js',
  'lib/three/examples/jsm/utils/BufferGeometryUtils.js',
  'lib/three/examples/jsm/utils/SkeletonUtils.js',
];
const MODELS = ['car_concept', 'human_f', 'human_h', 'human_m'].map(f => 'assets/models/' + f + '.glb')
  .concat(["115b6f1586.woff2", "1670aed735.woff2", "177ac96936.woff2", "294f052569.woff2", "2a99d0cb19.woff2", "3b39fc8770.woff2", "407e25cd01.woff2", "44d54ff735.woff2", "473c2f14e9.woff2", "4f410bc2e9.woff2", "54f2bdc054.woff2", "5c847c7130.woff2", "6ce81ffe32.woff2", "70d272f3c4.woff2", "832b1554b7.woff2", "85731a3901.woff2", "86e6b5ad80.woff2", "9d1faaee81.woff2", "a1afdb90a1.woff2", "ae0e38ac96.woff2", "bc6abaf914.woff2", "c32eaf3e80.woff2", "d78474ff09.woff2", "eb45104f51.woff2", "f97cf485cd.woff2", "fd1d4b5b53.woff2", "fe23355527.woff2"].map(f => 'assets/fonts/' + f));
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Oswald:wght@500;700&family=Rajdhani:wght@500;700&display=swap';
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })));
    // Models and fonts are optional: a failure here must not stop the game from working offline.
    await Promise.allSettled(MODELS.map(u => c.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

async function cacheFonts(c) {
  const r = await fetch(FONT_CSS, { mode: 'cors' }); if (!r.ok) return;
  await c.put(FONT_CSS, r.clone());
  const urls = [...(await r.text()).matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)].map(m => m[1]);
  await Promise.allSettled(urls.map(u => fetch(u, { mode: 'cors' }).then(f => f.ok && c.put(u, f))));
}

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('vb-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
    for (const cl of await self.clients.matchAll()) cl.postMessage({ vbOffline: true });
  })());
});

const timeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);

async function networkFirst(req, key, ms) {
  const c = await caches.open(VERSION);
  try {
    // revalidate with the server (no stale HTTP-cache copies) and give big code files time to download on mobile data;
    // when the device is really offline fetch fails at once and the stored copy is used
    const fresh = req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(new Request(req, { cache: 'no-cache' }));
    const r = await timeout(fresh, ms || 25000);
    if (r.ok) c.put(key, r.clone());
    return r;
  } catch (e) {
    const hit = await c.match(key, { ignoreSearch: true, ignoreVary: true });
    if (hit) return hit;
    throw e;
  }
}

async function cacheFirst(req) {
  const c = await caches.open(VERSION);
  const hit = await c.match(req, { ignoreSearch: true, ignoreVary: true });
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok || r.type === 'opaque') c.put(req, r.clone());
  return r;
}

self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    if (u.pathname.includes('/api/') || u.pathname.endsWith('.zip')) return;           // accounts and downloads stay online-only
    if (req.mode === 'navigate') { e.respondWith(networkFirst(req, new URL('index.html', self.registration.scope).href, 8000)); return; }
    if (u.pathname.endsWith('.glb') || u.pathname.endsWith('.woff2')) { e.respondWith(cacheFirst(req)); return; }
    e.respondWith(networkFirst(req, req)); return;
  }
  if (FONT_HOSTS.includes(u.hostname)) e.respondWith(cacheFirst(req));
});

self.addEventListener('message', e => {
  if (e.data === 'vbStatus') caches.open(VERSION).then(c => c.match('index.html', { ignoreVary: true })).then(r => e.source && e.source.postMessage({ vbOffline: !!r }));
});
