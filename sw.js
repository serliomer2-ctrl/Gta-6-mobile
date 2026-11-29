// Vista Bay service worker: after the first online visit the whole game is stored on the device,
// so single player starts and runs without internet. Online mode and accounts still need a connection.
// Code files are fetched network-first (updates arrive as soon as the player is online again) with the
// stored copy as fallback; the big models and fonts are served from the store first.
const VERSION = 'vb-v1';
const CORE = [
  './', 'index.html', 'main.js', 'style.css', 'api-config.js', 'manifest.json', 'icon.svg',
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
const MODELS = ['car_concept', 'human_f', 'human_h', 'human_m'].map(f => 'assets/models/' + f + '.glb');
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Oswald:wght@500;700&family=Rajdhani:wght@500;700&display=swap';
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })));
    // Models and fonts are optional: a failure here must not stop the game from working offline.
    await Promise.allSettled(MODELS.map(u => c.add(new Request(u, { cache: 'reload' }))));
    await cacheFonts(c).catch(() => { });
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

async function networkFirst(req, key) {
  const c = await caches.open(VERSION);
  try {
    const r = await timeout(fetch(req), 4000);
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
    if (req.mode === 'navigate') { e.respondWith(networkFirst(req, new URL('index.html', self.registration.scope).href)); return; }
    if (u.pathname.endsWith('.glb')) { e.respondWith(cacheFirst(req)); return; }
    e.respondWith(networkFirst(req, req)); return;
  }
  if (FONT_HOSTS.includes(u.hostname)) e.respondWith(cacheFirst(req));
});

self.addEventListener('message', e => {
  if (e.data === 'vbStatus') caches.open(VERSION).then(c => c.match('index.html', { ignoreVary: true })).then(r => e.source && e.source.postMessage({ vbOffline: !!r }));
});
