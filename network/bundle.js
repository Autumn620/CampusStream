import crypto from 'node:crypto';
import net from 'node:net';
import QRCode from 'qrcode';
import { classifyIpv4Address, isVirtualAdapterMetadata } from './nic_classifier.js';

function normalizeCertSha256(certSha256) {
  if (typeof certSha256 !== 'string') {
    const err = new Error('certSha256 must be a 64-character hex string');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  const normalized = certSha256.replace(/:/g, '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    const err = new Error(`Invalid certSha256 format: ${certSha256}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  return normalized;
}

function normalizePort(value, fieldName) {
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    const err = new Error(`Invalid ${fieldName}: ${value}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  return port;
}

export function normalizeMacAddress(mac) {
  if (mac === undefined || mac === null || mac === '') return null;
  if (typeof mac !== 'string') {
    const err = new Error('Invalid mac address: expected string');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  const hex = mac.replace(/[:\-.]/g, '').trim().toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) {
    const err = new Error(`Invalid mac address format: ${mac}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  return hex.match(/.{2}/g).join(':');
}

function tryNormalizeMac(mac) {
  try {
    return normalizeMacAddress(mac);
  } catch {
    return null;
  }
}

function extractMacFromNics(nics, endpoints) {
  const endpointIps = new Set(endpoints.map((ep) => ep.ip));
  const candidates = [];
  for (const nic of nics) {
    if (!nic || typeof nic !== 'object' || Array.isArray(nic)) continue;
    const ip = nic.ip ?? nic.ipv4;
    if (!ip || !endpointIps.has(ip)) continue;
    const normMac = tryNormalizeMac(nic.mac);
    if (!normMac) continue;
    const ep = endpoints.find((e) => e.ip === ip);
    if (ep?.kind === 'loopback') continue;
    candidates.push({ mac: normMac, isEthernet: ep?.kind === 'ethernet' });
  }
  const wired = candidates.find((c) => c.isEthernet);
  return wired ? wired.mac : candidates[0]?.mac || null;
}

function normalizeEndpoint(ep, defaultHttpsPort, defaultUdpPort, options) {
  if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
    return { ok: false, reason: 'INVALID_ENDPOINT' };
  }
  const ip = ep.ip ?? ep.ipv4;
  if (!net.isIPv4(ip)) {
    return { ok: false, reason: 'INVALID_IPV4' };
  }
  if (isVirtualAdapterMetadata(ep, options)) {
    return { ok: false, reason: 'VIRTUAL_ADAPTER' };
  }
  const cls = classifyIpv4Address(ip, options);
  if (!cls.allowed) {
    return { ok: false, reason: cls.reason };
  }
  const httpsPort = normalizePort(ep.httpsPort ?? defaultHttpsPort, 'httpsPort');
  const udpPort = normalizePort(ep.udpPort ?? defaultUdpPort, 'udpPort');
  const kind =
    ep.kind ??
    (cls.category === 'loopback'
      ? 'loopback'
      : ep.isWireless
        ? 'wifi'
        : 'ethernet');

  return {
    ok: true,
    endpoint: {
      ip,
      httpsPort,
      udpPort,
      ifIndex: Number(ep.ifIndex ?? 0),
      linkSpeedMbps: Math.round(Number(ep.linkSpeedMbps ?? 0)),
      kind,
    },
  };
}

export function generatePin(digits = 6) {
  if (!Number.isInteger(digits) || digits < 4 || digits > 12) {
    throw new Error(`digits must be an integer between 4 and 12, got ${digits}`);
  }
  return crypto.randomInt(0, 10 ** digits).toString().padStart(digits, '0');
}

export function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto
    .scryptSync(String(pin), salt, 32, { N: 4096, r: 8, p: 1 })
    .toString('hex');
  return { salt, hash };
}

export function verifyPinConstantTime(candidatePin, expectedPin) {
  if (typeof candidatePin !== 'string' && !(typeof candidatePin === 'number' && Number.isFinite(candidatePin))) return false;
  if (typeof expectedPin !== 'string' && !(typeof expectedPin === 'number' && Number.isFinite(expectedPin))) return false;
  const key = crypto.randomBytes(32);
  const a = crypto.createHmac('sha256', key).update(String(candidatePin), 'utf8').digest();
  const b = crypto.createHmac('sha256', key).update(String(expectedPin), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function verifyPinHash(candidatePin, stored) {
  if (typeof candidatePin !== 'string' && !(typeof candidatePin === 'number' && Number.isFinite(candidatePin))) return false;
  if (!stored || typeof stored !== 'object') return false;
  const { salt, hash } = stored;
  if (!salt || !hash || typeof salt !== 'string' || typeof hash !== 'string') return false;
  const derived = crypto.scryptSync(String(candidatePin), salt, 32, { N: 4096, r: 8, p: 1 });
  const expected = Buffer.from(hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function createPairingBundle({
  v = undefined,
  hostId,
  hostName,
  nics = [],
  httpsPort = 48443,
  udpPort = 48444,
  pin,
  pairCode,
  expiresAt,
  pairCodeTtlMs = 300_000,
  mac,
  certSha256,
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  allowCampusVpn = false,
}) {
  if (!hostId || typeof hostId !== 'string') {
    const err = new Error('hostId is required');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (!hostName || typeof hostName !== 'string') {
    const err = new Error('hostName is required');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  if (!Array.isArray(nics)) {
    const err = new Error('nics must be an array');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  const targetVersion =
    v !== undefined
      ? Number(v)
      : pairCode !== undefined || expiresAt !== undefined
        ? 2
        : 1;
  if (targetVersion !== 1 && targetVersion !== 2) {
    const err = new Error(`Unsupported bundle version: ${v}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  const normalizedSha = normalizeCertSha256(certSha256);
  const addrOpts = { allowLoopback, allowCgnat, allowWan, allowCampusVpn };
  const endpoints = [];
  const rejected = [];

  for (const nic of nics) {
    if (!nic || typeof nic !== 'object' || Array.isArray(nic)) {
      rejected.push({ ip: null, reason: 'INVALID_ENDPOINT' });
      continue;
    }
    const res = normalizeEndpoint(nic, httpsPort, udpPort, addrOpts);
    if (res.ok) {
      endpoints.push(res.endpoint);
    } else {
      rejected.push({ ip: nic.ip ?? nic.ipv4 ?? null, reason: res.reason });
    }
  }

  if (endpoints.length === 0) {
    const err = new Error('No valid campus endpoints available for pairing bundle');
    err.code = 'ERR_NO_VALID_ENDPOINTS';
    err.rejected = rejected;
    throw err;
  }

  if (targetVersion === 2) {
    const rawCode = pairCode !== undefined && pairCode !== null ? pairCode : pin;
    const finalPairCode =
      rawCode !== undefined && rawCode !== null ? String(rawCode) : generatePin(6);
    if (finalPairCode.length < 4) {
      const err = new Error('pairCode must be at least 4 characters');
      err.code = 'ERR_INVALID_BUNDLE';
      throw err;
    }

    let resolvedExpiresAt;
    if (expiresAt !== undefined && expiresAt !== null) {
      const numExp = Number(expiresAt);
      if (!Number.isFinite(numExp) || numExp <= 0) {
        const err = new Error(`Invalid expiresAt: ${expiresAt}`);
        err.code = 'ERR_INVALID_BUNDLE';
        throw err;
      }
      resolvedExpiresAt = numExp;
    } else {
      const ttl = Number(pairCodeTtlMs);
      const validTtl = Number.isFinite(ttl) && ttl > 0 ? ttl : 300_000;
      resolvedExpiresAt = Date.now() + validTtl;
    }

    const resolvedHttpsPort = normalizePort(
      httpsPort ?? endpoints[0].httpsPort,
      'httpsPort'
    );
    const resolvedUdpPort = normalizePort(
      udpPort ?? endpoints[0].udpPort,
      'udpPort'
    );
    const resolvedMac =
      mac !== undefined ? normalizeMacAddress(mac) : extractMacFromNics(nics, endpoints);

    return {
      v: 2,
      hostId,
      hostName,
      endpoints,
      httpsPort: resolvedHttpsPort,
      udpPort: resolvedUdpPort,
      certSha256: normalizedSha,
      pairCode: finalPairCode,
      expiresAt: resolvedExpiresAt,
      mac: resolvedMac,
    };
  }

  const finalPin = pin !== undefined && pin !== null ? String(pin) : generatePin(6);
  if (finalPin.length < 4) {
    const err = new Error('pin must be at least 4 characters');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  return {
    v: 1,
    hostId,
    hostName,
    endpoints,
    pin: finalPin,
    certSha256: normalizedSha,
  };
}

export function createPairingBundleV2(options = {}) {
  return createPairingBundle({ ...options, v: 2 });
}

export function isBundleExpired(bundle, nowMs = Date.now()) {
  if (!bundle || typeof bundle !== 'object') return false;
  if (bundle.v !== 2) return false;
  if (bundle.expiresAt === undefined || bundle.expiresAt === null) return false;
  const exp = Number(bundle.expiresAt);
  if (!Number.isFinite(exp)) return true;
  return nowMs >= exp;
}

function validateAndNormalizeBundleObject(obj, options = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('Bundle payload must be a JSON object');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (obj.v !== 1 && obj.v !== 2) {
    const err = new Error(`Unsupported bundle version: ${obj.v}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (options.expectedVersion && obj.v !== options.expectedVersion) {
    const err = new Error(
      `Bundle version mismatch: URI specifies v${options.expectedVersion}, payload has v${obj.v}`
    );
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (typeof obj.hostId !== 'string' || !obj.hostId) {
    const err = new Error('Bundle missing hostId');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (typeof obj.hostName !== 'string' || !obj.hostName) {
    const err = new Error('Bundle missing hostName');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0) {
    const err = new Error('Bundle must include at least one endpoint');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  const certSha256 = normalizeCertSha256(obj.certSha256);
  const endpoints = [];
  for (const ep of obj.endpoints) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
      const err = new Error('Bundle endpoint entry must be an object');
      err.code = 'ERR_INVALID_BUNDLE';
      throw err;
    }
    const res = normalizeEndpoint(
      ep,
      ep.httpsPort ?? obj.httpsPort ?? 48443,
      ep.udpPort ?? obj.udpPort ?? 48444,
      options
    );
    if (!res.ok) {
      const err = new Error(`Disallowed endpoint IP in bundle (${ep.ip ?? ep.ipv4}): ${res.reason}`);
      err.code = 'ERR_DISALLOWED_ENDPOINT_IP';
      err.reason = res.reason;
      err.ip = ep.ip ?? ep.ipv4;
      throw err;
    }
    endpoints.push(res.endpoint);
  }

  if (obj.v === 2) {
    const rawPairCode =
      obj.pairCode !== undefined && obj.pairCode !== null ? obj.pairCode : obj.pin;
    if (typeof rawPairCode !== 'string' || rawPairCode.length < 4) {
      const err = new Error('Bundle missing valid pairCode');
      err.code = 'ERR_INVALID_BUNDLE';
      throw err;
    }
    const httpsPort = normalizePort(obj.httpsPort ?? endpoints[0].httpsPort, 'httpsPort');
    const udpPort = normalizePort(obj.udpPort ?? endpoints[0].udpPort, 'udpPort');

    let expiresAt = null;
    if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
      const parsedExp = Number(obj.expiresAt);
      if (!Number.isFinite(parsedExp) || parsedExp <= 0) {
        const err = new Error(`Invalid bundle expiresAt: ${obj.expiresAt}`);
        err.code = 'ERR_INVALID_BUNDLE';
        throw err;
      }
      expiresAt = parsedExp;
    }

    const mac = normalizeMacAddress(obj.mac);

    if (options.rejectExpired && expiresAt !== null) {
      const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
      if (nowMs >= expiresAt) {
        const err = new Error('Pairing bundle has expired');
        err.code = 'ERR_BUNDLE_EXPIRED';
        throw err;
      }
    }

    return {
      v: 2,
      hostId: obj.hostId,
      hostName: obj.hostName,
      endpoints,
      httpsPort,
      udpPort,
      certSha256,
      pairCode: rawPairCode,
      expiresAt,
      mac,
    };
  }

  if (typeof obj.pin !== 'string' || obj.pin.length < 4) {
    const err = new Error('Bundle missing valid pin');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  return {
    v: 1,
    hostId: obj.hostId,
    hostName: obj.hostName,
    endpoints,
    pin: obj.pin,
    certSha256,
  };
}

export function serializeBundleUri(bundle) {
  const canonical = validateAndNormalizeBundleObject(bundle, {
    allowLoopback: true,
    allowCgnat: true,
    allowWan: true,
    allowCampusVpn: true,
  });
  const encoded = Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url');
  return canonical.v === 2 ? `campusrdp://v2/${encoded}` : `campusrdp://v1/${encoded}`;
}

export function parseBundleInput(raw, options = {}) {
  let obj;
  let expectedVersion = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('campusrdp://')) {
      let b64 = null;
      let uriVersion = 1;
      if (trimmed.startsWith('campusrdp://v2/connect?')) {
        uriVersion = 2;
        const u = new URL(trimmed);
        b64 = u.searchParams.get('d');
      } else if (trimmed.startsWith('campusrdp://v2/')) {
        uriVersion = 2;
        b64 = trimmed.slice('campusrdp://v2/'.length);
      } else if (trimmed.startsWith('campusrdp://v1/connect?')) {
        uriVersion = 1;
        const u = new URL(trimmed);
        b64 = u.searchParams.get('d');
      } else if (trimmed.startsWith('campusrdp://v1/')) {
        uriVersion = 1;
        b64 = trimmed.slice('campusrdp://v1/'.length);
      }
      if (!b64) {
        const err = new Error(`Malformed campusrdp://v${uriVersion} URI`);
        err.code = 'ERR_INVALID_URI';
        throw err;
      }
      expectedVersion = uriVersion;
      try {
        const jsonStr = Buffer.from(b64, 'base64url').toString('utf8');
        obj = JSON.parse(jsonStr);
      } catch (cause) {
        const err = new Error(`Failed to decode campusrdp:// URI payload: ${cause.message}`);
        err.code = 'ERR_INVALID_URI';
        err.cause = cause;
        throw err;
      }
    } else if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch (cause) {
        const err = new Error(`Invalid bundle JSON: ${cause.message}`);
        err.code = 'ERR_INVALID_BUNDLE';
        err.cause = cause;
        throw err;
      }
    } else {
      const err = new Error(
        'Unrecognized bundle string format (expected campusrdp://v2/..., campusrdp://v1/..., or JSON)'
      );
      err.code = 'ERR_INVALID_URI';
      throw err;
    }
  } else {
    obj = raw;
  }

  return validateAndNormalizeBundleObject(obj, {
    ...options,
    ...(expectedVersion ? { expectedVersion } : {}),
  });
}

export async function generateBundleQr(bundleOrUri, { format = 'all', payloadType = 'uri' } = {}) {
  let payload;
  if (typeof bundleOrUri === 'string' && bundleOrUri.startsWith('campusrdp://')) {
    payload = bundleOrUri;
  } else {
    const bundle =
      typeof bundleOrUri === 'string'
        ? parseBundleInput(bundleOrUri, {
            allowLoopback: true,
            allowCgnat: true,
            allowWan: true,
            allowCampusVpn: true,
          })
        : bundleOrUri;
    payload = payloadType === 'json' ? JSON.stringify(bundle) : serializeBundleUri(bundle);
  }

  const out = { payload };
  if (format === 'all' || format === 'terminal') {
    out.terminal = await QRCode.toString(payload, { type: 'terminal', small: true });
  }
  if (format === 'all' || format === 'svg') {
    out.svg = await QRCode.toString(payload, { type: 'svg', margin: 2 });
  }
  if (format === 'all' || format === 'pngDataUrl') {
    out.pngDataUrl = await QRCode.toDataURL(payload, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
    });
  }
  return out;
}
