const CACHE_NAME = 'campusstream-harmony-pwa-v1';

const SHELL_URLS = [
  '/harmony/',
  '/harmony/index.html',
  '/harmony/styles.css',
  '/harmony/harmony_app.js',
  '/harmony/harmony_input.js',
  '/harmony/harmony_pairing.js',
  '/harmony/harmony_ui.js',
  '/harmony/harmony_video_pipeline.js',
  '/harmony/fmp4_muxer.js',
  '/harmony/manifest.webmanifest',
  '/harmony/icon.svg',
  '/shared/protocol_browser.js',
  '/shared/stream_client.js',
  '/shared/ime_bridge.js',
  '/shared/audio_player.js',
  '/shared/pcm_worklet.js',
  '/shared/video_fallback.js',
  '/shared/annexb.js',
];

function isNeverCachedPath(pathname) {
  return (
    pathname.startsWith('/api/') ||
    pathname === '/ws' ||
    pathname.startsWith('/ws/') ||
    pathname === '/ca.crt' ||
    pathname === '/healthz' ||
    pathname === '/status' ||
    pathname.startsWith('/status/')
  );
}

function isCacheableStaticPath(pathname) {
  if (isNeverCachedPath(pathname)) return false;
  if (pathname === '/harmony/sw.js') return false;
  return pathname.startsWith('/harmony/') || pathname.startsWith('/shared/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('campusstream-harmony-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (isNeverCachedPath(url.pathname)) {
    return;
  }

  if (isCacheableStaticPath(url.pathname)) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});
