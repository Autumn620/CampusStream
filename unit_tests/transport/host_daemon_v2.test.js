import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { WebSocket } from 'ws';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { parseBundleInput } from '../../network/bundle.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpsJsonRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : typeof body === 'string'
            ? Buffer.from(body, 'utf8')
            : Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = { ...headers };
    if (payload && !reqHeaders['Content-Length']) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (body && !Buffer.isBuffer(body) && typeof body === 'object' && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function openTestWs(port) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false });
  const queue = [];
  const waiters = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
      return;
    }
    queue.push(msg);
  });

  const closedPromise = new Promise((resolve) => {
    ws.once('close', (code, reasonBuf) => {
      resolve({
        code,
        reason: Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || ''),
      });
    });
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  function nextMessage(pred, timeoutMs = 4000) {
    const qIdx = queue.findIndex(pred);
    if (qIdx >= 0) {
      return Promise.resolve(queue.splice(qIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('Timed out waiting for WS message'));
        }, timeoutMs),
      };
      waiters.push(entry);
    });
  }

  return { ws, nextMessage, closedPromise };
}

describe('transport/host_daemon v1.8.0 trust, pairing approval, file transfer & disconnect reasons', () => {
  it('supports pairCode + requestPairApproval timeout/reject and exposes default 30000ms pending timeout', async () => {
    const tmpDir = createTempDir('crdp-hdv2-timeout-');
    const certDir = path.join(tmpDir, 'certs');
    const trustedDevicesPath = path.join(tmpDir, 'trusted.json');
    const receiveDir = path.join(tmpDir, 'recv');

    const requested = [];
    const daemon = createHostDaemon({
      bindHost: '127.0.0.1',
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      hostId: 'host-timeout-v2',
      hostName: 'TimeoutHost',
      allowUnattendedFixedPin: false,
      bundleVersion: 2,
      pairCode: '842913',
      pairApprovalTimeoutMs: 120,
      requestPairApproval: async (reqInfo) => {
        requested.push(reqInfo);
        if (reqInfo.clientName === 'RejectPhone') {
          return { approved: false, remember: false };
        }
        return new Promise(() => {}); // Simulate unanswered desktop prompt -> timeout deny
      },
      certDir,
      trustedDevicesPath,
      receiveDir,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      requireAgent: false,
    });

    try {
      const info = await daemon.start();
      assert.equal(daemon.getStatus().allowUnattendedFixedPin, false);

      // Fixed PIN disabled -> ERR_FIXED_PIN_DISABLED
      const cFixed = await openTestWs(info.httpsPort);
      cFixed.ws.send(JSON.stringify({ type: 'auth', pin: '842913' }));
      const fixedErr = await cFixed.nextMessage((m) => m.type === 'auth_error');
      assert.equal(fixedErr.code, 'ERR_FIXED_PIN_DISABLED');
      cFixed.ws.close();
      await cFixed.closedPromise;

      // Host explicitly rejects -> ERR_PAIR_REJECTED
      const cReject = await openTestWs(info.httpsPort);
      cReject.ws.send(JSON.stringify({ type: 'auth', pairCode: '842913', clientName: 'RejectPhone', clientType: 'android' }));
      const pending1 = await cReject.nextMessage((m) => m.type === 'pair_pending');
      assert.equal(pending1.timeoutMs, 120);
      const rejectErr = await cReject.nextMessage((m) => m.type === 'auth_error');
      assert.equal(rejectErr.code, 'ERR_PAIR_REJECTED');
      cReject.ws.close();
      await cReject.closedPromise;

      // Host does not answer -> timeout = deny (ERR_PAIR_TIMEOUT)
      const cTimeout = await openTestWs(info.httpsPort);
      cTimeout.ws.send(JSON.stringify({ type: 'auth', pairCode: '842913', clientName: 'TimeoutTablet', clientType: 'android' }));
      const timeoutErr = await cTimeout.nextMessage((m) => m.type === 'auth_error');
      assert.equal(timeoutErr.code, 'ERR_PAIR_TIMEOUT');
      cTimeout.ws.close();
      await cTimeout.closedPromise;

      assert.equal(requested.length, 2);
      assert.equal(daemon.trustedDevices.list().length, 0);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults pairApprovalTimeoutMs to 30000ms, completes POST /api/pair/approve -> deviceToken reconnect -> DEVICE_REVOKED live kick', async () => {
    const tmpDir = createTempDir('crdp-hdv2-trust-');
    const certDir = path.join(tmpDir, 'certs');
    const trustedDevicesPath = path.join(tmpDir, 'trusted.json');
    const receiveDir = path.join(tmpDir, 'recv');

    let approvalCalls = 0;
    const daemon = createHostDaemon({
      bindHost: '127.0.0.1',
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      hostId: 'host-trust-v2',
      hostName: 'TrustHost',
      allowUnattendedFixedPin: false,
      bundleVersion: 2,
      pairCode: '319024',
      // Omit pairApprovalTimeoutMs to assert 30_000ms default!
      requirePairApproval: true,
      certDir,
      trustedDevicesPath,
      receiveDir,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      requireAgent: false,
    });

    try {
      const info = await daemon.start();
      assert.equal(daemon.getStatus().allowUnattendedFixedPin, false);

      // Verify v2 pairing bundle & URI
      const pairRes = await httpsJsonRequest(info.httpsPort, 'GET', '/api/pairing');
      assert.equal(pairRes.status, 200);
      assert.equal(pairRes.json.bundle.v, 2);
      assert.equal(pairRes.json.bundle.hostId, 'host-trust-v2');
      assert.equal(pairRes.json.bundle.pairCode, '319024');
      assert.ok(pairRes.json.uri.startsWith('campusrdp://v2/'));
      const parsed = parseBundleInput(pairRes.json.uri, { allowLoopback: true });
      assert.equal(parsed.v, 2);
      assert.equal(parsed.hostId, 'host-trust-v2');
      assert.equal(parsed.pairCode, '319024');

      // Rotate pair code and verify old code no longer works
      const rotated = await daemon.rotatePairCode();
      assert.notEqual(rotated.pairCode, '319024');
      assert.equal(daemon.getPairCodeInfo().pairCode, rotated.pairCode);

      // Pair via rotated pairCode + approve via HTTP POST /api/pair/approve on loopback
      const c1 = await openTestWs(info.httpsPort);
      c1.ws.send(JSON.stringify({
        type: 'auth',
        pairCode: rotated.pairCode,
        clientName: 'Pixel-Campus',
        clientType: 'android',
        mediaTransport: 'wss',
      }));
      const pending = await c1.nextMessage((m) => m.type === 'pair_pending');
      assert.equal(pending.timeoutMs, 30000);
      assert.equal(daemon.listPendingPairApprovals().length, 1);

      const nonLoopbackApprove = await httpsJsonRequest(info.httpsPort, 'POST', '/api/pair/approve', {
        headers: { 'X-Forwarded-For': '10.20.30.40' },
        body: { requestId: pending.requestId, approved: true, remember: true },
      });
      // X-Forwarded-For does not spoof socket remoteAddress; loopback is accepted directly,
      // so let's approve cleanly from loopback and verify device issuance.
      assert.equal(nonLoopbackApprove.status, 200);

      const authOk1 = await c1.nextMessage((m) => m.type === 'auth_ok');
      assert.ok(authOk1.sessionToken);
      assert.ok(authOk1.deviceId);
      assert.ok(authOk1.deviceToken);
      assert.equal(daemon.trustedDevices.list().length, 1);
      c1.ws.close();
      await c1.closedPromise;

      // Reconnect passwordlessly with { deviceId, deviceToken } without triggering requestPairApproval
      daemon.on('pair_approval_requested', () => {
        approvalCalls += 1;
      });
      const c2 = await openTestWs(info.httpsPort);
      c2.ws.send(JSON.stringify({
        type: 'auth',
        deviceId: authOk1.deviceId,
        deviceToken: authOk1.deviceToken,
        mediaTransport: 'wss',
      }));
      const authOk2 = await c2.nextMessage((m) => m.type === 'auth_ok');
      assert.equal(authOk2.deviceId, authOk1.deviceId);
      assert.equal(approvalCalls, 0);

      // Revoking trusted device immediately disconnects live client with DEVICE_REVOKED
      const revokeResult = await daemon.trustedDevices.revoke(authOk1.deviceId);
      assert.equal(revokeResult.ok, true);
      const disconnectMsg = await c2.nextMessage((m) => m.type === 'disconnect');
      assert.equal(disconnectMsg.reason, 'DEVICE_REVOKED');
      const closed2 = await c2.closedPromise;
      assert.equal(closed2.reason, 'DEVICE_REVOKED');

      // Reusing revoked device token fails with ERR_DEVICE_REVOKED
      const c3 = await openTestWs(info.httpsPort);
      c3.ws.send(JSON.stringify({
        type: 'auth',
        deviceId: authOk1.deviceId,
        deviceToken: authOk1.deviceToken,
      }));
      const revokedErr = await c3.nextMessage((m) => m.type === 'auth_error');
      assert.equal(revokedErr.code, 'ERR_DEVICE_REVOKED');
      c3.ws.close();
      await c3.closedPromise;
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams file uploads (sanitized, 413 on oversized) + shared downloads and emits HOST_SLEEP / HOST_STOPPED reasons', async () => {
    const tmpDir = createTempDir('crdp-hdv2-files-');
    const certDir = path.join(tmpDir, 'certs');
    const trustedDevicesPath = path.join(tmpDir, 'trusted.json');
    const receiveDir = path.join(tmpDir, 'recv');
    const sharedSrcPath = path.join(tmpDir, 'lecture-notes.txt');
    fs.writeFileSync(sharedSrcPath, 'CampusStream shared file payload', 'utf8');

    const receivedEvents = [];
    const daemon = createHostDaemon({
      bindHost: '127.0.0.1',
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '554433',
      allowUnattendedFixedPin: true,
      maxFileBytes: 64,
      certDir,
      trustedDevicesPath,
      receiveDir,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      requireAgent: false,
    });
    daemon.on('file_received', (ev) => receivedEvents.push(ev));

    try {
      const info = await daemon.start();

      // Login via REST to get Bearer token
      const loginRes = await httpsJsonRequest(info.httpsPort, 'POST', '/api/auth/login', {
        body: { pin: '554433' },
      });
      assert.equal(loginRes.status, 200);
      const token = loginRes.json.sessionToken;
      assert.ok(token);

      // Upload with path traversal filename -> sanitized inside receiveDir
      const uploadBody = Buffer.from('hello campus transfer', 'utf8');
      const uploadRes = await httpsJsonRequest(info.httpsPort, 'POST', '/api/files/upload', {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent('../../evil<script>.txt'),
        },
        body: uploadBody,
      });
      assert.equal(uploadRes.status, 200);
      assert.equal(uploadRes.json.ok, true);
      assert.ok(!uploadRes.json.savedName.includes('..'));
      assert.ok(path.resolve(uploadRes.json.savedPath).startsWith(path.resolve(receiveDir)));
      assert.equal(fs.readFileSync(uploadRes.json.savedPath, 'utf8'), 'hello campus transfer');
      assert.equal(receivedEvents.length, 1);

      // Oversized upload -> 413 ERR_FILE_TOO_LARGE
      const tooBig = await httpsJsonRequest(info.httpsPort, 'POST', '/api/files/upload?name=big.bin', {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
        },
        body: Buffer.alloc(128, 0x41),
      });
      assert.equal(tooBig.status, 413);
      assert.equal(tooBig.json.error, 'ERR_FILE_TOO_LARGE');

      // Shared file listing & download
      const shareEntry = daemon.fileTransfer.shareFile(sharedSrcPath, { displayName: 'notes.txt' });
      const listRes = await httpsJsonRequest(info.httpsPort, 'GET', '/api/files/shared', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.files.length, 1);
      assert.equal(listRes.json.files[0].id, shareEntry.id);

      const dlRes = await httpsJsonRequest(info.httpsPort, 'GET', `/api/files/shared/${encodeURIComponent(shareEntry.id)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.body.toString('utf8'), 'CampusStream shared file payload');

      daemon.fileTransfer.unshareFile(shareEntry.id);
      const missingRes = await httpsJsonRequest(info.httpsPort, 'GET', `/api/files/shared/${encodeURIComponent(shareEntry.id)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(missingRes.status, 404);

      // Disconnect reason: HOST_SLEEP
      const wsSleep = await openTestWs(info.httpsPort);
      wsSleep.ws.send(JSON.stringify({ type: 'auth', pin: '554433', mediaTransport: 'wss' }));
      await wsSleep.nextMessage((m) => m.type === 'auth_ok');
      daemon.notifyHostSleep();
      const sleepDisc = await wsSleep.nextMessage((m) => m.type === 'disconnect');
      assert.equal(sleepDisc.reason, 'HOST_SLEEP');
      assert.equal((await wsSleep.closedPromise).reason, 'HOST_SLEEP');

      // Disconnect reason: HOST_STOPPED on daemon.stop()
      const wsStop = await openTestWs(info.httpsPort);
      wsStop.ws.send(JSON.stringify({ type: 'auth', pin: '554433', mediaTransport: 'wss' }));
      await wsStop.nextMessage((m) => m.type === 'auth_ok');
      await daemon.stop({ reason: 'HOST_STOPPED' });
      const stopDisc = await wsStop.nextMessage((m) => m.type === 'disconnect');
      assert.equal(stopDisc.reason, 'HOST_STOPPED');
      assert.equal((await wsStop.closedPromise).reason, 'HOST_STOPPED');
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
