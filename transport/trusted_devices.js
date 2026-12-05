import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function normalizeRemoteIp(remoteAddress) {
  if (!remoteAddress || typeof remoteAddress !== 'string') return '';
  let ip = remoteAddress.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

export function resolveDefaultTrustedDevicesPath() {
  const baseDir = process.env.LOCALAPPDATA || path.join(os.homedir(), '.campusstream');
  return path.join(baseDir, 'CampusStream', 'trusted_devices.json');
}

function toPublicDeviceRecord(record) {
  if (!record) return null;
  return {
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    deviceType: record.deviceType,
    hostId: record.hostId,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    lastIp: record.lastIp,
    revoked: Boolean(record.revoked),
  };
}

function normalizeStoredRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() : '';
  const tokenSalt = typeof raw.tokenSalt === 'string' ? raw.tokenSalt : '';
  const tokenHash = typeof raw.tokenHash === 'string' ? raw.tokenHash : '';
  if (!deviceId || !tokenSalt || !tokenHash) return null;

  return {
    deviceId,
    deviceName: String(raw.deviceName || 'Unknown Device'),
    deviceType: String(raw.deviceType || raw.platform || 'unknown'),
    tokenSalt,
    tokenHash,
    hostId: raw.hostId ? String(raw.hostId) : '',
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
    lastSeenAt: Number.isFinite(Number(raw.lastSeenAt)) ? Number(raw.lastSeenAt) : 0,
    lastIp: normalizeRemoteIp(raw.lastIp || ''),
    revoked: Boolean(raw.revoked),
  };
}

function hashDeviceToken(token, salt) {
  return crypto.scryptSync(String(token), String(salt), 64).toString('hex');
}

export class TrustedDeviceStore {
  constructor({ filePath = null, nowFn = () => Date.now() } = {}) {
    this.filePath = filePath ? path.resolve(String(filePath)) : resolveDefaultTrustedDevicesPath();
    this._nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this._devices = new Map();
    this._load();
  }

  _load() {
    this._devices.clear();
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    let parsed;
    try {
      const rawText = fs.readFileSync(this.filePath, 'utf8');
      if (!rawText.trim()) return;
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.devices)
        ? parsed.devices
        : [];
    for (const entry of list) {
      const normalized = normalizeStoredRecord(entry);
      if (normalized) {
        this._devices.set(normalized.deviceId, normalized);
      }
    }
  }

  _persist() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = {
      version: 1,
      devices: Array.from(this._devices.values()),
    };
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  issueDevice({
    deviceId = null,
    deviceName = 'Campus Device',
    deviceType = 'unknown',
    platform = null,
    remoteIp = '',
    ip = '',
    hostId = '',
  } = {}) {
    const resolvedId =
      typeof deviceId === 'string' && deviceId.trim().length > 0
        ? deviceId.trim()
        : crypto.randomUUID();
    const resolvedName =
      typeof deviceName === 'string' && deviceName.trim().length > 0
        ? deviceName.trim()
        : 'Campus Device';
    const resolvedType = String(deviceType || platform || 'unknown').trim() || 'unknown';
    const resolvedIp = normalizeRemoteIp(remoteIp || ip || '');
    const resolvedHostId = hostId !== undefined && hostId !== null ? String(hostId) : '';

    const now = this._nowFn();
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    const tokenSalt = crypto.randomBytes(16).toString('hex');
    const tokenHash = hashDeviceToken(deviceToken, tokenSalt);

    const existing = this._devices.get(resolvedId);
    const record = {
      deviceId: resolvedId,
      deviceName: resolvedName,
      deviceType: resolvedType,
      tokenSalt,
      tokenHash,
      hostId: resolvedHostId,
      createdAt: existing?.createdAt || now,
      lastSeenAt: now,
      lastIp: resolvedIp,
      revoked: false,
    };

    this._devices.set(resolvedId, record);
    this._persist();

    return {
      deviceId: resolvedId,
      deviceToken,
      record: toPublicDeviceRecord(record),
    };
  }

  verifyDevice(deviceId, deviceToken, remoteIp = '') {
    if (
      typeof deviceId !== 'string' ||
      !deviceId.trim() ||
      typeof deviceToken !== 'string' ||
      !deviceToken
    ) {
      return { ok: false, statusCode: 401, error: 'ERR_INVALID_DEVICE_TOKEN' };
    }

    const record = this._devices.get(deviceId.trim());
    if (!record) {
      return { ok: false, statusCode: 401, error: 'ERR_INVALID_DEVICE_TOKEN' };
    }

    let expected;
    let derived;
    try {
      expected = Buffer.from(record.tokenHash, 'hex');
      derived = crypto.scryptSync(deviceToken, record.tokenSalt, 64);
    } catch {
      return { ok: false, statusCode: 401, error: 'ERR_INVALID_DEVICE_TOKEN' };
    }

    if (expected.length === 0 || derived.length !== expected.length) {
      return { ok: false, statusCode: 401, error: 'ERR_INVALID_DEVICE_TOKEN' };
    }
    if (!crypto.timingSafeEqual(derived, expected)) {
      return { ok: false, statusCode: 401, error: 'ERR_INVALID_DEVICE_TOKEN' };
    }

    if (record.revoked) {
      return { ok: false, statusCode: 403, error: 'ERR_DEVICE_REVOKED' };
    }

    record.lastSeenAt = this._nowFn();
    const normalizedIp = normalizeRemoteIp(remoteIp);
    if (normalizedIp) {
      record.lastIp = normalizedIp;
    }
    this._persist();

    return {
      ok: true,
      statusCode: 200,
      device: toPublicDeviceRecord(record),
    };
  }

  touchDeviceSeen(deviceId, remoteIp = '') {
    if (typeof deviceId !== 'string' || !deviceId.trim()) return null;
    const record = this._devices.get(deviceId.trim());
    if (!record || record.revoked) return null;
    record.lastSeenAt = this._nowFn();
    const normalizedIp = normalizeRemoteIp(remoteIp);
    if (normalizedIp) {
      record.lastIp = normalizedIp;
    }
    this._persist();
    return toPublicDeviceRecord(record);
  }

  listDevices({ includeRevoked = true } = {}) {
    const out = [];
    for (const rec of this._devices.values()) {
      if (!includeRevoked && rec.revoked) continue;
      out.push(toPublicDeviceRecord(rec));
    }
    out.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return out;
  }

  getDevice(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId.trim()) return null;
    const rec = this._devices.get(deviceId.trim());
    return toPublicDeviceRecord(rec);
  }

  revokeDevice(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId.trim()) {
      return { ok: false, error: 'ERR_DEVICE_NOT_FOUND' };
    }
    const rec = this._devices.get(deviceId.trim());
    if (!rec) {
      return { ok: false, error: 'ERR_DEVICE_NOT_FOUND' };
    }
    rec.revoked = true;
    this._persist();
    return { ok: true, deviceId: rec.deviceId, revoked: true, device: toPublicDeviceRecord(rec) };
  }

  revokeAll() {
    let revokedCount = 0;
    for (const rec of this._devices.values()) {
      if (!rec.revoked) {
        rec.revoked = true;
        revokedCount += 1;
      }
    }
    if (revokedCount > 0) {
      this._persist();
    }
    return { ok: true, revokedCount };
  }

  removeDevice(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId.trim()) return false;
    const deleted = this._devices.delete(deviceId.trim());
    if (deleted) {
      this._persist();
    }
    return deleted;
  }
}
