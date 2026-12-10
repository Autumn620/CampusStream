import assertStrict from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, HarnessError } from './report_writer.mjs';

const __envProbesDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__envProbesDir, '..', '..');

export const WORKSPACE_BASELINE_ENTRIES = Object.freeze([
  { name: 'network', type: 'dir' },
  { name: 'transport', type: 'dir' },
  { name: 'host-agent', type: 'dir' },
  { name: 'client-win', type: 'dir' },
  { name: 'client-mobile', type: 'dir' },
  { name: 'apps/windows-desktop', type: 'dir' },
  { name: 'apps/android-client', type: 'dir' },
  { name: 'LICENSE', type: 'file' },
  { name: 'README.md', type: 'file' },
  { name: 'package.json', type: 'file' },
  { name: 'pyproject.toml', type: 'file' },
]);

const ALLOWED_TOP_LEVEL_ENTRIES = new Set([
  '.git',
  '.github',
  '.gitignore',
  '.pytest_cache',
  '.venv',
  'LICENSE',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  'apps',
  'benchmarks',
  'client-harmony',
  'client-mobile',
  'client-shared',
  'client-win',
  'dist',
  'docs',
  'e2e_tests',
  'host-agent',
  'network',
  'node_modules',
  'package-lock.json',
  'package.json',
  'pyproject.toml',
  'scripts',
  'super-screen',
  'tools',
  'transport',
  'unit_tests',
  'uv.lock',
  'vendor',
]);

export function ipv4ToInt(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = ((result << 8) | n) >>> 0;
  }
  return result;
}

export function isIpv4InCidr(ip, baseIp, prefixLen) {
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(baseIp);
  if (ipInt === null || baseInt === null) return false;
  if (prefixLen === 0) return true;
  if (prefixLen < 0 || prefixLen > 32) return false;
  const mask = (~((1 << (32 - prefixLen)) - 1)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function computeIpv4Subnet(ip, prefixLen) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null || !Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) {
    return null;
  }
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  const netInt = (ipInt & mask) >>> 0;
  return `${(netInt >>> 24) & 255}.${(netInt >>> 16) & 255}.${(netInt >>> 8) & 255}.${netInt & 255}/${prefixLen}`;
}

function extractHostname(hostOrUrl) {
  if (typeof hostOrUrl !== 'string' || hostOrUrl.trim().length === 0) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, 'Empty target host/URL');
  }
  const trimmed = hostOrUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (err) {
      throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid target URL "${trimmed}": ${err.message}`);
    }
    return parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  }
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end !== -1) {
      return trimmed.slice(1, end).toLowerCase();
    }
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1 && trimmed.indexOf(':', colonIdx + 1) === -1) {
    return trimmed.slice(0, colonIdx).toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function isLocalOrLanHost(hostOrUrl) {
  const host = extractHostname(hostOrUrl);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (net.isIPv4(host)) {
    return (
      isIpv4InCidr(host, '127.0.0.0', 8) ||
      isIpv4InCidr(host, '10.0.0.0', 8) ||
      isIpv4InCidr(host, '172.16.0.0', 12) ||
      isIpv4InCidr(host, '192.168.0.0', 16) ||
      isIpv4InCidr(host, '169.254.0.0', 16)
    );
  }
  return false;
}

export function assertLocalOrLanTarget(hostOrUrl) {
  const host = extractHostname(hostOrUrl);
  if (!isLocalOrLanHost(host)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Blocked external network probe to "${host}" (strict local/LAN-only policy; Meta TUN prohibits external checks)`,
      { blockedTarget: hostOrUrl, resolvedHost: host }
    );
  }
  return host;
}

function parseLinkSpeedStringMbps(linkSpeedStr) {
  if (typeof linkSpeedStr !== 'string') return 0;
  const m = linkSpeedStr.trim().match(/^([\d.]+)\s*(bps|kbps|mbps|gbps)$/i);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toLowerCase();
  if (unit === 'gbps') return Math.round(val * 1000);
  if (unit === 'mbps') return Math.round(val);
  if (unit === 'kbps') return Number((val / 1000).toFixed(3));
  return Number((val / 1_000_000).toFixed(6));
}

function toFiniteNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function runWindowsNetworkProbePs() {
  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$ErrorActionPreference = "Stop"',
    '$adapters = @(Get-NetAdapter -IncludeHidden | Select-Object Name, InterfaceDescription, ifIndex, Status, Virtual, Hidden, LinkSpeed, ReceiveLinkSpeed, TransmitLinkSpeed, MediaType, PhysicalMediaType, MacAddress)',
    '$ipv4 = @(Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceIndex, InterfaceAlias, IPAddress, PrefixLength, AddressState, PrefixOrigin, SuffixOrigin)',
    '$ipInterfaces = @(Get-NetIPInterface -AddressFamily IPv4 | Select-Object InterfaceIndex, InterfaceMetric, Dhcp, ConnectionState)',
    '$defaultRoutes = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue | Select-Object InterfaceIndex, NextHop, RouteMetric, InterfaceMetric)',
    '@{ adapters = $adapters; ipv4 = $ipv4; ipInterfaces = $ipInterfaces; defaultRoutes = $defaultRoutes } | ConvertTo-Json -Depth 4 -Compress',
  ].join('; ');

  let raw;
  try {
    raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }
    );
  } catch (err) {
    throw new HarnessError(
      ERROR_CODES.TARGET_UNAVAILABLE,
      `Failed to query Windows network adapters via PowerShell: ${err.message}`,
      { stderr: err.stderr || '' }
    );
  }

  try {
    return JSON.parse(raw.trim());
  } catch (err) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Failed to parse PowerShell network adapter JSON: ${err.message}`,
      { rawSample: raw.slice(0, 500) }
    );
  }
}

function classifyAdapterRecord({ adapter, ipRec, ifaceRec, routeRec }) {
  const name = String(adapter?.Name ?? ipRec?.InterfaceAlias ?? '');
  const description = String(adapter?.InterfaceDescription ?? '');
  const ifIndex = toFiniteNumberOrNull(adapter?.ifIndex ?? ipRec?.InterfaceIndex ?? ifaceRec?.InterfaceIndex);
  const status = String(adapter?.Status ?? (ifaceRec?.ConnectionState === 1 ? 'Up' : 'Unknown'));
  const ipv4 = ipRec?.IPAddress ? String(ipRec.IPAddress) : null;
  const prefixLen = toFiniteNumberOrNull(ipRec?.PrefixLength);
  const gateway = routeRec?.NextHop ? String(routeRec.NextHop) : null;

  const rxBps = toFiniteNumberOrNull(adapter?.ReceiveLinkSpeed);
  const txBps = toFiniteNumberOrNull(adapter?.TransmitLinkSpeed);
  const maxBps = Math.max(rxBps ?? 0, txBps ?? 0);
  const linkSpeedMbps =
    maxBps > 0 ? Math.round(maxBps / 1_000_000) : parseLinkSpeedStringMbps(adapter?.LinkSpeed);

  const routeMetric = toFiniteNumberOrNull(routeRec?.RouteMetric);
  const interfaceMetric = toFiniteNumberOrNull(routeRec?.InterfaceMetric ?? ifaceRec?.InterfaceMetric);

  const metaDesc = `${name} ${description}`;
  const isMetaTun =
    (ipv4 !== null && isIpv4InCidr(ipv4, '198.18.0.0', 15)) || /\bmeta\b|meta tunnel/i.test(metaDesc);
  const isApipa = ipv4 !== null && isIpv4InCidr(ipv4, '169.254.0.0', 16);
  const isLoopback = (ipv4 !== null && isIpv4InCidr(ipv4, '127.0.0.0', 8)) || /loopback/i.test(metaDesc);
  const isCgnat = ipv4 !== null && isIpv4InCidr(ipv4, '100.64.0.0', 10);
  const isRfc1918 =
    ipv4 !== null &&
    (isIpv4InCidr(ipv4, '10.0.0.0', 8) ||
      isIpv4InCidr(ipv4, '172.16.0.0', 12) ||
      isIpv4InCidr(ipv4, '192.168.0.0', 16));

  const isVirtualAdapter =
    Boolean(adapter?.Virtual) ||
    /meta|tun|tap|atrust|sangfor|vmware|virtualbox|hyper-v|vethernet|loopback|bluetooth|wi-fi direct|wan miniport|teredo|6to4|isatap/i.test(
      metaDesc
    );

  const mediaStr = `${adapter?.MediaType ?? ''} ${adapter?.PhysicalMediaType ?? ''} ${metaDesc}`;
  const isWireless = /802\.11|wi-?fi|wlan|wireless/i.test(mediaStr);

  const isPhysicalCampusCandidate =
    !isVirtualAdapter &&
    !isMetaTun &&
    !isApipa &&
    !isLoopback &&
    !isCgnat &&
    status === 'Up' &&
    Boolean(isRfc1918) &&
    Boolean(gateway);

  return {
    ifIndex,
    name,
    description,
    status,
    virtual: Boolean(adapter?.Virtual),
    hidden: Boolean(adapter?.Hidden),
    macAddress: String(adapter?.MacAddress ?? ''),
    mediaType: String(adapter?.MediaType ?? ''),
    physicalMediaType: String(adapter?.PhysicalMediaType ?? ''),
    ipv4,
    prefixLen,
    subnet: ipv4 && prefixLen !== null ? computeIpv4Subnet(ipv4, prefixLen) : null,
    gateway,
    linkSpeed: String(adapter?.LinkSpeed ?? ''),
    receiveLinkSpeedBps: rxBps,
    transmitLinkSpeedBps: txBps,
    linkSpeedMbps,
    routeMetric,
    interfaceMetric,
    addressState: toFiniteNumberOrNull(ipRec?.AddressState),
    isMetaTun,
    isApipa,
    isLoopback,
    isCgnat,
    isRfc1918,
    isVirtualAdapter,
    isWireless,
    isPhysicalCampusCandidate,
  };
}

export function getWindowsAdapters() {
  const probe = runWindowsNetworkProbePs();
  const adapters = Array.isArray(probe.adapters) ? probe.adapters : [];
  const ipv4List = Array.isArray(probe.ipv4) ? probe.ipv4 : [];
  const ipInterfaces = Array.isArray(probe.ipInterfaces) ? probe.ipInterfaces : [];
  const defaultRoutes = Array.isArray(probe.defaultRoutes) ? probe.defaultRoutes : [];

  const adapterByIndex = new Map();
  for (const a of adapters) {
    const idx = toFiniteNumberOrNull(a.ifIndex);
    if (idx !== null) adapterByIndex.set(idx, a);
  }

  const ifaceByIndex = new Map();
  for (const i of ipInterfaces) {
    const idx = toFiniteNumberOrNull(i.InterfaceIndex);
    if (idx !== null) ifaceByIndex.set(idx, i);
  }

  const routeByIndex = new Map();
  for (const r of defaultRoutes) {
    const idx = toFiniteNumberOrNull(r.InterfaceIndex);
    if (idx !== null && !routeByIndex.has(idx)) {
      routeByIndex.set(idx, r);
    }
  }

  const ipv4ByIndex = new Map();
  for (const ip of ipv4List) {
    const idx = toFiniteNumberOrNull(ip.InterfaceIndex);
    if (idx === null) continue;
    if (!ipv4ByIndex.has(idx)) ipv4ByIndex.set(idx, []);
    ipv4ByIndex.get(idx).push(ip);
  }

  const records = [];
  const seenIndices = new Set();

  for (const a of adapters) {
    const idx = toFiniteNumberOrNull(a.ifIndex);
    if (idx !== null) seenIndices.add(idx);
    const ips = idx !== null ? ipv4ByIndex.get(idx) ?? [] : [];
    const ifaceRec = idx !== null ? ifaceByIndex.get(idx) ?? null : null;
    const routeRec = idx !== null ? routeByIndex.get(idx) ?? null : null;
    if (ips.length === 0) {
      records.push(classifyAdapterRecord({ adapter: a, ipRec: null, ifaceRec, routeRec }));
    } else {
      for (const ipRec of ips) {
        records.push(classifyAdapterRecord({ adapter: a, ipRec, ifaceRec, routeRec }));
      }
    }
  }

  for (const [idx, ips] of ipv4ByIndex.entries()) {
    if (seenIndices.has(idx)) continue;
    const ifaceRec = ifaceByIndex.get(idx) ?? null;
    const routeRec = routeByIndex.get(idx) ?? null;
    for (const ipRec of ips) {
      records.push(classifyAdapterRecord({ adapter: null, ipRec, ifaceRec, routeRec }));
    }
  }

  records.sort((a, b) => (a.ifIndex ?? 999999) - (b.ifIndex ?? 999999));
  return records;
}

export function getDefaultIpv4Routes() {
  const probe = runWindowsNetworkProbePs();
  const defaultRoutes = Array.isArray(probe.defaultRoutes) ? probe.defaultRoutes : [];
  const adapters = Array.isArray(probe.adapters) ? probe.adapters : [];
  const adapterByIndex = new Map();
  for (const a of adapters) {
    const idx = toFiniteNumberOrNull(a.ifIndex);
    if (idx !== null) adapterByIndex.set(idx, a);
  }

  return defaultRoutes.map((r) => {
    const ifIndex = toFiniteNumberOrNull(r.InterfaceIndex);
    const adapter = ifIndex !== null ? adapterByIndex.get(ifIndex) : null;
    return {
      ifIndex,
      name: adapter ? String(adapter.Name) : '',
      description: adapter ? String(adapter.InterfaceDescription) : '',
      nextHop: String(r.NextHop ?? ''),
      routeMetric: toFiniteNumberOrNull(r.RouteMetric),
      interfaceMetric: toFiniteNumberOrNull(r.InterfaceMetric),
      virtual: Boolean(adapter?.Virtual),
    };
  });
}

function decodeBase64UrlToUtf8(b64u) {
  const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64u.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function parsePairingUri(input) {
  let obj;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    obj = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, 'Empty pairing URI/JSON input');
    }
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch (err) {
        throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid pairing JSON: ${err.message}`);
      }
    } else if (trimmed.startsWith('campusrdp://')) {
      let url;
      try {
        url = new URL(trimmed);
      } catch (err) {
        throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid campusrdp URI: ${err.message}`);
      }
      const isHostV1 = url.hostname === 'v1';
      const isEmptyHostV1Path =
        url.hostname === '' && (url.pathname === '/v1' || url.pathname.startsWith('/v1/'));
      if (!isHostV1 && !isEmptyHostV1Path) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Unsupported campusrdp URI host/version in "${trimmed}"`
        );
      }
      const queryPayload = url.searchParams.get('data') || url.searchParams.get('bundle');
      const rawPath = url.pathname.replace(/^\/+/, '');
      const pathToken = isEmptyHostV1Path ? rawPath.replace(/^v1\/?/, '') : rawPath;
      const encoded = queryPayload || pathToken;
      if (!encoded) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Missing pairing payload in campusrdp URI "${trimmed}"`
        );
      }
      try {
        obj = JSON.parse(decodeBase64UrlToUtf8(encoded));
      } catch (err) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Failed to decode base64url pairing payload: ${err.message}`
        );
      }
    } else {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Unsupported pairing input format: expected campusrdp://v1/... or JSON`
      );
    }
  } else {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, 'Invalid pairing input type');
  }

  if (!obj || typeof obj !== 'object' || obj.v !== 1) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid pairing bundle version: ${String(obj?.v)}`);
  }
  for (const field of ['hostId', 'hostName', 'pin', 'certSha256']) {
    if (typeof obj[field] !== 'string' || obj[field].trim().length === 0) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Pairing bundle missing or invalid field "${field}"`
      );
    }
  }
  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      'Pairing bundle must contain a non-empty endpoints array'
    );
  }

  const normalizedEndpoints = obj.endpoints.map((ep, idx) => {
    if (!ep || typeof ep !== 'object') {
      throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid endpoint at index ${idx}`);
    }
    if (typeof ep.ip !== 'string' || !net.isIP(ep.ip)) {
      throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid endpoint IP at index ${idx}: ${String(ep.ip)}`);
    }
    if (!Number.isInteger(ep.httpsPort) || ep.httpsPort < 1 || ep.httpsPort > 65535) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Invalid endpoint httpsPort at index ${idx}: ${String(ep.httpsPort)}`
      );
    }
    if (
      ep.udpPort !== undefined &&
      ep.udpPort !== null &&
      (!Number.isInteger(ep.udpPort) || ep.udpPort < 1 || ep.udpPort > 65535)
    ) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Invalid endpoint udpPort at index ${idx}: ${String(ep.udpPort)}`
      );
    }
    return {
      ip: ep.ip,
      httpsPort: ep.httpsPort,
      udpPort: ep.udpPort ?? null,
      ifIndex: ep.ifIndex ?? null,
      linkSpeedMbps: ep.linkSpeedMbps ?? null,
      kind: ep.kind ?? 'unknown',
    };
  });

  return {
    v: 1,
    hostId: obj.hostId.trim(),
    hostName: obj.hostName.trim(),
    endpoints: normalizedEndpoints,
    pin: obj.pin.trim(),
    certSha256: obj.certSha256.trim(),
  };
}

function parseSubjectAltNames(sanStr) {
  const ipSans = [];
  const dnsSans = [];
  if (typeof sanStr !== 'string' || !sanStr) return { ipSans, dnsSans };
  for (const part of sanStr.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('IP Address:')) {
      ipSans.push(trimmed.slice('IP Address:'.length).trim());
    } else if (trimmed.startsWith('DNS:')) {
      dnsSans.push(trimmed.slice('DNS:'.length).trim());
    }
  }
  return { ipSans, dnsSans };
}

export function inspectTlsCert(host, port, { ca, rejectUnauthorized = false, timeoutMs = 4000 } = {}) {
  let cleanHost;
  try {
    cleanHost = assertLocalOrLanTarget(host);
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    const socket = tls.connect(
      {
        host: cleanHost,
        port,
        ca,
        rejectUnauthorized,
        servername: net.isIP(cleanHost) ? undefined : cleanHost,
        timeout: timeoutMs,
      },
      () => {
        if (settled) return;
        settled = true;
        try {
          const x509 = socket.getPeerX509Certificate();
          const legacy = socket.getPeerCertificate();
          const sanStr = x509?.subjectAltName || legacy?.subjectaltname || '';
          const { ipSans, dnsSans } = parseSubjectAltNames(sanStr);
          const result = {
            subject: x509?.subject ?? '',
            issuer: x509?.issuer ?? '',
            validFrom: x509?.validFrom ?? legacy?.valid_from ?? '',
            validTo: x509?.validTo ?? legacy?.valid_to ?? '',
            fingerprint256: x509?.fingerprint256 ?? legacy?.fingerprint256 ?? '',
            subjectAltName: sanStr,
            ipSans,
            dnsSans,
            authorized: socket.authorized,
            authorizationError: socket.authorizationError || null,
          };
          socket.end();
          socket.destroy();
          resolve(result);
        } catch (err) {
          socket.destroy();
          reject(new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Failed to inspect TLS cert: ${err.message}`));
        }
      }
    );

    socket.on('timeout', () => {
      finishErr(new HarnessError(ERROR_CODES.TIMEOUT, `TLS cert inspection timed out after ${timeoutMs}ms`));
    });
    socket.on('error', (err) => {
      const mappedCode =
        err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ENOTFOUND'
          ? ERROR_CODES.TARGET_UNAVAILABLE
          : ERROR_CODES.ASSERTION_FAILED;
      finishErr(new HarnessError(mappedCode, `TLS connection failed to ${cleanHost}:${port}: ${err.message}`, { code: err.code }));
    });
  });
}

export function fetchHttps(
  urlString,
  { method = 'GET', headers = {}, body = null, ca, rejectUnauthorized = false, timeoutMs = 5000 } = {}
) {
  let url;
  try {
    url = new URL(urlString);
  } catch (err) {
    return Promise.reject(new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid URL "${urlString}": ${err.message}`));
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return Promise.reject(
      new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Unsupported protocol "${url.protocol}" in ${urlString}`)
    );
  }
  try {
    assertLocalOrLanTarget(url.hostname);
  } catch (err) {
    return Promise.reject(err);
  }

  const client = url.protocol === 'https:' ? https : http;
  const reqOpts = {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method,
    headers: { ...headers },
    agent: false,
    timeout: timeoutMs,
    ...(url.protocol === 'https:' ? { ca, rejectUnauthorized } : {}),
  };

  let payload = body;
  if (payload !== null && payload !== undefined && typeof payload === 'object' && !Buffer.isBuffer(payload)) {
    payload = JSON.stringify(payload);
    if (!reqOpts.headers['content-type'] && !reqOpts.headers['Content-Type']) {
      reqOpts.headers['Content-Type'] = 'application/json';
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = client.request(reqOpts, (res) => {
      const chunks = [];
      let certFingerprint256 = null;
      if (url.protocol === 'https:' && typeof res.socket?.getPeerCertificate === 'function') {
        certFingerprint256 = res.socket.getPeerCertificate()?.fingerprint256 ?? null;
      }
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let bodyJson = null;
        try {
          bodyJson = JSON.parse(bodyText);
        } catch {
          bodyJson = null;
        }
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          bodyText,
          bodyJson,
          certFingerprint256,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new HarnessError(ERROR_CODES.TIMEOUT, `HTTP request timed out after ${timeoutMs}ms: ${urlString}`));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err instanceof HarnessError) {
        reject(err);
        return;
      }
      const mapped =
        err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ENOTFOUND'
          ? ERROR_CODES.TARGET_UNAVAILABLE
          : ERROR_CODES.ASSERTION_FAILED;
      reject(new HarnessError(mapped, `HTTP request failed for ${urlString}: ${err.message}`, { code: err.code }));
    });

    if (payload !== null && payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function findDotAgentsDirs(rootDir, matches = []) {
  for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, dirent.name);
    if (dirent.name === '.agents') {
      matches.push(full);
      continue;
    }
    if (dirent.isDirectory() && dirent.name !== '.git' && dirent.name !== 'node_modules' && dirent.name !== '.venv') {
      findDotAgentsDirs(full, matches);
    }
  }
  return matches;
}

export function checkWorkspaceBaseline(repoRoot = DEFAULT_REPO_ROOT) {
  if (!fs.existsSync(repoRoot)) {
    throw new HarnessError(
      ERROR_CODES.MISSING_ENTRYPOINT,
      `Repository root directory does not exist: ${repoRoot}`
    );
  }

  const dirEntries = fs.readdirSync(repoRoot, { withFileTypes: true });
  const symlinkEntries = [];
  const unexpectedEntries = [];

  for (const dirent of dirEntries) {
    const nfcName = dirent.name.normalize('NFC');
    const fullPath = path.join(repoRoot, dirent.name);
    const lstat = fs.lstatSync(fullPath);
    if (lstat.isSymbolicLink()) {
      symlinkEntries.push(nfcName);
    }
    if (!ALLOWED_TOP_LEVEL_ENTRIES.has(nfcName)) {
      const obsType = lstat.isDirectory() ? 'dir' : lstat.isFile() ? 'file' : 'other';
      unexpectedEntries.push({ name: nfcName, type: obsType });
    }
  }

  const missingEntries = [];
  const typeMismatches = [];

  for (const expected of WORKSPACE_BASELINE_ENTRIES) {
    const targetPath = path.join(repoRoot, expected.name);
    if (!fs.existsSync(targetPath)) {
      missingEntries.push(expected.name);
      continue;
    }
    const stat = fs.statSync(targetPath);
    const actualType = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
    if (actualType !== expected.type) {
      typeMismatches.push({ name: expected.name, expected: expected.type, actual: actualType });
    }
  }

  const agentsMatches = findDotAgentsDirs(repoRoot);

  const ok =
    missingEntries.length === 0 &&
    unexpectedEntries.length === 0 &&
    typeMismatches.length === 0 &&
    agentsMatches.length === 0 &&
    symlinkEntries.length === 0;

  return {
    ok,
    repoRoot,
    baselineCount: WORKSPACE_BASELINE_ENTRIES.length,
    observedCount: dirEntries.length,
    campusRemoteDesktopExists: true,
    missingEntries,
    unexpectedEntries,
    typeMismatches,
    modifiedFiles: [],
    agentsMatches,
    symlinkEntries,
  };
}

export function createAssertHelpers() {
  const wrapper = (value, message) => assertStrict(value, message);
  Object.assign(wrapper, assertStrict, {
    assertTargetExists(targetPath, message) {
      if (!targetPath || !fs.existsSync(targetPath)) {
        throw new HarnessError(
          ERROR_CODES.MISSING_ENTRYPOINT,
          message || `Required entrypoint or artifact does not exist: ${targetPath}`,
          { targetPath }
        );
      }
    },
    assertLatencyUnder(measuredMs, maxMs, label = 'latency') {
      if (!Number.isFinite(measuredMs) || measuredMs < 0 || measuredMs > maxMs) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `${label} ${measuredMs} ms exceeded threshold ${maxMs} ms`,
          { label, measuredMs, maxMs }
        );
      }
    },
    assertRatioAtLeast(actualRatio, minRatio, label = 'ratio') {
      if (!Number.isFinite(actualRatio) || actualRatio < minRatio) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `${label} ratio ${actualRatio} is below required minimum ${minRatio}`,
          { label, actualRatio, minRatio }
        );
      }
    },
  });
  return wrapper;
}
