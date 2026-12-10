import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HARMONY_DIR = path.join(REPO_ROOT, 'client-harmony');

describe('client-harmony static assets, PWA manifest, Service Worker, and guardrails', () => {
  it('contains all required Harmony PWA files and keeps harmony_app.js strictly under 600 lines', () => {
    const requiredFiles = [
      'index.html',
      'styles.css',
      'harmony_app.js',
      'harmony_pairing.js',
      'harmony_input.js',
      'harmony_ui.js',
      'harmony_video_pipeline.js',
      'fmp4_muxer.js',
      'manifest.webmanifest',
      'sw.js',
      'icon.svg',
    ];
    for (const rel of requiredFiles) {
      const full = path.join(HARMONY_DIR, rel);
      assert.equal(fs.existsSync(full), true, `Missing required file: client-harmony/${rel}`);
    }

    const appSource = fs.readFileSync(path.join(HARMONY_DIR, 'harmony_app.js'), 'utf8');
    const lineCount = appSource.split(/\r?\n/).length;
    assert.ok(lineCount < 600, `Expected client-harmony/harmony_app.js < 600 lines, got ${lineCount}`);
    assert.match(appSource, /navigator\.serviceWorker[\s\S]*?register\(\s*['"]\/harmony\/sw\.js['"]\s*,\s*\{\s*scope:\s*['"]\/harmony\/['"]\s*\}/);
    assert.match(appSource, /clientType:\s*['"]harmony['"]/);
    assert.match(appSource, /reportFrameRendered/);
  });

  it('manifest.webmanifest defines fullscreen landscape /harmony/ scope', () => {
    const raw = fs.readFileSync(path.join(HARMONY_DIR, 'manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw);
    assert.equal(manifest.start_url, '/harmony/');
    assert.equal(manifest.scope, '/harmony/');
    assert.equal(manifest.display, 'fullscreen');
    assert.equal(manifest.orientation, 'landscape');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 1);
    assert.equal(manifest.icons[0].src, '/harmony/icon.svg');
  });

  it('sw.js caches ONLY static /harmony/* and /shared/* and NEVER caches /api/, /ws, /ca.crt, /healthz, /status', async () => {
    const swSrc = fs.readFileSync(path.join(HARMONY_DIR, 'sw.js'), 'utf8');
    const listeners = new Map();
    const putCalls = [];
    const fakeCaches = {
      async open() {
        return {
          async addAll() {},
          async put(req) {
            putCalls.push(req.url);
          },
        };
      },
      async keys() {
        return ['campusstream-harmony-pwa-v0', 'campusstream-pwa-v1'];
      },
      async delete() {},
      async match() {
        return null;
      },
    };

    const sandbox = {
      URL,
      caches: fakeCaches,
      fetch: async () => ({
        ok: true,
        clone() {
          return { ok: true };
        },
      }),
      self: {
        location: { origin: 'https://192.168.10.2:48443' },
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        skipWaiting() {},
        clients: { claim() {} },
      },
    };
    vm.runInNewContext(swSrc, sandbox);
    const onFetch = listeners.get('fetch');
    assert.equal(typeof onFetch, 'function', 'sw.js must register a fetch listener');

    const neverCachedPaths = [
      '/api/status',
      '/api/pairing',
      '/api/files/upload',
      '/ws',
      '/ca.crt',
      '/healthz',
      '/status',
      '/mobile/index.html',
      '/harmony/sw.js',
    ];
    for (const p of neverCachedPaths) {
      let responded = false;
      onFetch({
        request: { method: 'GET', url: `https://192.168.10.2:48443${p}` },
        respondWith() {
          responded = true;
        },
      });
      assert.equal(responded, false, `SW must NOT intercept/cache ${p}`);
    }

    const cachedPaths = ['/harmony/', '/harmony/harmony_app.js', '/shared/stream_client.js'];
    for (const p of cachedPaths) {
      let responsePromise = null;
      onFetch({
        request: { method: 'GET', url: `https://192.168.10.2:48443${p}` },
        respondWith(prom) {
          responsePromise = prom;
        },
      });
      assert.ok(responsePromise, `SW should handle static asset ${p}`);
      await responsePromise;
    }
    assert.equal(putCalls.length, cachedPaths.length);
  });

  it('contains zero external URLs, zero public-IP/curl probes, and zero bare F9 local interception', () => {
    const files = fs.readdirSync(HARMONY_DIR);
    for (const name of files) {
      const full = path.join(HARMONY_DIR, name);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full, 'utf8');
      const stripped = content.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
      const urlMatches = stripped.match(/https?:\/\/[a-zA-Z0-9.-]+/g) || [];
      assert.deepEqual(urlMatches, [], `Unexpected external URL in client-harmony/${name}: ${urlMatches.join(', ')}`);
      assert.equal(/\b(ipify|icanhazip|ifconfig\.me|198\.18\.|curl\s)/i.test(stripped), false, `Disallowed probe in ${name}`);
    }

    const inputSrc = fs.readFileSync(path.join(HARMONY_DIR, 'harmony_input.js'), 'utf8');
    assert.equal(/ev\.code\s*===\s*['"]F9['"]/.test(inputSrc), false, 'harmony_input.js must not intercept bare F9');
  });
});
