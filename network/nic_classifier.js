import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

let cachedNative = null;
function loadNativeAddon() {
  if (cachedNative) return cachedNative;
  try {
    cachedNative = require('./native/win_net_native.node');
    return cachedNative;
  } catch (err) {
    const wrapped = new Error(`Failed to load win_net_native.node: ${err.message}`);
    wrapped.code = 'ERR_NATIVE_ADDON_LOAD';
    wrapped.cause = err;
    throw wrapped;
  }
}

export const ALWAYS_BLOCKED_ADAPTER_REGEX =
  /(clash|mihomo|sing-?box|meta\s*tunnel|\bmeta\b|wintun|wireguard|v2ray|xray|surge|shadowsocks|trojan|nekoray|nekobox|proxy|\btun\d*\b|openvpn|zerotier|tailscale|tap-windows|wintap|docker|hyper-?v|vethernet|\bwsl\b|vmware|virtualbox|vbox|bluetooth|loopback|teredo|isatap|wi-fi direct)/i;

export const CAMPUS_VPN_ADAPTER_REGEX =
  /(atrust|sangfor|easyconnect|anyconnect|globalprotect|pangp|pulse|ivanti|forticlient|fortinet|openconnect|array|hillstone)/i;

export const VIRTUAL_ADAPTER_REGEX = new RegExp(
  `${ALWAYS_BLOCKED_ADAPTER_REGEX.source}|${CAMPUS_VPN_ADAPTER_REGEX.source}|\\bvpn\\b`,
  'i'
);

export function normalizeMac(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[:\-.]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(cleaned)) return null;
  if (cleaned === '000000000000' || cleaned === 'ffffffffffff') return null;
  return cleaned.match(/.{2}/g).join(':');
}

export function isCampusVpnAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') return false;
  if (Number(adapter.ifType ?? 0) === 24) return false;
  const text = `${adapter.description ?? ''} ${adapter.name ?? ''}`;
  if (ALWAYS_BLOCKED_ADAPTER_REGEX.test(text)) return false;
  return CAMPUS_VPN_ADAPTER_REGEX.test(text);
}

export function ipToInt(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function intToIp(num) {
  const n = num >>> 0;
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

export function ipInCidr(ip, cidr) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) return false;
  const slash = cidr.indexOf('/');
  if (slash === -1) return false;
  const baseIp = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32 || !net.isIPv4(baseIp)) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(baseIp) & mask);
}

export function computeSubnetCidr(ip, prefixLen) {
  const prefix = Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= 32 ? prefixLen : 24;
  if (prefix === 0) return '0.0.0.0/0';
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const netInt = (ipToInt(ip) & mask) >>> 0;
  return `${intToIp(netInt)}/${prefix}`;
}

export function classifyIpv4Address(ip, options = {}) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) {
    return { ip: String(ip ?? ''), allowed: false, category: 'invalid', reason: 'INVALID_IPV4' };
  }
  if (ipInCidr(ip, '198.18.0.0/15')) {
    return { ip, allowed: false, category: 'meta_tun', reason: 'META_TUN_CIDR' };
  }
  if (ipInCidr(ip, '169.254.0.0/16')) {
    return { ip, allowed: false, category: 'apipa', reason: 'APIPA_CIDR' };
  }
  if (ipInCidr(ip, '127.0.0.0/8')) {
    const allowed = Boolean(options.allowLoopback);
    return { ip, allowed, category: 'loopback', reason: allowed ? null : 'LOOPBACK' };
  }
  if (ipInCidr(ip, '100.64.0.0/10')) {
    const allowed = Boolean(options.allowCgnat);
    return { ip, allowed, category: 'cgnat', reason: allowed ? null : 'CGNAT' };
  }
  if (
    ipInCidr(ip, '0.0.0.0/8') ||
    ipInCidr(ip, '224.0.0.0/4') ||
    ipInCidr(ip, '240.0.0.0/4')
  ) {
    return { ip, allowed: false, category: 'reserved', reason: 'RESERVED_CIDR' };
  }
  if (
    ipInCidr(ip, '10.0.0.0/8') ||
    ipInCidr(ip, '172.16.0.0/12') ||
    ipInCidr(ip, '192.168.0.0/16')
  ) {
    return { ip, allowed: true, category: 'rfc1918', reason: null };
  }
  const allowed = Boolean(options.allowWan);
  return { ip, allowed, category: 'wan', reason: allowed ? null : 'NON_PRIVATE_CIDR' };
}

export function isVirtualAdapterMetadata(adapter, options = {}) {
  if (!adapter || typeof adapter !== 'object') return true;
  const ifType = Number(adapter.ifType ?? 0);
  if (ifType === 24) return true;
  const text = `${adapter.description ?? ''} ${adapter.name ?? ''}`;
  if (ALWAYS_BLOCKED_ADAPTER_REGEX.test(text)) return true;
  if (options?.allowCampusVpn && CAMPUS_VPN_ADAPTER_REGEX.test(text)) {
    return false;
  }
  if (ifType === 53 || ifType === 131) return true;
  if (adapter.tunnelType !== undefined && adapter.tunnelType !== null && Number(adapter.tunnelType) !== 0) {
    return true;
  }
  if (adapter.hardwareInterface === false || adapter.connectorPresent === false) return true;
  if (Number(adapter.physicalMediumType ?? 0) === 10) return true;
  if (adapter.isVirtual === true || adapter.virtual === true) return true;
  return VIRTUAL_ADAPTER_REGEX.test(text);
}

function buildOsMacLookup() {
  const macByIp = new Map();
  const macByName = new Map();
  let ifaces;
  try {
    ifaces = os.networkInterfaces();
  } catch {
    return { macByIp, macByName };
  }
  for (const [ifaceName, entries] of Object.entries(ifaces || {})) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      const mac = normalizeMac(entry.mac);
      if (!mac) continue;
      if (entry.address) macByIp.set(entry.address, mac);
      if (ifaceName && !macByName.has(ifaceName)) macByName.set(ifaceName, mac);
    }
  }
  return { macByIp, macByName };
}

function countPrefixFromNetmask(netmask) {
  if (typeof netmask !== 'string' || !net.isIPv4(netmask)) return 24;
  const n = ipToInt(netmask);
  let bits = 0;
  for (let i = 31; i >= 0; i -= 1) {
    if ((n >>> i) & 1) bits += 1;
    else break;
  }
  return bits;
}

function enumerateOsAdaptersFallback() {
  const ifaces = os.networkInterfaces();
  const out = [];
  let syntheticIdx = 1;
  for (const [name, entries] of Object.entries(ifaces || {})) {
    const v4 = (entries || []).filter((e) => e.family === 'IPv4' || e.family === 4);
    if (v4.length === 0) continue;
    const isInternal = v4.some((e) => e.internal);
    const mac = normalizeMac(v4[0].mac);
    out.push({
      ifIndex: syntheticIdx++,
      name,
      description: name,
      ifType: isInternal ? 24 : 6,
      operStatus: 1,
      hardwareInterface: !isInternal,
      connectorPresent: !isInternal,
      mac,
      unicastAddresses: v4.map((e) => ({
        ip: e.address,
        prefixLen: countPrefixFromNetmask(e.netmask),
        dadState: 4,
        skipAsSource: false,
      })),
      gateways: [],
    });
  }
  return out;
}

function normalizeAdapterAddresses(adapter) {
  if (Array.isArray(adapter.unicastAddresses) && adapter.unicastAddresses.length > 0) {
    return adapter.unicastAddresses.map((u) => ({
      ip: u.ip,
      prefixLen: Number.isInteger(u.prefixLen) ? u.prefixLen : 24,
      dadState: u.dadState !== undefined ? Number(u.dadState) : 4,
      skipAsSource: Boolean(u.skipAsSource),
    }));
  }
  if (typeof adapter.ipv4 === 'string' && adapter.ipv4.length > 0) {
    return [
      {
        ip: adapter.ipv4,
        prefixLen: Number.isInteger(adapter.prefixLen) ? adapter.prefixLen : 24,
        dadState: adapter.dadState !== undefined ? Number(adapter.dadState) : 4,
        skipAsSource: Boolean(adapter.skipAsSource),
      },
    ];
  }
  return [];
}

function defaultAdapterProvider() {
  if (process.platform !== 'win32') {
    return enumerateOsAdaptersFallback();
  }
  const adapters = loadNativeAddon().enumerateAdapters();
  const { macByIp, macByName } = buildOsMacLookup();
  return adapters.map((adapter) => {
    if (adapter.mac || adapter.macAddress || adapter.physicalAddress) return adapter;
    const firstIp = Array.isArray(adapter.unicastAddresses) ? adapter.unicastAddresses[0]?.ip : adapter.ipv4;
    const mac = (firstIp && macByIp.get(firstIp)) || (adapter.name && macByName.get(adapter.name)) || null;
    return mac ? { ...adapter, mac } : adapter;
  });
}

export function classifyNics(options = {}) {
  const sortMode = options.sortMode === 'throughput' ? 'throughput' : 'balanced';
  const allowCampusVpn = Boolean(options.allowCampusVpn);
  const provider = options.adapterProvider ?? defaultAdapterProvider;
  const rawAdapters = Array.isArray(options.adapters) ? options.adapters : provider();

  const valid = [];
  const rejected = [];
  let hasMetaTun = false;

  for (const adapter of rawAdapters) {
    const ifIndex = Number(adapter.ifIndex ?? 0);
    const name = String(adapter.name ?? '');
    const description = String(adapter.description ?? '');
    const operStatus = Number(adapter.operStatus ?? 0);
    const addrs = normalizeAdapterAddresses(adapter);

    if (addrs.some((a) => ipInCidr(a.ip, '198.18.0.0/15')) || /meta\s*tunnel|^meta$/i.test(`${description} ${name}`)) {
      hasMetaTun = true;
    }

    if (addrs.length === 0) {
      rejected.push({ ifIndex, name, description, ipv4: null, reason: 'DISCONNECTED' });
      continue;
    }

    for (const addr of addrs) {
      // Stage 1: DISCONNECTED / non-preferred / skipAsSource
      if (operStatus !== 1 || addr.dadState !== 4 || addr.skipAsSource) {
        rejected.push({ ifIndex, name, description, ipv4: addr.ip, reason: 'DISCONNECTED' });
        continue;
      }

      // Stage 2: Special CIDR Gate (198.18.0.0/15 & 169.254.0.0/16 are ALWAYS rejected)
      const addrClass = classifyIpv4Address(addr.ip, options);
      if (!addrClass.allowed) {
        rejected.push({ ifIndex, name, description, ipv4: addr.ip, reason: addrClass.reason });
        continue;
      }

      const isLoopback = addrClass.category === 'loopback';

      // Stage 3: VIRTUAL_ADAPTER Metadata Gate (campus VPN admitted only when allowCampusVpn=true)
      if (!(options.allowLoopback && isLoopback)) {
        if (isVirtualAdapterMetadata(adapter, { allowCampusVpn })) {
          rejected.push({ ifIndex, name, description, ipv4: addr.ip, reason: 'VIRTUAL_ADAPTER' });
          continue;
        }
      }

      // Stage 4 & 5: Accepted -> compute metrics and priority score
      const gateways = Array.isArray(adapter.gateways)
        ? adapter.gateways
        : (typeof adapter.gateway === 'string' && adapter.gateway ? [adapter.gateway] : []);
      const gateway = gateways[0] ?? '';

      const rawMbps = adapter.linkSpeedMbps;
      const linkSpeedBps = Number(adapter.transmitLinkSpeedBps ?? 0);
      let linkSpeedMbps = 0;
      if (rawMbps !== undefined && rawMbps !== null) {
        const mbpsNum = Number(rawMbps);
        if (Number.isFinite(mbpsNum) && mbpsNum > 0 && mbpsNum < 1e7) {
          linkSpeedMbps = Math.round(mbpsNum);
        }
      } else if (Number.isFinite(linkSpeedBps) && linkSpeedBps > 0 && linkSpeedBps < 1e13) {
        linkSpeedMbps = Math.round(linkSpeedBps / 1e6);
      }

      const ifType = Number(adapter.ifType ?? 0);
      const physMedia = Number(adapter.physicalMediumType ?? 0);
      const isCampusVpn = !isLoopback && allowCampusVpn && isCampusVpnAdapter(adapter);
      const isWireless =
        !isLoopback &&
        !isCampusVpn &&
        (ifType === 71 || physMedia === 9 || /wi-?fi|wlan|802\.11/i.test(`${description} ${name}`));
      const kind = isLoopback ? 'loopback' : (isCampusVpn ? 'campus_vpn' : (isWireless ? 'wifi' : 'ethernet'));
      const metric = Number(adapter.ipv4Metric ?? adapter.metric ?? 0);
      const isWan = addrClass.category === 'wan';
      const mac =
        isLoopback || isCampusVpn
          ? null
          : normalizeMac(adapter.mac ?? adapter.macAddress ?? adapter.physicalAddress);

      let priorityScore;
      if (sortMode === 'throughput') {
        priorityScore =
          (gateway ? 1000 : 0) +
          linkSpeedMbps -
          metric * 0.1 -
          (isCampusVpn ? 400 : 0) -
          (isLoopback ? 5000 : 0) -
          (isWan ? 5000 : 0);
      } else {
        priorityScore =
          (gateway ? 1000 : 0) +
          (kind === 'ethernet' ? 200 : 0) +
          Math.min(linkSpeedMbps, 1000) -
          metric -
          (isCampusVpn ? 400 : 0) -
          (isLoopback ? 5000 : 0) -
          (isWan ? 5000 : 0);
      }

      valid.push({
        ifIndex,
        name,
        description,
        ipv4: addr.ip,
        prefixLen: addr.prefixLen,
        gateway,
        subnet: computeSubnetCidr(addr.ip, addr.prefixLen),
        linkSpeedMbps,
        isWireless,
        isLoopback,
        isCampusVpn,
        kind,
        mac,
        metric,
        priorityScore: Number(priorityScore.toFixed(2)),
      });
    }
  }

  valid.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    if (a.metric !== b.metric) return a.metric - b.metric;
    return a.ifIndex - b.ifIndex;
  });

  return {
    valid,
    rejected,
    diagnostics: {
      hasEthernet: valid.some((n) => n.kind === 'ethernet'),
      hasWifi: valid.some((n) => n.kind === 'wifi'),
      hasCampusVpn: valid.some((n) => n.isCampusVpn),
      hasMetaTun,
      allowCampusVpn,
      rejectedCount: rejected.length,
      validCount: valid.length,
      sortMode,
    },
  };
}

export function listValidCampusNics(options = {}) {
  return classifyNics(options).valid;
}

export function listRejectedNics(options = {}) {
  return classifyNics(options).rejected;
}

export function requireCampusNics(options = {}) {
  const result = classifyNics(options);
  if (result.valid.length === 0) {
    const err = new Error(
      `No valid campus physical NICs found (rejected ${result.rejected.length} interface(s): ${result.rejected
        .map((r) => `${r.name || r.ifIndex}:${r.reason}`)
        .join(', ')})`
    );
    err.code = 'ERR_NO_CAMPUS_NIC';
    err.rejected = result.rejected;
    err.diagnostics = result.diagnostics;
    throw err;
  }
  return result.valid;
}

function parseCliArgs(argv) {
  const opts = {
    json: false,
    allowLoopback: false,
    allowCgnat: false,
    allowWan: false,
    allowCampusVpn: false,
    sortMode: 'balanced',
    includeRejected: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--allow-loopback') opts.allowLoopback = true;
    else if (arg === '--allow-cgnat') opts.allowCgnat = true;
    else if (arg === '--allow-wan') opts.allowWan = true;
    else if (arg === '--allow-campus-vpn') opts.allowCampusVpn = true;
    else if (arg === '--include-rejected') opts.includeRejected = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--sort') {
      if (i + 1 >= argv.length) {
        const err = new Error('Missing value for --sort (expected balanced or throughput)');
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      const val = argv[i + 1];
      if (val !== 'balanced' && val !== 'throughput') {
        const err = new Error(`Invalid --sort value '${val}' (expected balanced or throughput)`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      opts.sortMode = val;
      i += 1;
    } else {
      const err = new Error(`Unknown CLI option: ${arg}`);
      err.code = 'ERR_UNKNOWN_ARG';
      throw err;
    }
  }
  return opts;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
  if (cli.help) {
    console.log(
      'Usage: node network/nic_classifier.js [--json] [--include-rejected] [--allow-loopback] [--allow-cgnat] [--allow-wan] [--allow-campus-vpn] [--sort balanced|throughput]'
    );
    process.exit(0);
  }
  const result = classifyNics(cli);
  const payload = cli.includeRejected
    ? result
    : { valid: result.valid, diagnostics: result.diagnostics };
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    console.log(`Valid Campus NICs (${result.valid.length}, sort=${cli.sortMode}):`);
    for (const nic of result.valid) {
      console.log(
        `  [${nic.ifIndex}] ${nic.name} (${nic.kind}, ${nic.linkSpeedMbps} Mbps) ${nic.ipv4}/${nic.prefixLen} gw=${nic.gateway || '-'} score=${nic.priorityScore}`
      );
    }
    if (cli.includeRejected) {
      console.log(`Rejected NICs (${result.rejected.length}):`);
      for (const rej of result.rejected) {
        console.log(`  [${rej.ifIndex}] ${rej.name} ${rej.ipv4 || '-'} -> ${rej.reason}`);
      }
    }
  }
}
