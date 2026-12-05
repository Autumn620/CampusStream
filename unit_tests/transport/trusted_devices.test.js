import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TrustedDeviceStore,
  resolveDefaultTrustedDevicesPath,
} from '../../transport/trusted_devices.js';

describe('transport/trusted_devices', () => {
  it('resolveDefaultTrustedDevicesPath respects LOCALAPPDATA and falls back to ~/.campusstream', () => {
    const prev = process.env.LOCALAPPDATA;
    try {
      process.env.LOCALAPPDATA = path.join(os.tmpdir(), 'custom-localappdata');
      assert.equal(
        resolveDefaultTrustedDevicesPath(),
        path.join(process.env.LOCALAPPDATA, 'CampusStream', 'trusted_devices.json')
      );

      delete process.env.LOCALAPPDATA;
      assert.equal(
        resolveDefaultTrustedDevicesPath(),
        path.join(os.homedir(), '.campusstream', 'CampusStream', 'trusted_devices.json')
      );
    } finally {
      if (prev === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prev;
    }
  });

  it('issues 256-bit device tokens hashed via scrypt without ever storing plaintext token on disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-trusted-dev-'));
    const filePath = path.join(tmpDir, 'nested', 'trusted_devices.json');
    let now = 1_700_000_000_000;

    try {
      const store = new TrustedDeviceStore({ filePath, nowFn: () => now });
      const issued = store.issueDevice({
        deviceId: 'dev-android-1',
        deviceName: 'Xiaomi 14',
        deviceType: 'android',
        remoteIp: '::ffff:10.21.35.42%eth0',
        hostId: 'host-pc-1',
      });

      assert.equal(issued.deviceId, 'dev-android-1');
      assert.ok(typeof issued.deviceToken === 'string' && issued.deviceToken.length >= 43);
      assert.deepEqual(issued.record, {
        deviceId: 'dev-android-1',
        deviceName: 'Xiaomi 14',
        deviceType: 'android',
        hostId: 'host-pc-1',
        createdAt: 1_700_000_000_000,
        lastSeenAt: 1_700_000_000_000,
        lastIp: '10.21.35.42',
        revoked: false,
      });

      // Plaintext token MUST NEVER exist anywhere on disk or in public record
      const rawDisk = fs.readFileSync(filePath, 'utf8');
      assert.equal(rawDisk.includes(issued.deviceToken), false);
      const parsedDisk = JSON.parse(rawDisk);
      assert.equal(parsedDisk.devices.length, 1);
      assert.match(parsedDisk.devices[0].tokenSalt, /^[0-9a-f]{32}$/);
      assert.match(parsedDisk.devices[0].tokenHash, /^[0-9a-f]{128}$/);
      assert.equal('deviceToken' in parsedDisk.devices[0], false);

      // No leftover .tmp files from atomic rename
      const dirFiles = fs.readdirSync(path.dirname(filePath));
      assert.deepEqual(dirFiles, ['trusted_devices.json']);

      // Reload from disk and verify constant-time verification updates lastSeenAt + lastIp
      now += 60_000;
      const reloaded = new TrustedDeviceStore({ filePath, nowFn: () => now });
      const ok = reloaded.verifyDevice('dev-android-1', issued.deviceToken, '::ffff:10.21.161.99');
      assert.equal(ok.ok, true);
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.device.lastSeenAt, 1_700_000_060_000);
      assert.equal(ok.device.lastIp, '10.21.161.99');

      // Persisted on disk after verifyDevice
      const reloadedAgain = new TrustedDeviceStore({ filePath, nowFn: () => now });
      assert.equal(reloadedAgain.getDevice('dev-android-1')?.lastIp, '10.21.161.99');
      assert.equal(reloadedAgain.getDevice('dev-android-1')?.lastSeenAt, 1_700_000_060_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid tokens with 401, revoked devices with 403 ERR_DEVICE_REVOKED, and supports list/revokeAll', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-trusted-rev-'));
    const filePath = path.join(tmpDir, 'trusted_devices.json');
    let now = 2_000_000;

    try {
      const store = new TrustedDeviceStore({ filePath, nowFn: () => now });
      const d1 = store.issueDevice({
        deviceName: 'Phone-1',
        deviceType: 'android',
        remoteIp: '10.21.1.10',
        hostId: 'h1',
      });
      now += 1000;
      const d2 = store.issueDevice({
        deviceName: 'Laptop-2',
        deviceType: 'windows',
        remoteIp: '10.21.1.20',
        hostId: 'h1',
      });

      assert.equal(store.listDevices().length, 2);
      assert.equal(store.listDevices()[0].deviceId, d2.deviceId);

      // Invalid tokens / unknown devices -> 401 ERR_INVALID_DEVICE_TOKEN
      for (const bad of [
        ['unknown-id', d1.deviceToken],
        [d1.deviceId, 'wrong-token-value'],
        [d1.deviceId, ''],
        ['', d1.deviceToken],
        [null, null],
      ]) {
        const res = store.verifyDevice(bad[0], bad[1], '10.21.1.50');
        assert.equal(res.ok, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.error, 'ERR_INVALID_DEVICE_TOKEN');
      }

      // Revoke d1 -> valid token now gets 403 ERR_DEVICE_REVOKED, wrong token still gets 401
      const revRes = store.revokeDevice(d1.deviceId);
      assert.equal(revRes.ok, true);
      assert.equal(revRes.revoked, true);
      assert.equal(store.getDevice(d1.deviceId)?.revoked, true);
      assert.equal(store.listDevices({ includeRevoked: false }).length, 1);

      const revokedAttempt = store.verifyDevice(d1.deviceId, d1.deviceToken, '10.21.1.10');
      assert.equal(revokedAttempt.ok, false);
      assert.equal(revokedAttempt.statusCode, 403);
      assert.equal(revokedAttempt.error, 'ERR_DEVICE_REVOKED');

      const wrongTokenOnRevoked = store.verifyDevice(d1.deviceId, 'wrong-token', '10.21.1.10');
      assert.equal(wrongTokenOnRevoked.ok, false);
      assert.equal(wrongTokenOnRevoked.statusCode, 401);
      assert.equal(wrongTokenOnRevoked.error, 'ERR_INVALID_DEVICE_TOKEN');

      // Reload verifies revocation persisted
      const reloaded = new TrustedDeviceStore({ filePath, nowFn: () => now });
      assert.equal(
        reloaded.verifyDevice(d1.deviceId, d1.deviceToken, '10.21.1.10').error,
        'ERR_DEVICE_REVOKED'
      );
      assert.equal(reloaded.verifyDevice(d2.deviceId, d2.deviceToken, '10.21.1.20').ok, true);

      // revokeAll revokes remaining active devices
      const allRev = reloaded.revokeAll();
      assert.equal(allRev.ok, true);
      assert.equal(allRev.revokedCount, 1);
      assert.equal(
        reloaded.verifyDevice(d2.deviceId, d2.deviceToken, '10.21.1.20').error,
        'ERR_DEVICE_REVOKED'
      );
      assert.equal(reloaded.revokeDevice('missing-id').ok, false);
      assert.equal(reloaded.removeDevice(d1.deviceId), true);
      assert.equal(reloaded.getDevice(d1.deviceId), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers gracefully when trusted_devices.json is corrupt JSON', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-trusted-corrupt-'));
    const filePath = path.join(tmpDir, 'trusted_devices.json');
    try {
      fs.writeFileSync(filePath, '{not valid json', 'utf8');
      const store = new TrustedDeviceStore({ filePath });
      assert.deepEqual(store.listDevices(), []);
      const issued = store.issueDevice({ deviceName: 'Recovered' });
      assert.equal(store.verifyDevice(issued.deviceId, issued.deviceToken).ok, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
