import crypto from 'node:crypto';
import {
  generatePin,
  hashPin,
  verifyPinHash,
  verifyPinConstantTime,
} from '../network/index.js';
import { normalizeRemoteIp } from './trusted_devices.js';

export { normalizeRemoteIp };

export const DEFAULT_PAIR_CODE_TTL_MS = 300_000;

export function isLoopbackIp(remoteAddress) {
  const ip = normalizeRemoteIp(remoteAddress);
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

const COMMON_WEAK_PINS = new Set([
  '012345',
  '123456',
  '234567',
  '345678',
  '456789',
  '567890',
  '987654',
  '876543',
  '765432',
  '654321',
  '543210',
  '098765',
  '112233',
  '223344',
  '334455',
  '445566',
  '556677',
  '667788',
  '778899',
  '889900',
  '001122',
  '998877',
  '887766',
  '776655',
  '665544',
  '554433',
  '443322',
  '332211',
  '221100',
  '121212',
  '232323',
  '131313',
  '101010',
  '202020',
  '696969',
  '123123',
  '456456',
  '789789',
  '321321',
  '654654',
  '111222',
  '222333',
  '666888',
  '888666',
  '000111',
  '111000',
  '520131',
  '520520',
  '131420',
  '131452',
  '123321',
  '258025',
  '147258',
  '147852',
  '369258',
  '159357',
  '753951',
  '951753',
]);

export function isWeakPin(pin) {
  if (typeof pin !== 'string') return true;
  if (pin !== pin.trim() || /\s/.test(pin)) return true;
  if (pin.length < 6) return true;
  if (/^(.)\1+$/.test(pin)) return true;
  if (COMMON_WEAK_PINS.has(pin)) return true;
  if (/^(.{2})\1+$/.test(pin) || /^(.{3})\1+$/.test(pin)) return true;
  if (/^(\d)\1(\d)\2(\d)\3$/.test(pin) || /^(\d)\1\1(\d)\2\2$/.test(pin)) return true;

  let isAscChar = true;
  let isDescChar = true;
  for (let i = 1; i < pin.length; i += 1) {
    const diff = pin.charCodeAt(i) - pin.charCodeAt(i - 1);
    if (diff !== 1) isAscChar = false;
    if (diff !== -1) isDescChar = false;
  }
  if (isAscChar || isDescChar) return true;

  if (/^\d+$/.test(pin)) {
    let isModAsc = true;
    let isModDesc = true;
    for (let i = 1; i < pin.length; i += 1) {
      const d = (Number(pin[i]) - Number(pin[i - 1]) + 10) % 10;
      if (d !== 1) isModAsc = false;
      if (d !== 9) isModDesc = false;
    }
    if (isModAsc || isModDesc) return true;
  }

  return false;
}

export function generateStrongPin(digits = 6) {
  if (!Number.isInteger(digits) || digits < 4 || digits > 12) {
    throw new Error(`digits must be an integer between 4 and 12, got ${digits}`);
  }
  if (digits < 6) {
    return generatePin(digits);
  }
  for (let i = 0; i < 128; i += 1) {
    const candidate = generatePin(digits);
    if (!isWeakPin(candidate)) {
      return candidate;
    }
  }
  throw new Error('Failed to generate non-weak PIN');
}

const DEFAULT_LOCK_MULTIPLIERS = Object.freeze([1, 2, 4, 10]);

export class AuthManager {
  constructor({
    pin = null,
    pinDigits = 6,
    pinTtlMs = null,
    pairCode = null,
    pairCodeDigits = 6,
    pairCodeTtlMs = DEFAULT_PAIR_CODE_TTL_MS,
    allowUnattendedFixedPin = true,
    trustedDeviceStore = null,
    sessionTtlMs = 12 * 3600_000,
    slidingSession = true,
    maxFailures = 5,
    failureWindowMs = 60_000,
    lockDurationMs = 30_000,
    maxLockDurationMs = 300_000,
    strikeResetQuietMs = 10 * 60_000,
    globalMaxFailures = 15,
    globalFailureWindowMs = 60_000,
    globalLockDurationMs = 120_000,
    onAuditEvent = null,
    rejectWeakPin = false,
    nowFn = () => Date.now(),
  } = {}) {
    this._nowFn = nowFn;
    this._sessionTtlMs = Math.max(1000, Number(sessionTtlMs) || 12 * 3600_000);
    this.sessionTtlMs = this._sessionTtlMs;
    this.slidingSession = slidingSession !== false;
    this._maxFailures = Math.max(1, Number(maxFailures) || 5);
    this._failureWindowMs = Math.max(1000, Number(failureWindowMs) || 60_000);
    this._lockDurationMs = Math.max(1000, Number(lockDurationMs) || 30_000);
    this._maxLockDurationMs = Math.max(
      this._lockDurationMs,
      Number(maxLockDurationMs) || 300_000
    );
    this._strikeResetQuietMs = Math.max(1000, Number(strikeResetQuietMs) || 10 * 60_000);
    this._globalMaxFailures = Math.max(1, Number(globalMaxFailures) || 15);
    this._globalFailureWindowMs = Math.max(1000, Number(globalFailureWindowMs) || 60_000);
    this._globalLockDurationMs = Math.max(1000, Number(globalLockDurationMs) || 120_000);
    this._onAuditEvent = typeof onAuditEvent === 'function' ? onAuditEvent : null;
    this._rejectWeakPin = Boolean(rejectWeakPin);
    this._allowUnattendedFixedPin = allowUnattendedFixedPin !== false;
    this._trustedDeviceStore = trustedDeviceStore || null;

    let parsedPinTtlMs = null;
    if (pinTtlMs !== undefined && pinTtlMs !== null && pinTtlMs !== '') {
      const numPinTtl = Number(pinTtlMs);
      if (!Number.isFinite(numPinTtl) || numPinTtl < 0) {
        throw new Error(`Invalid pinTtlMs: ${pinTtlMs}`);
      }
      if (numPinTtl > 0) {
        parsedPinTtlMs = numPinTtl;
      }
    }
    this._pinTtlMs = parsedPinTtlMs;
    this._pinCreatedAtMs = this._nowFn();
    this._pinExpiresAtMs = parsedPinTtlMs !== null ? this._pinCreatedAtMs + parsedPinTtlMs : null;

    const hasExplicitPin = pin !== undefined && pin !== null && String(pin).trim().length > 0;
    const resolvedPin = hasExplicitPin ? String(pin).trim() : generateStrongPin(pinDigits);

    if (resolvedPin.length < 4) {
      throw new Error('PIN must be at least 4 characters');
    }
    if (this._rejectWeakPin && isWeakPin(resolvedPin)) {
      const err = new Error('PIN is too weak');
      err.code = 'ERR_WEAK_PIN';
      throw err;
    }

    this._pin = resolvedPin;
    this._pinHash = hashPin(resolvedPin);

    const parsedPairTtlMs = Number(pairCodeTtlMs);
    if (!Number.isFinite(parsedPairTtlMs) || parsedPairTtlMs <= 0) {
      throw new Error(`Invalid pairCodeTtlMs: ${pairCodeTtlMs}`);
    }
    this._pairCodeDigits = pairCodeDigits;
    this._pairCodeTtlMs = parsedPairTtlMs;
    const hasExplicitPairCode =
      pairCode !== undefined && pairCode !== null && String(pairCode).trim().length > 0;
    const initialPairCode = hasExplicitPairCode
      ? String(pairCode).trim()
      : generateStrongPin(pairCodeDigits);
    if (initialPairCode.length < 4) {
      throw new Error('Pair code must be at least 4 characters');
    }
    if (this._rejectWeakPin && isWeakPin(initialPairCode)) {
      const err = new Error('Pair code is too weak');
      err.code = 'ERR_WEAK_PIN';
      throw err;
    }
    this._pairCode = initialPairCode;
    this._pairCodeHash = hashPin(initialPairCode);
    this._pairCodeCreatedAtMs = this._pinCreatedAtMs;
    this._pairCodeExpiresAtMs = this._pairCodeCreatedAtMs + this._pairCodeTtlMs;

    this._sessions = new Map();
    this._failuresByIp = new Map();
    this._globalFailureTimestamps = [];
    this._globalLockedUntilMs = 0;
  }

  getPin() {
    return this._pin;
  }

  isUnattendedFixedPinAllowed() {
    return this._allowUnattendedFixedPin;
  }

  setAllowUnattendedFixedPin(enabled) {
    this._allowUnattendedFixedPin = Boolean(enabled);
    return this._allowUnattendedFixedPin;
  }

  getTrustedDeviceStore() {
    return this._trustedDeviceStore;
  }

  setTrustedDeviceStore(store) {
    this._trustedDeviceStore = store || null;
  }

  getPairCodeInfo({ autoRotateIfExpired = false } = {}) {
    const now = this._nowFn();
    if (autoRotateIfExpired && now >= this._pairCodeExpiresAtMs) {
      return this.rotatePairCode();
    }
    const remainingMs = Math.max(0, this._pairCodeExpiresAtMs - now);
    return {
      pairCode: this._pairCode,
      expiresAtMs: this._pairCodeExpiresAtMs,
      remainingMs,
    };
  }

  rotatePairCode({ pairCode = null } = {}) {
    const now = this._nowFn();
    const prev = this._pairCode;
    let nextCode;
    if (pairCode !== undefined && pairCode !== null && String(pairCode).trim().length > 0) {
      nextCode = String(pairCode).trim();
      if (nextCode.length < 4) {
        throw new Error('Pair code must be at least 4 characters');
      }
      if (this._rejectWeakPin && isWeakPin(nextCode)) {
        const err = new Error('Pair code is too weak');
        err.code = 'ERR_WEAK_PIN';
        throw err;
      }
    } else {
      for (let i = 0; i < 32; i += 1) {
        const cand = generateStrongPin(this._pairCodeDigits);
        if (cand !== prev) {
          nextCode = cand;
          break;
        }
      }
      if (!nextCode) {
        nextCode = generateStrongPin(this._pairCodeDigits);
      }
    }

    this._pairCode = nextCode;
    this._pairCodeHash = hashPin(nextCode);
    this._pairCodeCreatedAtMs = now;
    this._pairCodeExpiresAtMs = now + this._pairCodeTtlMs;
    this._emitAudit('pair_code_rotated', {
      now,
      remoteIp: '127.0.0.1',
      clientType: 'host',
      clientName: '',
      reason: '',
    });
    return this.getPairCodeInfo();
  }

  _pruneExpiredSessions(now = this._nowFn()) {
    for (const [token, sess] of this._sessions.entries()) {
      if (sess.expiresAtMs <= now) {
        this._sessions.delete(token);
      }
    }
  }

  _emitAudit(
    event,
    {
      now = this._nowFn(),
      remoteIp = '',
      clientType = '',
      clientName = '',
      reason = '',
      ...extra
    } = {}
  ) {
    if (!this._onAuditEvent) return;
    const normalized = normalizeRemoteIp(remoteIp);
    const payload = {
      ts: new Date(now).toISOString(),
      event: String(event),
      remoteIp: normalized || (remoteIp === 'unknown' ? 'unknown' : ''),
      clientType: String(clientType || ''),
      clientName: String(clientName || ''),
      reason: String(reason || ''),
    };
    if (extra.scope) payload.scope = String(extra.scope);
    if (extra.deviceId) payload.deviceId = String(extra.deviceId);
    if (extra.authMethod) payload.authMethod = String(extra.authMethod);
    if (extra.retryAfterMs !== undefined) payload.retryAfterMs = Number(extra.retryAfterMs);
    if (extra.remainingAttempts !== undefined) {
      payload.remainingAttempts = Number(extra.remainingAttempts);
    }
    try {
      this._onAuditEvent(payload);
    } catch {
      // ignore audit callback errors
    }
  }

  _computeIpLockDurationMs(strikes) {
    const idx = Math.min(Math.max(1, strikes) - 1, DEFAULT_LOCK_MULTIPLIERS.length - 1);
    const scaled = this._lockDurationMs * DEFAULT_LOCK_MULTIPLIERS[idx];
    return Math.min(this._maxLockDurationMs, scaled);
  }

  _pruneGlobalFailures(now = this._nowFn()) {
    if (this._globalLockedUntilMs > 0 && now >= this._globalLockedUntilMs) {
      this._globalLockedUntilMs = 0;
      this._globalFailureTimestamps = [];
      return;
    }
    const cutoff = now - this._globalFailureWindowMs;
    while (
      this._globalFailureTimestamps.length > 0 &&
      this._globalFailureTimestamps[0] <= cutoff
    ) {
      this._globalFailureTimestamps.shift();
    }
  }

  _getIpFailureState(ip, now = this._nowFn()) {
    const key = normalizeRemoteIp(ip) || 'unknown';
    let state = this._failuresByIp.get(key);
    if (!state) {
      state = {
        count: 0,
        firstFailureAtMs: 0,
        lockedUntilMs: 0,
        strikes: 0,
        lastAttemptAtMs: 0,
      };
      this._failuresByIp.set(key, state);
    }
    if (state.lockedUntilMs > 0 && now >= state.lockedUntilMs) {
      state.count = 0;
      state.firstFailureAtMs = 0;
      state.lockedUntilMs = 0;
    }
    if (
      state.lockedUntilMs === 0 &&
      state.strikes > 0 &&
      state.lastAttemptAtMs > 0 &&
      now - state.lastAttemptAtMs >= this._strikeResetQuietMs
    ) {
      state.strikes = 0;
      state.count = 0;
      state.firstFailureAtMs = 0;
    } else if (
      state.firstFailureAtMs > 0 &&
      now - state.firstFailureAtMs > this._failureWindowMs &&
      state.lockedUntilMs === 0
    ) {
      state.count = 0;
      state.firstFailureAtMs = 0;
    }
    return { key, state };
  }

  _checkActiveLocks(remoteIp, meta, now) {
    this._pruneGlobalFailures(now);
    const { key, state } = this._getIpFailureState(remoteIp, now);

    if (this._globalLockedUntilMs > now) {
      const retryAfterMs = this._globalLockedUntilMs - now;
      this._emitAudit('auth_locked', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        deviceId: meta?.deviceId,
        reason: 'ERR_AUTH_LOCKED_GLOBAL',
        scope: 'global',
        retryAfterMs,
      });
      return {
        locked: true,
        key,
        state,
        response: {
          ok: false,
          statusCode: 429,
          error: 'ERR_AUTH_LOCKED',
          scope: 'global',
          retryAfterMs,
          remainingAttempts: 0,
        },
      };
    }

    if (state.lockedUntilMs > now) {
      state.lastAttemptAtMs = now;
      const retryAfterMs = state.lockedUntilMs - now;
      this._emitAudit('auth_locked', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        deviceId: meta?.deviceId,
        reason: 'ERR_AUTH_LOCKED_IP',
        scope: 'ip',
        retryAfterMs,
      });
      return {
        locked: true,
        key,
        state,
        response: {
          ok: false,
          statusCode: 429,
          error: 'ERR_AUTH_LOCKED',
          scope: 'ip',
          retryAfterMs,
          remainingAttempts: 0,
        },
      };
    }

    return { locked: false, key, state };
  }

  _recordAuthFailure(key, state, meta, now, failureErrorCode) {
    if (state.count === 0) {
      state.firstFailureAtMs = now;
    }
    state.count += 1;
    state.lastAttemptAtMs = now;
    this._globalFailureTimestamps.push(now);

    const globalTriggered = this._globalFailureTimestamps.length >= this._globalMaxFailures;
    const ipTriggered = state.count >= this._maxFailures;

    if (ipTriggered) {
      state.strikes += 1;
      const ipLockMs = this._computeIpLockDurationMs(state.strikes);
      state.lockedUntilMs = now + ipLockMs;
      if (!globalTriggered) {
        this._emitAudit('auth_locked', {
          now,
          remoteIp: key,
          clientType: meta?.clientType,
          clientName: meta?.clientName,
          deviceId: meta?.deviceId,
          reason: 'ERR_AUTH_LOCKED_IP',
          scope: 'ip',
          retryAfterMs: ipLockMs,
        });
        return {
          ok: false,
          statusCode: 429,
          error: 'ERR_AUTH_LOCKED',
          scope: 'ip',
          retryAfterMs: ipLockMs,
          remainingAttempts: 0,
        };
      }
    }

    if (globalTriggered) {
      this._globalLockedUntilMs = now + this._globalLockDurationMs;
      this._emitAudit('auth_locked', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        deviceId: meta?.deviceId,
        reason: 'ERR_AUTH_LOCKED_GLOBAL',
        scope: 'global',
        retryAfterMs: this._globalLockDurationMs,
      });
      return {
        ok: false,
        statusCode: 429,
        error: 'ERR_AUTH_LOCKED',
        scope: 'global',
        retryAfterMs: this._globalLockDurationMs,
        remainingAttempts: 0,
      };
    }

    const remainingIp = Math.max(0, this._maxFailures - state.count);
    const remainingGlobal = Math.max(
      0,
      this._globalMaxFailures - this._globalFailureTimestamps.length
    );
    const remainingAttempts = Math.min(remainingIp, remainingGlobal);
    this._emitAudit('auth_fail', {
      now,
      remoteIp: key,
      clientType: meta?.clientType,
      clientName: meta?.clientName,
      deviceId: meta?.deviceId,
      reason: failureErrorCode,
      remainingAttempts,
    });
    return {
      ok: false,
      statusCode: 401,
      error: failureErrorCode,
      remainingAttempts,
    };
  }

  _verifySecretCode({
    candidate,
    expected,
    expectedHash,
    expiresAtMs,
    expiredErrorCode,
    invalidErrorCode,
    authMethod,
    remoteIp,
    meta,
    onMatch,
  }) {
    const now = this._nowFn();
    const lockCheck = this._checkActiveLocks(remoteIp, meta, now);
    if (lockCheck.locked) {
      return lockCheck.response;
    }
    const { key, state } = lockCheck;

    if (expiresAtMs !== null && expiresAtMs !== undefined && now >= expiresAtMs) {
      this._emitAudit('auth_fail', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        deviceId: meta?.deviceId,
        reason: expiredErrorCode,
      });
      return {
        ok: false,
        statusCode: 401,
        error: expiredErrorCode,
        remainingAttempts: Math.max(0, this._maxFailures - state.count),
      };
    }

    const candidateStr =
      candidate !== undefined && candidate !== null ? String(candidate) : '';
    const matched =
      candidateStr.length > 0 &&
      verifyPinConstantTime(candidateStr, expected) &&
      verifyPinHash(candidateStr, expectedHash);

    if (matched) {
      this._failuresByIp.delete(key);
      this._emitAudit('auth_success', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        deviceId: meta?.deviceId,
        authMethod,
        reason: '',
      });
      if (typeof onMatch === 'function') {
        onMatch();
      }
      return { ok: true, statusCode: 200 };
    }

    return this._recordAuthFailure(key, state, meta, now, invalidErrorCode);
  }

  verifyPin(candidatePin, remoteIp = 'unknown', meta = {}) {
    if (!this._allowUnattendedFixedPin) {
      const now = this._nowFn();
      const key = normalizeRemoteIp(remoteIp) || 'unknown';
      this._emitAudit('auth_fail', {
        now,
        remoteIp: key,
        clientType: meta?.clientType,
        clientName: meta?.clientName,
        reason: 'ERR_FIXED_PIN_DISABLED',
      });
      return {
        ok: false,
        statusCode: 403,
        error: 'ERR_FIXED_PIN_DISABLED',
      };
    }

    return this._verifySecretCode({
      candidate: candidatePin,
      expected: this._pin,
      expectedHash: this._pinHash,
      expiresAtMs: this._pinExpiresAtMs,
      expiredErrorCode: 'ERR_PIN_EXPIRED',
      invalidErrorCode: 'ERR_INVALID_PIN',
      authMethod: 'pin',
      remoteIp,
      meta,
    });
  }

  verifyPairCode(candidateCode, remoteIp = 'unknown', meta = {}) {
    const shouldConsume = meta?.consume !== false;
    return this._verifySecretCode({
      candidate: candidateCode,
      expected: this._pairCode,
      expectedHash: this._pairCodeHash,
      expiresAtMs: this._pairCodeExpiresAtMs,
      expiredErrorCode: 'ERR_PAIR_CODE_EXPIRED',
      invalidErrorCode: 'ERR_INVALID_PAIR_CODE',
      authMethod: 'pair_code',
      remoteIp,
      meta,
      onMatch: () => {
        if (shouldConsume) {
          this.rotatePairCode();
        }
      },
    });
  }

  issueSession({
    remoteIp = 'unknown',
    clientType = 'unknown',
    clientName = '',
    deviceId = null,
  } = {}) {
    const now = this._nowFn();
    this._pruneExpiredSessions(now);
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const session = {
      token: sessionToken,
      clientId: crypto.randomUUID(),
      deviceId: deviceId ? String(deviceId) : null,
      remoteIp: normalizeRemoteIp(remoteIp),
      clientType: String(clientType || 'unknown'),
      clientName: String(clientName || ''),
      createdAtMs: now,
      lastSeenMs: now,
      expiresAtMs: now + this._sessionTtlMs,
    };
    this._sessions.set(sessionToken, session);
    return session;
  }

  authenticatePin(candidatePin, remoteIp = 'unknown', meta = {}) {
    const res = this.verifyPin(candidatePin, remoteIp, meta);
    if (!res.ok) return res;
    const session = this.issueSession({ remoteIp, ...meta });
    return {
      ok: true,
      statusCode: 200,
      sessionToken: session.token,
      expiresAtMs: session.expiresAtMs,
      session,
    };
  }

  authenticatePairCode(candidateCode, remoteIp = 'unknown', meta = {}) {
    const res = this.verifyPairCode(candidateCode, remoteIp, meta);
    if (!res.ok) return res;
    const session = this.issueSession({ remoteIp, ...meta });
    return {
      ok: true,
      statusCode: 200,
      sessionToken: session.token,
      expiresAtMs: session.expiresAtMs,
      session,
    };
  }

  authenticateDeviceToken(deviceId, deviceToken, remoteIp = 'unknown', meta = {}) {
    const now = this._nowFn();
    const safeMeta = {
      ...meta,
      deviceId: deviceId !== undefined && deviceId !== null ? String(deviceId) : '',
    };
    const lockCheck = this._checkActiveLocks(remoteIp, safeMeta, now);
    if (lockCheck.locked) {
      return lockCheck.response;
    }
    const { key, state } = lockCheck;

    if (!this._trustedDeviceStore) {
      return this._recordAuthFailure(
        key,
        state,
        safeMeta,
        now,
        'ERR_INVALID_DEVICE_TOKEN'
      );
    }

    const verifyRes = this._trustedDeviceStore.verifyDevice(deviceId, deviceToken, remoteIp);
    if (!verifyRes.ok) {
      if (verifyRes.error === 'ERR_DEVICE_REVOKED') {
        this._emitAudit('auth_fail', {
          now,
          remoteIp: key,
          clientType: meta?.clientType,
          clientName: meta?.clientName,
          deviceId: safeMeta.deviceId,
          reason: 'ERR_DEVICE_REVOKED',
        });
        return {
          ok: false,
          statusCode: 403,
          error: 'ERR_DEVICE_REVOKED',
        };
      }
      return this._recordAuthFailure(
        key,
        state,
        safeMeta,
        now,
        'ERR_INVALID_DEVICE_TOKEN'
      );
    }

    this._failuresByIp.delete(key);
    const resolvedDeviceId = verifyRes.device?.deviceId || safeMeta.deviceId;
    const resolvedType = meta?.clientType || verifyRes.device?.deviceType || 'unknown';
    const resolvedName = meta?.clientName || verifyRes.device?.deviceName || '';
    const session = this.issueSession({
      remoteIp,
      clientType: resolvedType,
      clientName: resolvedName,
      deviceId: resolvedDeviceId,
    });
    this._emitAudit('auth_success', {
      now,
      remoteIp: key,
      clientType: resolvedType,
      clientName: resolvedName,
      deviceId: resolvedDeviceId,
      authMethod: 'device_token',
      reason: '',
    });
    return {
      ok: true,
      statusCode: 200,
      sessionToken: session.token,
      expiresAtMs: session.expiresAtMs,
      session,
      device: verifyRes.device,
    };
  }

  validateToken(token) {
    if (!token || typeof token !== 'string') return null;
    const now = this._nowFn();
    const session = this._sessions.get(token);
    if (!session) return null;
    if (session.expiresAtMs <= now) {
      this._sessions.delete(token);
      return null;
    }
    session.lastSeenMs = now;
    if (this.sessionTtlMs > 0 && this.slidingSession !== false) {
      session.expiresAtMs = Math.max(session.expiresAtMs, now + this.sessionTtlMs);
    }
    return session;
  }

  revokeToken(token) {
    if (!token || typeof token !== 'string') return false;
    return this._sessions.delete(token);
  }

  revokeDeviceSessions(deviceId) {
    if (!deviceId || typeof deviceId !== 'string') return [];
    const target = deviceId.trim();
    const revoked = [];
    for (const [token, sess] of this._sessions.entries()) {
      if (sess.deviceId === target) {
        this._sessions.delete(token);
        revoked.push(token);
      }
    }
    return revoked;
  }

  revokeAllSessions() {
    const tokens = Array.from(this._sessions.keys());
    this._sessions.clear();
    return tokens;
  }

  extractBearerToken(req) {
    const authHeader = req?.headers?.authorization;
    if (typeof authHeader !== 'string') return null;
    const m = authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
    return m ? m[1] : null;
  }

  isRequestAuthorized(req, { allowLoopback = true } = {}) {
    if (allowLoopback && isLoopbackIp(req?.socket?.remoteAddress)) {
      return { authorized: true, via: 'loopback', session: null };
    }
    const token = this.extractBearerToken(req);
    const session = this.validateToken(token);
    if (session) {
      return { authorized: true, via: 'bearer', session };
    }
    return { authorized: false, via: null, session: null };
  }
}
