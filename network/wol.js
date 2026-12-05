import dgram from 'node:dgram';
import net from 'node:net';
import {
  classifyIpv4Address,
  classifyNics,
  intToIp,
  ipInCidr,
  ipToInt,
  isVirtualAdapterMetadata,
  normalizeMac,
} from './nic_classifier.js';

export const WOL_DEFAULT_PORT = 9;
export const WOL_MAGIC_PACKET_BYTES = 102;

function parseMacBytes(mac) {
  const normalized = normalizeMac(mac);
  if (!normalized) {
    const err = new Error(`Invalid MAC address for Wake-on-LAN: ${mac}`);
    err.code = 'ERR_INVALID_MAC';
    throw err;
  }
  const octets = normalized.split(':').map((hex) => Number.parseInt(hex, 16));
  return { normalized, bytes: Buffer.from(octets) };
}

/**
 * Builds the standard 102-byte Wake-on-LAN magic packet: 6x 0xFF + 16x 6-byte MAC.
 */
export function buildWolMagicPacket(mac) {
  const { bytes } = parseMacBytes(mac);
  const packet = Buffer.allocUnsafe(WOL_MAGIC_PACKET_BYTES);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    bytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function computeSubnetBroadcastIp(ip, prefixLen = 24) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  const prefix = Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= 32 ? prefixLen : 24;
  if (prefix >= 31) return ip;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const bcastInt = (ipToInt(ip) | (~mask >>> 0)) >>> 0;
  return intToIp(bcastInt);
}

function resolveSelectedNic({ nic, allowLoopback, allowCampusVpn, adapters }) {
  if (nic && typeof nic === 'object' && !Array.isArray(nic)) {
    const ip = String(nic.ipv4 ?? nic.ip ?? '').trim();
    if (!net.isIPv4(ip)) {
      const err = new Error(`Invalid local NIC IPv4 for WoL: ${ip}`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      throw err;
    }
    const cls = classifyIpv4Address(ip, { allowLoopback, allowCgnat: true, allowWan: true });
    if (!cls.allowed) {
      const err = new Error(`Disallowed local NIC IP for WoL (${ip}): ${cls.reason}`);
      err.code = 'ERR_DISALLOWED_IP';
      throw err;
    }
    if (!(allowLoopback && cls.category === 'loopback') && isVirtualAdapterMetadata(nic, { allowCampusVpn })) {
      const err = new Error(`Virtual/proxy NIC cannot send WoL magic packet (${nic.name || ip})`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      throw err;
    }
    return {
      ifIndex: Number(nic.ifIndex ?? 0),
      name: nic.name || ip,
      ipv4: ip,
      prefixLen: Number.isInteger(nic.prefixLen) ? nic.prefixLen : 24,
      isLoopback: cls.category === 'loopback',
      kind: nic.kind || (cls.category === 'loopback' ? 'loopback' : 'ethernet'),
    };
  }

  const report = classifyNics({ adapters, allowLoopback, allowCampusVpn });
  const valid = report.valid.filter(
    (n) => !ipInCidr(n.ipv4, '198.18.0.0/15') && !ipInCidr(n.ipv4, '169.254.0.0/16')
  );

  if (typeof nic === 'string' && nic.trim() && nic.trim() !== 'auto') {
    const sel = nic.trim().toLowerCase();
    const matched = valid.find(
      (n) =>
        n.ipv4 === sel ||
        String(n.ifIndex) === sel ||
        String(n.name || '').toLowerCase() === sel
    );
    if (!matched) {
      const err = new Error(`Requested local NIC '${nic}' not found among valid campus NICs`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      throw err;
    }
    return matched;
  }

  if (typeof nic === 'number' && Number.isInteger(nic)) {
    const matched = valid.find((n) => n.ifIndex === nic);
    if (!matched) {
      const err = new Error(`Requested local ifIndex '${nic}' not found among valid campus NICs`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      throw err;
    }
    return matched;
  }

  const preferred =
    valid.find((n) => n.kind === 'ethernet') ||
    valid.find((n) => !n.isLoopback && !n.isCampusVpn) ||
    valid[0];
  if (!preferred) {
    const err = new Error('No valid physical campus NIC available to send WoL magic packet');
    err.code = 'ERR_NO_CAMPUS_NIC';
    throw err;
  }
  return preferred;
}

function validateBroadcastTarget(ip, { allowLoopback }) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) {
    const err = new Error(`Invalid WoL broadcast IPv4: ${ip}`);
    err.code = 'ERR_INVALID_IP';
    throw err;
  }
  if (ipInCidr(ip, '198.18.0.0/15') || ipInCidr(ip, '169.254.0.0/16')) {
    const err = new Error(`Disallowed WoL broadcast target IP: ${ip}`);
    err.code = 'ERR_DISALLOWED_IP';
    throw err;
  }
  if (ipInCidr(ip, '127.0.0.0/8') && !allowLoopback) {
    const err = new Error(`Loopback WoL target disallowed unless allowLoopback=true: ${ip}`);
    err.code = 'ERR_DISALLOWED_IP';
    throw err;
  }
}

/**
 * Validates target MAC, builds the 102-byte WoL magic packet, binds UDP broadcast
 * to the selected physical NIC's local IPv4 address, and sends to port 9 (by default).
 */
export async function sendWolMagicPacket({
  mac,
  nic = null,
  broadcastIp = null,
  port = WOL_DEFAULT_PORT,
  allowLoopback = false,
  allowCampusVpn = false,
  adapters = undefined,
  count = 1,
  socketFactory = null,
} = {}) {
  const { normalized } = parseMacBytes(mac);
  const packet = buildWolMagicPacket(normalized);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const err = new Error(`Invalid WoL UDP port: ${port} (expected 1..65535)`);
    err.code = 'ERR_INVALID_PORT';
    throw err;
  }

  const sendCount = Number.isInteger(count) && count >= 1 && count <= 5 ? count : 1;
  const selectedNic = resolveSelectedNic({ nic, allowLoopback, allowCampusVpn, adapters });

  const targets = [];
  if (broadcastIp) {
    validateBroadcastTarget(broadcastIp, { allowLoopback });
    targets.push(broadcastIp);
  } else if (selectedNic.isLoopback) {
    targets.push('127.0.0.1');
  } else {
    const subnetBcast = computeSubnetBroadcastIp(selectedNic.ipv4, selectedNic.prefixLen);
    if (subnetBcast && !targets.includes(subnetBcast)) {
      targets.push(subnetBcast);
    }
    if (!targets.includes('255.255.255.255')) {
      targets.push('255.255.255.255');
    }
  }

  const sock = typeof socketFactory === 'function' ? socketFactory() : dgram.createSocket('udp4');

  try {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        sock.off('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        sock.off('error', onErr);
        resolve();
      };
      sock.once('error', onErr);
      sock.once('listening', onListen);
      sock.bind(0, selectedNic.ipv4);
    });

    if (typeof sock.setBroadcast === 'function') {
      sock.setBroadcast(true);
    }

    const bound = typeof sock.address === 'function' ? sock.address() : { address: selectedNic.ipv4, port: 0 };

    for (let c = 0; c < sendCount; c += 1) {
      for (const targetIp of targets) {
        await new Promise((resolve, reject) => {
          sock.send(packet, port, targetIp, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
    }

    return {
      ok: true,
      mac: normalized,
      packetBytes: packet.length,
      port,
      count: sendCount,
      localIp: bound.address,
      localIfIndex: selectedNic.ifIndex || null,
      targets,
    };
  } finally {
    await new Promise((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
