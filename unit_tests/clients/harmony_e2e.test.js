import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { discoverLocalBrowser } from '../../client-win/win_client.js';

const execFileAsync = promisify(execFile);

async function countFfmpegProcesses(agentPid = null) {
  try {
    const cmd = agentPid
      ? `$p = Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe' AND ParentProcessId=${Number(agentPid)}" -ErrorAction SilentlyContinue; ($p | Measure-Object).Count`
      : '(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Measure-Object).Count';
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', cmd],
      { windowsHide: true, timeout: 4000 }
    );
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

async function sampleCanvasNonBlank(page, selector = '#remote-canvas') {
  return page.evaluate((sel) => {
    const c = document.querySelector(sel);
    if (!c || c.width === 0 || c.height === 0) return { nonBlank: false, width: 0, height: 0 };
    const tmp = document.createElement('canvas');
    tmp.width = 64;
    tmp.height = 36;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(c, 0, 0, 64, 36);
    const data = ctx.getImageData(0, 0, 64, 36).data;
    let nonZero = 0;
    let minVal = 255;
    let maxVal = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (lum > 1) nonZero += 1;
      if (lum < minVal) minVal = lum;
      if (lum > maxVal) maxVal = lum;
    }
    return {
      nonBlank: nonZero > 10 && maxVal - minVal > 12,
      width: c.width,
      height: c.height,
      nonZero,
      contrast: maxVal - minVal,
    };
  }, selector);
}

describe('HarmonyOS MatePad PWA E2E (1280x800 Headless Edge/Chromium)', () => {
  const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');

  it(
    'loads /harmony/ at 1280x800 with zero overflow, decodes Tier 1/2/3/4, handles keyboard/mouse/wheel/IME/clipboard/upload',
    { timeout: 60000 },
    async (t) => {
      if (!browserExe) {
        t.skip('Preinstalled Edge or Chrome executable not available');
        return;
      }

      const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-e2e-harmony-'));
      const daemon = createHostDaemon({
        allowLoopback: true,
        httpsPort: 0,
        udpPort: 0,
        pin: '334455',
        source: 'testpattern',
        encoderMode: 'auto',
        audioSource: 'synthetic',
        presetId: 'smooth',
        certDir,
        enableMdns: false,
      });

      let browser = null;
      let agentPid = null;

      try {
        const info = await daemon.start();
        agentPid = info.agentPid;

        browser = await chromium.launch({
          executablePath: browserExe,
          headless: true,
          args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            '--disable-sync',
            '--autoplay-policy=no-user-gesture-required',
            '--ignore-certificate-errors',
          ],
        });

        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 1280, height: 800 },
          userAgent:
            'Mozilla/5.0 (Linux; Android 12; HarmonyOS; MatePad) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 ArkWeb/4.1.6.1 Safari/537.36',
        });
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(`https://127.0.0.1:${info.httpsPort}/harmony/`, { waitUntil: 'domcontentloaded' });

        // Check zero horizontal overflow & PWA assets/headers
        const preCheck = await page.evaluate(async () => {
          const [mRes, swRes, caRes] = await Promise.all([
            fetch('/harmony/manifest.webmanifest'),
            fetch('/harmony/sw.js'),
            fetch('/ca.crt'),
          ]);
          const manifest = await mRes.json();
          return {
            scrollW: document.documentElement.scrollWidth,
            clientW: document.documentElement.clientWidth,
            manifestStatus: mRes.status,
            startUrl: manifest.start_url,
            scope: manifest.scope,
            display: manifest.display,
            orientation: manifest.orientation,
            swStatus: swRes.status,
            swScopeHeader: swRes.headers.get('service-worker-allowed'),
            swCacheControl: swRes.headers.get('cache-control'),
            caStatus: caRes.status,
          };
        });
        assert.equal(preCheck.scrollW, preCheck.clientW, 'Expected zero horizontal overflow on pairing screen');
        assert.equal(preCheck.manifestStatus, 200);
        assert.equal(preCheck.startUrl, '/harmony/');
        assert.equal(preCheck.scope, '/harmony/');
        assert.equal(preCheck.display, 'fullscreen');
        assert.equal(preCheck.orientation, 'landscape');
        assert.equal(preCheck.swStatus, 200);
        assert.equal(preCheck.swScopeHeader, '/harmony/');
        assert.match(String(preCheck.swCacheControl || ''), /no-cache/i);
        assert.equal(preCheck.caStatus, 200);

        // Connect using host pairCode
        await page.fill('[data-testid="pairing-input"]', info.pairCode);
        await page.click('[data-testid="btn-pair-connect"]');

        await page.waitForFunction(
          () => {
            const st = window.__campusHarmonyApp?.getState();
            return st && st.authenticated && st.diagnostics && st.diagnostics.framesRendered >= 5;
          },
          null,
          { timeout: 15000 }
        );

        // Verify Tier 1 (or auto-demoted Tier 2) renders non-blank video on canvas
        const tier1State = await page.evaluate(() => ({
          state: window.__campusHarmonyApp.getState(),
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
          tierBadge: document.querySelector('[data-testid="dock-tier-badge"]')?.textContent,
        }));
        assert.equal(tier1State.scrollW, tier1State.clientW, 'Expected zero horizontal overflow during session');
        assert.ok([1, 2].includes(tier1State.state.diagnostics.tier), `Expected Tier 1 or 2, got ${tier1State.state.diagnostics.tier}`);
        assert.ok(['HW', 'SW'].includes(tier1State.tierBadge));
        const px1 = await sampleCanvasNonBlank(page);
        assert.equal(px1.nonBlank, true, `Expected non-blank decoded canvas, got ${JSON.stringify(px1)}`);

        // Force Tier 2 (SW WebCodecs) and verify frames continue rendering
        const beforeT2 = await page.evaluate(() => {
          const prev = window.__campusHarmonyApp.getState().diagnostics.framesRendered;
          window.__campusHarmonyApp.forceTier(2);
          return prev;
        });
        await page.waitForFunction(
          (prev) => {
            const d = window.__campusHarmonyApp?.getState()?.diagnostics;
            return d && d.tier === 2 && d.framesRendered >= prev + 3;
          },
          beforeT2,
          { timeout: 12000 }
        );
        assert.equal(await page.textContent('[data-testid="dock-tier-badge"]'), 'SW');

        // Force Tier 3 (MSE fMP4) and verify <video> becomes visible & MSE badge updates
        const t3Info = await page.evaluate(async () => {
          const prev = window.__campusHarmonyApp.getState().diagnostics.framesRendered;
          window.__campusHarmonyApp.forceTier(3);
          return {
            prev,
            badge: document.querySelector('[data-testid="dock-tier-badge"]')?.textContent,
            videoDisplay: document.querySelector('#remote-video')?.style?.display,
            hasMse: typeof MediaSource !== 'undefined',
          };
        });
        assert.equal(t3Info.badge, 'MSE');
        assert.equal(t3Info.videoDisplay, '');
        if (t3Info.hasMse) {
          await page.waitForFunction(
            (prev) => {
              const d = window.__campusHarmonyApp?.getState()?.diagnostics;
              const v = document.querySelector('#remote-video');
              return Boolean(
                d &&
                  d.tier === 3 &&
                  d.framesRendered > prev &&
                  v &&
                  !v.error &&
                  v.readyState >= 2 &&
                  v.videoWidth > 0
              );
            },
            t3Info.prev,
            { timeout: 10000 }
          );
          const t3VideoCheck = await page.evaluate(() => {
            const v = document.querySelector('#remote-video');
            const d = window.__campusHarmonyApp.getState().diagnostics;
            return {
              tier: d.tier,
              hasError: Boolean(v?.error),
              readyState: Number(v?.readyState || 0),
              videoWidth: Number(v?.videoWidth || 0),
              videoHeight: Number(v?.videoHeight || 0),
              framesRendered: d.framesRendered,
            };
          });
          assert.equal(t3VideoCheck.tier, 3);
          assert.equal(t3VideoCheck.hasError, false, 'Expected Tier 3 <video> to have no media error');
          assert.ok(
            t3VideoCheck.videoWidth > 0,
            `Expected Tier 3 <video> videoWidth > 0, got ${t3VideoCheck.videoWidth}`
          );
          assert.ok(
            t3VideoCheck.readyState >= 2,
            `Expected Tier 3 <video> readyState >= 2, got ${t3VideoCheck.readyState}`
          );
        }

        // Force Tier 4 (Diagnostic overlay + fallback JPEG)
        await page.evaluate(() => {
          window.__campusHarmonyApp.forceTier(4);
        });
        const t4Check = await page.evaluate(() => ({
          badge: document.querySelector('[data-testid="dock-tier-badge"]')?.textContent,
          hudVisible: window.__campusHarmonyApp.getState().hudVisible,
          canvasVisible: document.querySelector('#remote-canvas')?.style?.display !== 'none',
        }));
        assert.equal(t4Check.badge, '诊断');
        assert.equal(t4Check.hudVisible, true);
        assert.equal(t4Check.canvasVisible, true);
        const px4 = await sampleCanvasNonBlank(page);
        assert.equal(px4.nonBlank, true, 'Expected Tier 4 diagnostic overlay drawn on canvas');

        // Reset decoder back to auto Tier 1
        await page.click('[data-testid="btn-hud-reset-decoder"]');
        assert.equal(await page.evaluate(() => window.__campusHarmonyApp.getState().diagnostics.tier), 1);

        // Intercept outbound WS messages to verify magnetic keyboard, bare F9, right-click, wheel, Ctrl+Wheel, chords, and IME
        await page.evaluate(() => {
          const ws = window.__campusHarmonyApp.streamClient.ws;
          const origSend = ws.send.bind(ws);
          window.__sentHarmonyMsgs = [];
          ws.send = (data) => {
            if (typeof data === 'string') {
              try {
                window.__sentHarmonyMsgs.push(JSON.parse(data));
              } catch {
                // ignore
              }
            }
            return origSend(data);
          };
        });

        // Right-click & wheel & Ctrl+Wheel on remote stage
        await page.mouse.move(640, 400);
        await page.mouse.click(640, 400, { button: 'right' });
        await page.mouse.wheel(40, 100);
        await page.evaluate(() => {
          const st = document.querySelector('#harmony-stage');
          st.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: true, cancelable: true }));
        });

        // Bare F9 forwarded to host; KeyW held then cleared via Ctrl+Alt+Shift+Q (which is swallowed)
        await page.keyboard.press('F9');
        await page.keyboard.down('KeyW');
        await page.keyboard.down('ControlLeft');
        await page.keyboard.down('AltLeft');
        await page.keyboard.down('ShiftLeft');
        await page.keyboard.press('KeyQ');
        await page.keyboard.up('ShiftLeft');
        await page.keyboard.up('AltLeft');
        await page.keyboard.up('ControlLeft');

        // Ctrl+Alt+Shift+K toggles drawer open (and is swallowed)
        await page.keyboard.down('ControlLeft');
        await page.keyboard.down('AltLeft');
        await page.keyboard.down('ShiftLeft');
        await page.keyboard.press('KeyK');
        await page.keyboard.up('ShiftLeft');
        await page.keyboard.up('AltLeft');
        await page.keyboard.up('ControlLeft');
        assert.equal(await page.evaluate(() => window.__campusHarmonyApp.getState().drawerOpen), true);

        // Clipboard push & pull via drawer
        const clipText = `HarmonyMatePad-${Date.now()}`;
        await page.fill('[data-testid="drawer-clipboard-text"]', clipText);
        await page.click('[data-testid="btn-clip-push"]');
        await page.waitForFunction(
          () => document.querySelector('[data-testid="drawer-clipboard-msg"]')?.textContent?.includes('已发送'),
          null,
          { timeout: 5000 }
        );
        await page.fill('[data-testid="drawer-clipboard-text"]', '');
        await page.click('[data-testid="btn-clip-pull"]');
        await page.waitForFunction(
          (exp) => document.querySelector('[data-testid="drawer-clipboard-text"]')?.value === exp,
          clipText,
          { timeout: 5000 }
        );

        // XHR file upload with Authorization: Bearer
        const uploadRes = await page.evaluate(async () => {
          const f = new File(['hello-harmony-tablet'], 'matepad_note.txt', { type: 'text/plain' });
          return window.__campusHarmonyApp.uploadFile(f);
        });
        assert.equal(uploadRes?.ok, true);
        assert.ok(String(uploadRes?.savedName || '').includes('matepad_note'));

        // Close drawer via Ctrl+Alt+Shift+K
        await page.keyboard.down('ControlLeft');
        await page.keyboard.down('AltLeft');
        await page.keyboard.down('ShiftLeft');
        await page.keyboard.press('KeyK');
        await page.keyboard.up('ShiftLeft');
        await page.keyboard.up('AltLeft');
        await page.keyboard.up('ControlLeft');

        // Switch to Local HarmonyOS IME mode and insert CJK text
        await page.click('[data-testid="btn-ime-mode"]');
        const cdp = await context.newCDPSession(page);
        await cdp.send('Input.insertText', { text: '鸿蒙平板' });

        // Copy diagnostics report
        const diagCopy = await page.evaluate(() => window.__campusHarmonyApp.copyDiagnostics());
        assert.ok(diagCopy.report.includes('CampusStream-Harmony-PWA'));

        const wireCheck = await page.evaluate(() => {
          const msgs = window.__sentHarmonyMsgs || [];
          return {
            hasRightClick: msgs.some((m) => m.type === 'input_mouse' && (m.buttons & 2) === 2),
            hasWheelDown: msgs.some((m) => m.type === 'input_mouse' && m.wheelY < 0),
            hasWheelX: msgs.some((m) => m.type === 'input_mouse' && m.wheelX > 0),
            hasWheelUp: msgs.some((m) => m.type === 'input_mouse' && m.wheelY > 0),
            hasBareF9: msgs.some((m) => m.type === 'input_key' && m.vk === 0x78 && m.down === true),
            hasSwallowedQ: msgs.some((m) => m.type === 'input_key' && m.vk === 0x51),
            hasSwallowedK: msgs.some((m) => m.type === 'input_key' && m.vk === 0x4b),
            hasKeyWRelease: msgs.some((m) => m.type === 'input_key' && m.vk === 0x57 && m.down === false),
            hasImeUtf8: msgs.some((m) => m.type === 'input_key' && m.textUtf8 === '鸿蒙平板'),
            pressedAfterQ: window.__campusHarmonyApp.getState().pressedCodes.length,
          };
        });
        assert.equal(wireCheck.hasRightClick, true);
        assert.equal(wireCheck.hasWheelDown, true);
        assert.equal(wireCheck.hasWheelX, true);
        assert.equal(wireCheck.hasWheelUp, true);
        assert.equal(wireCheck.hasBareF9, true);
        assert.equal(wireCheck.hasSwallowedQ, false);
        assert.equal(wireCheck.hasSwallowedK, false);
        assert.equal(wireCheck.hasKeyWRelease, true);
        assert.equal(wireCheck.hasImeUtf8, true);
        assert.equal(wireCheck.pressedAfterQ, 0);

        assert.deepEqual(pageErrors, []);
        await context.close();
      } finally {
        if (browser) await browser.close().catch(() => {});
        await daemon.stop().catch(() => {});
        fs.rmSync(certDir, { recursive: true, force: true });
      }

      const leaked = await countFfmpegProcesses(agentPid);
      assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
    }
  );

  it(
    'shows 30s pair_pending countdown, persists trusted deviceToken, and auto-clears token on DEVICE_REVOKED',
    { timeout: 60000 },
    async (t) => {
      if (!browserExe) {
        t.skip('Preinstalled Edge or Chrome executable not available');
        return;
      }

      const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-e2e-harmony-pair-'));
      const daemon = createHostDaemon({
        allowLoopback: true,
        httpsPort: 0,
        udpPort: 0,
        pin: '667788',
        requirePairApproval: true,
        source: 'testpattern',
        encoderMode: 'auto',
        audioSource: 'off',
        presetId: 'smooth',
        certDir,
        enableMdns: false,
      });

      let browser = null;
      let agentPid = null;

      try {
        const info = await daemon.start();
        agentPid = info.agentPid;

        browser = await chromium.launch({
          executablePath: browserExe,
          headless: true,
          args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            '--disable-sync',
            '--ignore-certificate-errors',
          ],
        });

        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 1280, height: 800 },
        });
        const page = await context.newPage();
        await page.goto(`https://127.0.0.1:${info.httpsPort}/harmony/`, { waitUntil: 'domcontentloaded' });

        await page.fill('[data-testid="pairing-input"]', info.pairCode);
        await page.click('[data-testid="btn-pair-connect"]');

        // Wait for 30s pair_pending countdown card
        await page.waitForFunction(
          () => {
            const card = document.querySelector('[data-testid="pair-pending-card"]');
            return card && !card.hidden;
          },
          null,
          { timeout: 8000 }
        );
        const countdownText = await page.textContent('[data-testid="pair-pending-countdown"]');
        assert.match(String(countdownText || ''), /\d+s/);

        // Approve pairing from host side
        const pendingList = daemon.listPendingPairApprovals();
        assert.equal(pendingList.length, 1);
        assert.equal(pendingList[0].clientType, 'harmony');
        daemon.resolvePairApproval(pendingList[0].requestId, { approved: true, remember: true });

        await page.waitForFunction(
          () => window.__campusHarmonyApp?.getState()?.authenticated === true,
          null,
          { timeout: 10000 }
        );

        // Verify per-hostId deviceId & deviceToken persisted in localStorage
        const savedBeforeRevoke = await page.evaluate(() =>
          window.__campusHarmonyApp.pairingController.getTrustedForCurrentHost()
        );
        assert.ok(savedBeforeRevoke?.deviceId);
        assert.ok(savedBeforeRevoke?.deviceToken);

        // Revoke device from host -> client shows DEVICE_REVOKED banner & clears localStorage token
        await daemon.trustedDevices.revoke(savedBeforeRevoke.deviceId);

        await page.waitForFunction(
          () => {
            const st = window.__campusHarmonyApp?.getState();
            const banner = document.querySelector('[data-testid="pairing-disconnect-banner"]');
            return st && !st.authenticated && banner && !banner.hidden;
          },
          null,
          { timeout: 8000 }
        );

        const afterRevoke = await page.evaluate(() => ({
          saved: window.__campusHarmonyApp.pairingController.getTrustedForCurrentHost(),
          title: document.querySelector('[data-testid="pairing-disconnect-title"]')?.textContent,
        }));
        assert.equal(afterRevoke.saved, null, 'Trusted token MUST be cleared on DEVICE_REVOKED');
        assert.match(String(afterRevoke.title || ''), /撤销/);

        await context.close();
      } finally {
        if (browser) await browser.close().catch(() => {});
        await daemon.stop().catch(() => {});
        fs.rmSync(certDir, { recursive: true, force: true });
      }

      const leaked = await countFfmpegProcesses(agentPid);
      assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
    }
  );
});
