import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuthManager,
  DEFAULT_PAIR_CODE_TTL_MS,
  generateStrongPin,
  isWeakPin,
} from '../../transport/auth.js';
import { TrustedDeviceStore } from '../../transport/trusted_devices.js';
import {
  createPairingBundle,
  createPairingBundleV2,
  isBundleExpired,
  normalizeMacAddress,
  parseBundleInput,
  serializeBundleUri,
} from '../../network/bundle.js';

describe('transport/auth hardening', () => {
  it('isWeakPin rejects short, repeated, sequential, and common weak PINs while accepting strong PINs', () => {
    const expectedWeak = [
      '',
      null,
      undefined,
      123456,
      '12345',
      ' 482917 ',
      '482 17',
      '000000',
      '111111',
      '555555',
      '999999',
      '123456',
      '654321',
      '012345',
      '987654',
      '789012',
      '210987',
      '112233',
      '121212',
      '123123',
      '666888',
      '888888',
      '520131',
      '520520',
      '131420',
      '123321',
      '258025',
      '147258',
    ];
    for (const pin of expectedWeak) {
      assert.equal(isWeakPin(pin), true, `Expected weak PIN to be rejected: ${JSON.stringify(pin)}`);
    }

    const expectedStrong = ['482917', '739184', '904261', '319482', '852940'];
    for (const pin of expectedStrong) {
      assert.equal(isWeakPin(pin), false, `Expected strong PIN to be accepted: ${pin}`);
    }
  });

  it('auto-generated PINs in generateStrongPin and AuthManager never produce weak PINs', () => {
    for (let i = 0; i < 100; i += 1) {
      const p = generateStrongPin(6);
      assert.match(p, /^\d{6}$/);
      assert.equal(isWeakPin(p), false);
    }
    for (let i = 0; i < 20; i += 1) {
      const auth = new AuthManager();
      assert.match(auth.getPin(), /^\d{6}$/);
      assert.equal(isWeakPin(auth.getPin()), false);
    }
  });

  it('enforces global cross-IP sliding-window lock after 15 failures in 60s for 120s', () => {
    let now = 1_000_000;
    const events = [];
    const auth = new AuthManager({
      pin: '482917',
      nowFn: () => now,
      onAuditEvent: (ev) => events.push(ev),
    });

    // 14 failures from 14 distinct IPs (no single IP hits per-IP limit 5)
    for (let i = 1; i <= 14; i += 1) {
      const res = auth.authenticatePin('000001', `10.21.1.${i}`, {
        clientType: 'android',
        clientName: `Device-${i}`,
      });
      assert.equal(res.ok, false);
      assert.equal(res.statusCode, 401);
      assert.equal(res.error, 'ERR_INVALID_PIN');
    }

    // 15th failure from a 15th IP triggers global lock (120_000 ms)
    const lock15 = auth.authenticatePin('000001', '10.21.1.15', {
      clientType: 'android',
      clientName: 'Device-15',
    });
    assert.equal(lock15.ok, false);
    assert.equal(lock15.statusCode, 429);
    assert.equal(lock15.error, 'ERR_AUTH_LOCKED');
    assert.equal(lock15.scope, 'global');
    assert.equal(lock15.retryAfterMs, 120_000);

    // Even a brand-new IP with the CORRECT PIN is rejected during global lock
    now += 30_000;
    const blockedValid = auth.authenticatePin('482917', '10.21.9.99', {
      clientType: 'windows',
      clientName: 'Legit-PC',
    });
    assert.equal(blockedValid.ok, false);
    assert.equal(blockedValid.statusCode, 429);
    assert.equal(blockedValid.error, 'ERR_AUTH_LOCKED');
    assert.equal(blockedValid.scope, 'global');
    assert.equal(blockedValid.retryAfterMs, 90_000);

    // Once 120s total elapses, global lock clears and valid PIN succeeds
    now += 90_000;
    const okAfterLock = auth.authenticatePin('482917', '10.21.9.99', {
      clientType: 'windows',
      clientName: 'Legit-PC',
    });
    assert.equal(okAfterLock.ok, true);
    assert.ok(okAfterLock.sessionToken);

    // Sliding window: 14 failures at t, then advance 60s -> old window slides out
    for (let i = 1; i <= 14; i += 1) {
      const r = auth.authenticatePin('000002', `10.22.1.${i}`);
      assert.equal(r.error, 'ERR_INVALID_PIN');
    }
    now += 60_000;
    for (let i = 1; i <= 14; i += 1) {
      const r = auth.authenticatePin('000002', `10.23.1.${i}`);
      assert.equal(r.error, 'ERR_INVALID_PIN');
    }
    assert.equal(auth.authenticatePin('482917', '10.23.1.99').ok, true);

    // Verify audit events contain no raw PIN or token
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes('482917'), false);
    assert.equal(serialized.includes('000001'), false);
    assert.equal(serialized.includes(okAfterLock.sessionToken), false);
    assert.ok(events.some((e) => e.event === 'auth_locked' && e.scope === 'global'));
    assert.ok(events.some((e) => e.event === 'auth_success' && e.clientName === 'Legit-PC'));
  });

  it('applies exponential backoff per IP (30s -> 60s -> 120s -> 300s) and resets after 10 min quiet or success', () => {
    let now = 5_000_000;
    const auth = new AuthManager({
      pin: '739184',
      nowFn: () => now,
    });
    const attackerIp = '192.168.1.77';

    const failRound = () => {
      let last;
      for (let i = 0; i < 5; i += 1) {
        last = auth.verifyPin('999111', attackerIp);
      }
      return last;
    };

    // Strike 1 -> 30_000 ms
    const l1 = failRound();
    assert.equal(l1.statusCode, 429);
    assert.equal(l1.scope, 'ip');
    assert.equal(l1.retryAfterMs, 30_000);

    // Strike 2 -> 60_000 ms
    now += 30_000;
    const l2 = failRound();
    assert.equal(l2.statusCode, 429);
    assert.equal(l2.scope, 'ip');
    assert.equal(l2.retryAfterMs, 60_000);

    // Strike 3 -> 120_000 ms
    now += 60_000;
    const l3 = failRound();
    assert.equal(l3.statusCode, 429);
    assert.equal(l3.scope, 'ip');
    assert.equal(l3.retryAfterMs, 120_000);

    // Strike 4 -> 300_000 ms
    now += 120_000;
    const l4 = failRound();
    assert.equal(l4.statusCode, 429);
    assert.equal(l4.scope, 'ip');
    assert.equal(l4.retryAfterMs, 300_000);

    // Strike 5 -> capped at 300_000 ms
    now += 300_000;
    const l5 = failRound();
    assert.equal(l5.retryAfterMs, 300_000);

    // After lock expires + 10 min quiet window -> strikes reset back to 30_000 ms
    now += 300_000 + 600_000;
    const afterQuiet = failRound();
    assert.equal(afterQuiet.retryAfterMs, 30_000);

    // Successful auth after lock expiry also resets strikes back to 30_000 ms
    now += 30_000;
    assert.equal(auth.verifyPin('739184', attackerIp).ok, true);
    const afterSuccess = failRound();
    assert.equal(afterSuccess.retryAfterMs, 30_000);
  });

  it('rotates 5-minute pairCode, expires after 300s, invalidates after single use, and avoids weak codes', () => {
    let now = 10_000_000;
    const events = [];
    const auth = new AuthManager({
      pin: '482917',
      nowFn: () => now,
      onAuditEvent: (ev) => events.push(ev),
    });

    assert.equal(DEFAULT_PAIR_CODE_TTL_MS, 300_000);
    const info1 = auth.getPairCodeInfo();
    assert.match(info1.pairCode, /^\d{6}$/);
    assert.equal(isWeakPin(info1.pairCode), false);
    assert.equal(info1.expiresAtMs, now + 300_000);
    assert.equal(info1.remainingMs, 300_000);

    // Advance 200s -> still valid
    now += 200_000;
    assert.equal(auth.getPairCodeInfo().remainingMs, 100_000);

    // Single-use verification succeeds and immediately rotates to a fresh strong code
    const v1 = auth.verifyPairCode(info1.pairCode, '10.21.35.10', {
      clientType: 'android',
      clientName: 'Phone-A',
    });
    assert.equal(v1.ok, true);
    assert.equal(v1.statusCode, 200);

    const info2 = auth.getPairCodeInfo();
    assert.notEqual(info2.pairCode, info1.pairCode);
    assert.equal(isWeakPin(info2.pairCode), false);
    assert.equal(info2.remainingMs, 300_000);

    // Replaying old single-use pairCode fails
    const replay = auth.verifyPairCode(info1.pairCode, '10.21.35.11');
    assert.equal(replay.ok, false);
    assert.equal(replay.statusCode, 401);
    assert.equal(replay.error, 'ERR_INVALID_PAIR_CODE');

    // Manual rotatePairCode produces new strong code
    const info3 = auth.rotatePairCode();
    assert.notEqual(info3.pairCode, info2.pairCode);
    assert.equal(isWeakPin(info3.pairCode), false);

    // Advance 300s -> expires with ERR_PAIR_CODE_EXPIRED
    now += 300_000;
    assert.equal(auth.getPairCodeInfo().remainingMs, 0);
    const expired = auth.verifyPairCode(info3.pairCode, '10.21.35.12');
    assert.equal(expired.ok, false);
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.error, 'ERR_PAIR_CODE_EXPIRED');

    // autoRotateIfExpired refreshes cleanly when requested by host UI
    const info4 = auth.getPairCodeInfo({ autoRotateIfExpired: true });
    assert.notEqual(info4.pairCode, info3.pairCode);
    assert.equal(info4.remainingMs, 300_000);

    // authenticatePairCode issues a valid session and consumes the pairCode
    const authRes = auth.authenticatePairCode(info4.pairCode, '10.21.35.13', {
      clientType: 'android',
      clientName: 'Phone-B',
    });
    assert.equal(authRes.ok, true);
    assert.ok(authRes.sessionToken);
    assert.ok(auth.validateToken(authRes.sessionToken));

    // Audit events must NEVER leak raw PIN, pairCode, or sessionToken
    const serialized = JSON.stringify(events);
    for (const secret of [
      '482917',
      info1.pairCode,
      info2.pairCode,
      info3.pairCode,
      info4.pairCode,
      authRes.sessionToken,
    ]) {
      assert.equal(serialized.includes(secret), false, `Audit leaked secret ${secret}`);
    }
  });

  it('disables fixed PIN when allowUnattendedFixedPin=false while supporting pairCode and trustedDeviceStore', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-auth-trust-'));
    let now = 50_000_000;
    const events = [];

    try {
      const store = new TrustedDeviceStore({
        filePath: path.join(tmpDir, 'trusted_devices.json'),
        nowFn: () => now,
      });
      const auth = new AuthManager({
        pin: '482917',
        allowUnattendedFixedPin: false,
        trustedDeviceStore: store,
        nowFn: () => now,
        onAuditEvent: (ev) => events.push(ev),
      });

      assert.equal(auth.isUnattendedFixedPinAllowed(), false);

      // Fixed PIN MUST return 403 ERR_FIXED_PIN_DISABLED
      const pinTry = auth.verifyPin('482917', '10.21.5.10');
      assert.equal(pinTry.ok, false);
      assert.equal(pinTry.statusCode, 403);
      assert.equal(pinTry.error, 'ERR_FIXED_PIN_DISABLED');

      const loginTry = auth.authenticatePin('482917', '10.21.5.10');
      assert.equal(loginTry.ok, false);
      assert.equal(loginTry.statusCode, 403);
      assert.equal(loginTry.error, 'ERR_FIXED_PIN_DISABLED');

      // Issue trusted device -> authenticateDeviceToken issues WS/Bearer session cleanly
      const issued = store.issueDevice({
        deviceId: 'dev-trusted-1',
        deviceName: 'Pixel-Test',
        deviceType: 'android',
        remoteIp: '10.21.5.20',
        hostId: 'host-1',
      });

      const tokAuth = auth.authenticateDeviceToken(
        issued.deviceId,
        issued.deviceToken,
        '10.21.5.21',
        { clientType: 'android', clientName: 'Pixel-Test' }
      );
      assert.equal(tokAuth.ok, true);
      assert.equal(tokAuth.statusCode, 200);
      assert.ok(tokAuth.sessionToken);
      assert.equal(tokAuth.session.deviceId, 'dev-trusted-1');
      assert.equal(store.getDevice('dev-trusted-1')?.lastIp, '10.21.5.21');

      // Revoking device + its sessions prevents reuse with 403 ERR_DEVICE_REVOKED
      store.revokeDevice('dev-trusted-1');
      const revokedTokens = auth.revokeDeviceSessions('dev-trusted-1');
      assert.deepEqual(revokedTokens, [tokAuth.sessionToken]);
      assert.equal(auth.validateToken(tokAuth.sessionToken), null);

      const postRevoke = auth.authenticateDeviceToken(
        issued.deviceId,
        issued.deviceToken,
        '10.21.5.21'
      );
      assert.equal(postRevoke.ok, false);
      assert.equal(postRevoke.statusCode, 403);
      assert.equal(postRevoke.error, 'ERR_DEVICE_REVOKED');

      // Wrong device token triggers brute-force lockout protection
      for (let i = 0; i < 4; i += 1) {
        const bad = auth.authenticateDeviceToken('dev-trusted-1', 'bad-tok', '10.21.5.99');
        assert.equal(bad.statusCode, 401);
        assert.equal(bad.error, 'ERR_INVALID_DEVICE_TOKEN');
      }
      const locked = auth.authenticateDeviceToken('dev-trusted-1', 'bad-tok', '10.21.5.99');
      assert.equal(locked.statusCode, 429);
      assert.equal(locked.error, 'ERR_AUTH_LOCKED');

      // Toggling allowUnattendedFixedPin back on allows fixed PIN again
      auth.setAllowUnattendedFixedPin(true);
      assert.equal(auth.verifyPin('482917', '10.21.5.10').ok, true);

      // Audit must never leak deviceToken or sessionToken
      const serialized = JSON.stringify(events);
      assert.equal(serialized.includes(issued.deviceToken), false);
      assert.equal(serialized.includes(tokAuth.sessionToken), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports campusrdp://v2/... pairing bundles with mac, pairCode, and expiresAt while keeping v1 intact', () => {
    const sampleSha = crypto.createHash('sha256').update('v2-cert').digest('hex');
    const exp = 1_800_000_300_000;
    const bundleV2 = createPairingBundleV2({
      hostId: 'host-dorm-9',
      hostName: 'DORM-DESKTOP',
      nics: [
        {
          ifIndex: 8,
          ipv4: '10.21.35.181',
          linkSpeedMbps: 1000,
          isWireless: false,
          mac: 'aa-bb-cc-dd-ee-ff',
        },
        {
          ifIndex: 63,
          ipv4: '198.18.0.1',
          linkSpeedMbps: 100000,
          description: 'Meta Tunnel',
          mac: '11-22-33-44-55-66',
        },
      ],
      httpsPort: 48443,
      udpPort: 48444,
      pairCode: '739184',
      expiresAt: exp,
      certSha256: sampleSha,
    });

    assert.deepEqual(bundleV2, {
      v: 2,
      hostId: 'host-dorm-9',
      hostName: 'DORM-DESKTOP',
      endpoints: [
        {
          ip: '10.21.35.181',
          httpsPort: 48443,
          udpPort: 48444,
          ifIndex: 8,
          linkSpeedMbps: 1000,
          kind: 'ethernet',
        },
      ],
      httpsPort: 48443,
      udpPort: 48444,
      certSha256: sampleSha,
      pairCode: '739184',
      expiresAt: exp,
      mac: 'AA:BB:CC:DD:EE:FF',
    });

    const uriV2 = serializeBundleUri(bundleV2);
    assert.ok(uriV2.startsWith('campusrdp://v2/'));
    assert.deepEqual(parseBundleInput(uriV2), bundleV2);

    const connectUriV2 = `campusrdp://v2/connect?d=${uriV2.slice('campusrdp://v2/'.length)}`;
    assert.deepEqual(parseBundleInput(connectUriV2), bundleV2);

    assert.equal(isBundleExpired(bundleV2, exp - 1), false);
    assert.equal(isBundleExpired(bundleV2, exp), true);
    assert.throws(
      () => parseBundleInput(uriV2, { rejectExpired: true, nowMs: exp }),
      (err) => err.code === 'ERR_BUNDLE_EXPIRED'
    );

    // Rejects version mismatch (v1 URI wrapping v2 payload)
    const fakeV1Uri = `campusrdp://v1/${uriV2.slice('campusrdp://v2/'.length)}`;
    assert.throws(() => parseBundleInput(fakeV1Uri), (err) => err.code === 'ERR_INVALID_BUNDLE');

    // Rejects invalid MAC format
    assert.throws(() => normalizeMacAddress('not-a-mac'), (err) => err.code === 'ERR_INVALID_BUNDLE');
    assert.equal(normalizeMacAddress(null), null);

    // v1 still defaults cleanly when v/pairCode are omitted
    const bundleV1 = createPairingBundle({
      hostId: 'h1',
      hostName: 'H1',
      nics: [{ ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100 }],
      pin: '482917',
      certSha256: sampleSha,
    });
    assert.equal(bundleV1.v, 1);
    assert.ok(serializeBundleUri(bundleV1).startsWith('campusrdp://v1/'));
  });
});
