import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import WebSocket from 'ws';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { createWinClient } from '../../client-win/win_client.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v1.8.0 desktop config_store, packaging & UI layout invariants', () => {
  it('applies secure fresh defaults and preserves upgrading v1.7 user settings', () => {
    const { createConfigStore } = require('../../apps/windows-desktop/config_store.cjs');

    const freshDir = makeTempDir('campus-cfg-fresh-');
    const storeFresh = createConfigStore({
      app: { getPath: () => freshDir },
      isSmokeTest: false,
    });
    const fresh = storeFresh.loadHostConfig();
    assert.equal(fresh.onboarded, false);
    assert.equal(fresh.autoStartHost, false);
    assert.equal(fresh.allowUnattendedFixedPin, false);
    assert.equal(fresh.allowCampusVpn, false);
    assert.equal(fresh.shortcutPrefix, 'ctrl_alt_shift');
    assert.equal(fresh.hostOptions.presetId, 'balanced');
    assert.equal(fresh.hostOptions.fps, 60);
    assert.equal(fresh.hostOptions.bitrateMbps, 12);

    storeFresh.appendAuditEvent({
      event: 'auth_pin_failed',
      remoteIp: '10.21.1.9',
      reason: `bad ${fresh.permanentPin}`,
      deviceToken: 'secret-token-should-not-persist',
    });
    const logs = storeFresh.readRecentAuditEvents(10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].deviceToken, undefined);
    assert.ok(!logs[0].reason.includes(fresh.permanentPin));

    const upgradeDir = makeTempDir('campus-cfg-upg-');
    fs.writeFileSync(
      path.join(upgradeDir, 'host-config.json'),
      JSON.stringify({
        permanentPin: '739184',
        autoStartHost: true,
        hostOptions: { presetId: 'ultra', fps: 90, bitrateMbps: 42 },
      }),
      'utf8'
    );
    const storeUpgrade = createConfigStore({
      app: { getPath: () => upgradeDir },
      isSmokeTest: false,
    });
    const upgraded = storeUpgrade.loadHostConfig();
    assert.equal(upgraded.onboarded, true);
    assert.equal(upgraded.autoStartHost, true);
    assert.equal(upgraded.hostOptions.presetId, 'ultra');
    assert.equal(upgraded.hostOptions.fps, 90);
    assert.equal(upgraded.hostOptions.bitrateMbps, 42);

    fs.rmSync(freshDir, { recursive: true, force: true });
    fs.rmSync(upgradeDir, { recursive: true, force: true });
  });

  it('enforces refactored line budgets, packaging files array, SVG nav & responsive CSS', () => {
    const mainLines = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'main.cjs'), 'utf8').split(/\r?\n/).length;
    const winAppLines = fs.readFileSync(path.join(REPO_ROOT, 'client-win', 'win_app.js'), 'utf8').split(/\r?\n/).length;
    assert.ok(mainLines <= 350, `main.cjs must be <= 350 lines (got ${mainLines})`);
    assert.ok(winAppLines <= 600, `win_app.js must be <= 600 lines (got ${winAppLines})`);

    const desktopPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'package.json'), 'utf8'));
    assert.equal(desktopPkg.version, '1.8.1');
    assert.ok(
      desktopPkg.build.files.includes('*.cjs') || desktopPkg.build.files.includes('config_store.cjs'),
      'apps/windows-desktop/package.json files array must bundle refactored .cjs files'
    );
    assert.ok(desktopPkg.build.files.includes('renderer/**/*'));

    const extraResources = desktopPkg.build.extraResources || [];
    assert.ok(
      extraResources.some(
        (r) => r.from === '../../client-harmony' && r.to === 'core/client-harmony'
      ),
      'apps/windows-desktop/package.json extraResources must include client-harmony -> core/client-harmony'
    );
    assert.ok(
      extraResources.some(
        (r) => r.from === '../../client-mobile' && r.to === 'core/client-mobile'
      ),
      'apps/windows-desktop/package.json extraResources must include client-mobile -> core/client-mobile'
    );

    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'app.js'), 'utf8');
    const pairHtml = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'pair_approval.html'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'styles.css'), 'utf8');
    assert.match(indexHtml, /data-tab="home"/);
    assert.match(indexHtml, /data-tab="connect"/);
    assert.match(indexHtml, /data-tab="settings"/);
    assert.match(indexHtml, /width="18" height="18"/);
    assert.match(indexHtml, /华为鸿蒙平板浏览器直连地址/);
    assert.match(indexHtml, /id="host-harmony-url"/);
    assert.match(indexHtml, /id="btn-copy-harmony-url"/);
    assert.match(indexHtml, /\/harmony\//);
    assert.match(appJs, /host-harmony-url/);
    assert.match(appJs, /btn-copy-harmony-url/);
    assert.match(appJs, /\/harmony\//);
    assert.match(pairHtml, /pairApprovalRespond|respondPairApproval/);
    const formatFnMatch = pairHtml.match(/function formatPlatform\(t\)\s*\{[\s\S]*?\n\s*\}/);
    assert.ok(formatFnMatch, 'pair_approval.html must define formatPlatform(t)');
    const formatPlatform = vm.runInNewContext(`(${formatFnMatch[0]})`);
    assert.equal(formatPlatform('harmony'), '鸿蒙平板 · 华为浏览器');
    assert.equal(formatPlatform('mobile'), '手机浏览器');
    assert.equal(formatPlatform('win'), 'Windows 桌面端');
    assert.equal(formatPlatform('android'), 'Android 客户端');
    assert.match(stylesCss, /@media\s*\(max-width:\s*960px\)/);
  });
});

describe('v1.8.0 win_client bridge pairing approval, trusted token, file upload & revocation', () => {
  it('pairs via v2 pairCode popup approval, reconnects passwordlessly via deviceToken, uploads files with CSRF token, and handles DEVICE_REVOKED', async () => {
    const certDir = makeTempDir('campus-v180-cert-');
    const receiveDir = makeTempDir('campus-v180-recv-');
    const trustedPath = path.join(certDir, 'trusted.json');
    const approvals = [];

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      bundleVersion: 2,
      allowUnattendedFixedPin: false,
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
      trustedDevicesPath: trustedPath,
      receiveDir,
      requestPairApproval: async (req) => {
        approvals.push(req);
        return { approved: true, remember: true };
      },
    });

    let client1 = null;
    let client2 = null;
    let localWs = null;
    try {
      const info = await daemon.start();
      const v2Uri = info.uriV2 || info.uri;
      assert.match(v2Uri, /^campusrdp:\/\/v2\//);

      // 1. Initial connection using v2 URI (pairCode) triggers popup approval & returns deviceToken
      client1 = createWinClient({
        allowLoopback: true,
        headless: true,
        keepAlive: true,
        uri: v2Uri,
        transport: 'wss',
      });
      const st1 = await client1.start();
      assert.equal(approvals.length, 1);
      assert.equal(st1.connected, true);
      assert.ok(st1.authResult?.deviceId, 'Expected authResult.deviceId');
      assert.ok(st1.authResult?.deviceToken, 'Expected authResult.deviceToken');

      const { deviceId, deviceToken } = st1.authResult;

      // 2. Verify POST /api/files/upload rejects Origin without bridge token and succeeds with valid bridge token
      const badUpload = await fetch(`http://127.0.0.1:${st1.localPort}/api/files/upload`, {
        method: 'POST',
        headers: {
          Origin: `http://127.0.0.1:${st1.localPort}`,
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent('hacked.txt'),
        },
        body: Buffer.from('nope'),
      });
      assert.equal(badUpload.status, 403);

      const goodPayload = Buffer.from('CampusStream v1.8.0 file transfer test payload!');
      const goodUpload = await fetch(`http://127.0.0.1:${st1.localPort}/api/files/upload`, {
        method: 'POST',
        headers: {
          Origin: `http://127.0.0.1:${st1.localPort}`,
          'Content-Type': 'application/octet-stream',
          'X-Campus-Bridge-Token': st1.bridgeToken,
          'X-File-Name': encodeURIComponent('notes.txt'),
        },
        body: goodPayload,
      });
      assert.equal(goodUpload.status, 200);
      const uploadedJson = await goodUpload.json();
      assert.equal(uploadedJson.ok, true);
      assert.equal(uploadedJson.sizeBytes, goodPayload.length);
      assert.equal(fs.readFileSync(uploadedJson.savedPath, 'utf8'), goodPayload.toString('utf8'));

      await client1.stop();
      client1 = null;

      // 3. Passwordless reconnect via saved deviceId + deviceToken (NO pin/pairCode & NO second approval popup!)
      client2 = createWinClient({
        allowLoopback: true,
        headless: true,
        keepAlive: true,
        host: info.endpoints[0].ip,
        port: info.httpsPort,
        certSha256: info.certSha256,
        deviceId,
        deviceToken,
        transport: 'wss',
      });
      const st2 = await client2.start();
      assert.equal(st2.connected, true);
      assert.equal(approvals.length, 1, 'Passwordless deviceToken reconnect must not re-prompt pair approval');

      // Attach local WS to observe disconnect reason when host revokes trusted device
      localWs = new WebSocket(st2.wsUrl);
      const wsEvents = [];
      await new Promise((resolve, reject) => {
        localWs.once('error', reject);
        localWs.once('open', () => {
          localWs.send(JSON.stringify({ type: 'auth', bridgeToken: st2.bridgeToken }));
        });
        localWs.on('message', (data, isBin) => {
          if (isBin) return;
          const m = JSON.parse(data.toString('utf8'));
          wsEvents.push(m);
          if (m.type === 'auth_ok') resolve();
        });
      });

      // 4. Revoke device on host and assert active client is kicked with DEVICE_REVOKED
      await daemon.trustedDevices.revoke(deviceId);
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (wsEvents.some((e) => (e.reason || e.detail?.reason) === 'DEVICE_REVOKED')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(
        wsEvents.some((e) => (e.reason || e.detail?.reason) === 'DEVICE_REVOKED'),
        `Expected DEVICE_REVOKED notification on local WS, got: ${JSON.stringify(wsEvents)}`
      );
    } finally {
      try { localWs?.terminate(); } catch {}
      await client1?.stop().catch(() => {});
      await client2?.stop().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
      fs.rmSync(receiveDir, { recursive: true, force: true });
    }
  });
});
