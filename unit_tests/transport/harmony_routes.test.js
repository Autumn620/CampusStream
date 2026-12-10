import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { pickRootClientPrefix } from '../../transport/http_routes.js';

function httpsRawGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: reqPath,
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: buf.toString('utf8'),
            json,
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('transport/http_routes /harmony mount & pickRootClientPrefix', () => {
  it('pickRootClientPrefix routes HarmonyOS/OpenHarmony/ArkWeb UAs, respects ?client= overrides, and checks mounts', () => {
    const allMounts = [
      { prefix: '/shared' },
      { prefix: '/mobile' },
      { prefix: '/win' },
      { prefix: '/harmony' },
    ];

    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (OpenHarmony 5.0) AppleWebKit/537.36 ArkWeb/4.1.6.1 Mobile Safari/537.36',
        mounts: allMounts,
      }),
      '/harmony'
    );
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (Linux; HarmonyOS 5.1; MatePad) AppleWebKit/537.36 HuaweiBrowser/15.0',
        mounts: allMounts,
      }),
      '/harmony'
    );
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/125.0.0.0 Mobile Safari/537.36',
        mounts: allMounts,
      }),
      '/mobile'
    );

    // Explicit ?client= overrides UA sniffing when mounted
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (OpenHarmony 5.0) ArkWeb/4.1',
        clientParam: 'mobile',
        mounts: allMounts,
      }),
      '/mobile'
    );
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (OpenHarmony 5.0) ArkWeb/4.1',
        clientParam: 'win',
        mounts: allMounts,
      }),
      '/win'
    );
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0',
        clientParam: 'harmony',
        mounts: allMounts,
      }),
      '/harmony'
    );

    // Falls back gracefully when requested mount is absent
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (OpenHarmony 5.0) ArkWeb/4.1',
        mounts: [{ prefix: '/mobile' }, { prefix: '/win' }],
      }),
      '/mobile'
    );
    assert.equal(
      pickRootClientPrefix({
        ua: 'Mozilla/5.0 (Windows NT 10.0)',
        clientParam: 'harmony',
        mounts: [{ prefix: '/mobile/' }],
      }),
      '/mobile'
    );
    assert.equal(pickRootClientPrefix({ ua: 'HarmonyOS', mounts: [] }), null);
  });

  it('serves /harmony assets with proper MIME/SW headers, blocks path traversal (403), and redirects HarmonyOS / -> /harmony/', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crdp-harmony-routes-'));
    const certDir = path.join(tmpDir, 'certs');
    const staticRoot = path.join(tmpDir, 'static-root');
    const harmonyDir = path.join(staticRoot, 'client-harmony');
    const mobileDir = path.join(staticRoot, 'client-mobile');
    const winDir = path.join(staticRoot, 'client-win');
    const sharedDir = path.join(staticRoot, 'client-shared');
    const outsideDir = path.join(tmpDir, 'outside');

    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(harmonyDir, { recursive: true });
    fs.mkdirSync(mobileDir, { recursive: true });
    fs.mkdirSync(winDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(harmonyDir, 'index.html'), '<!doctype html><title>HARMONY_OK</title>', 'utf8');
    fs.writeFileSync(
      path.join(harmonyDir, 'manifest.webmanifest'),
      JSON.stringify({ name: 'CampusStream Harmony', start_url: '/harmony/', scope: '/harmony/' }),
      'utf8'
    );
    fs.writeFileSync(path.join(harmonyDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    fs.writeFileSync(path.join(harmonyDir, 'sw.js'), 'self.addEventListener("fetch", () => {});', 'utf8');
    fs.writeFileSync(path.join(harmonyDir, '.secret'), 'HIDDEN_DOTFILE', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'OUTSIDE_SECRET', 'utf8');
    fs.symlinkSync(
      outsideDir,
      path.join(harmonyDir, 'escape_dir'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    fs.writeFileSync(path.join(mobileDir, 'index.html'), '<!doctype html><title>MOBILE_OK</title>', 'utf8');
    fs.writeFileSync(path.join(mobileDir, 'sw.js'), '// mobile sw', 'utf8');
    fs.writeFileSync(path.join(winDir, 'index.html'), '<!doctype html><title>WIN_OK</title>', 'utf8');

    const daemon = createHostDaemon({
      bindHost: '127.0.0.1',
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '246810',
      allowUnattendedFixedPin: true,
      certDir,
      defaultStaticRoot: staticRoot,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      requireAgent: false,
    });

    try {
      const info = await daemon.start();
      const port = info.httpsPort;

      // 1. /harmony static assets, MIME types, and SW headers
      const htmlRes = await httpsRawGet(port, '/harmony/');
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers['content-type'], /^text\/html/);
      assert.equal(htmlRes.headers['cache-control'], 'no-cache');
      assert.match(htmlRes.text, /HARMONY_OK/);

      const noSlashRes = await httpsRawGet(port, '/harmony');
      assert.equal(noSlashRes.status, 302);
      assert.equal(noSlashRes.headers.location, '/harmony/');
      assert.equal(noSlashRes.headers['cache-control'], 'no-store');

      const noSlashQueryRes = await httpsRawGet(port, '/harmony?foo=bar&v=2');
      assert.equal(noSlashQueryRes.status, 302);
      assert.equal(noSlashQueryRes.headers.location, '/harmony/?foo=bar&v=2');
      assert.equal(noSlashQueryRes.headers['cache-control'], 'no-store');

      const manifestRes = await httpsRawGet(port, '/harmony/manifest.webmanifest');
      assert.equal(manifestRes.status, 200);
      assert.match(manifestRes.headers['content-type'], /^application\/manifest\+json/);

      const svgRes = await httpsRawGet(port, '/harmony/icon.svg');
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers['content-type'], 'image/svg+xml');

      const harmonySwRes = await httpsRawGet(port, '/harmony/sw.js');
      assert.equal(harmonySwRes.status, 200);
      assert.equal(harmonySwRes.headers['cache-control'], 'no-cache');
      assert.equal(harmonySwRes.headers['service-worker-allowed'], '/harmony/');

      // Existing /mobile/ and /win/ behavior remains intact
      const mobileSwRes = await httpsRawGet(port, '/mobile/sw.js');
      assert.equal(mobileSwRes.status, 200);
      assert.equal(mobileSwRes.headers['cache-control'], 'no-cache');
      assert.equal(mobileSwRes.headers['service-worker-allowed'], '/');

      const winRes = await httpsRawGet(port, '/win/');
      assert.equal(winRes.status, 200);
      assert.match(winRes.text, /WIN_OK/);

      // 2. Path traversal & symlink containment on /harmony -> 403 ERR_FORBIDDEN_PATH
      for (const badPath of [
        '/harmony/../outside/outside.txt',
        '/harmony/%2e%2e/outside/outside.txt',
        '/harmony/%5c.secret',
        '/harmony/.secret',
        '/harmony/escape_dir/outside.txt',
      ]) {
        const res = await httpsRawGet(port, badPath);
        assert.equal(res.status, 403, `Expected 403 for ${badPath}, got ${res.status}`);
        assert.equal(res.json?.error, 'ERR_FORBIDDEN_PATH');
      }

      // 3. Root / routing via pickRootClientPrefix
      const harmonyRoot = await httpsRawGet(port, '/', {
        'User-Agent': 'Mozilla/5.0 (OpenHarmony 5.0; MatePad) AppleWebKit/537.36 ArkWeb/4.1.6.1',
      });
      assert.equal(harmonyRoot.status, 302);
      assert.equal(harmonyRoot.headers.location, '/harmony/');

      const harmonyQueryRoot = await httpsRawGet(port, '/?client=harmony', {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0',
      });
      assert.equal(harmonyQueryRoot.status, 302);
      assert.equal(harmonyQueryRoot.headers.location, '/harmony/');

      const defaultRoot = await httpsRawGet(port, '/', {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0',
      });
      assert.equal(defaultRoot.status, 200);
      assert.match(defaultRoot.text, /MOBILE_OK/);

      const mobileOverride = await httpsRawGet(port, '/?client=mobile', {
        'User-Agent': 'Mozilla/5.0 (Linux; HarmonyOS 5.0) ArkWeb/4.1',
      });
      assert.equal(mobileOverride.status, 200);
      assert.match(mobileOverride.text, /MOBILE_OK/);

      const winOverride = await httpsRawGet(port, '/?client=win', {
        'User-Agent': 'Mozilla/5.0 (Linux; HarmonyOS 5.0) ArkWeb/4.1',
      });
      assert.equal(winOverride.status, 200);
      assert.match(winOverride.text, /WIN_OK/);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
