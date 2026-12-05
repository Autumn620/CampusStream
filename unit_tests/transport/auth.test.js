import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AuthManager, generateStrongPin, isWeakPin } from '../../transport/auth.js';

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
});
